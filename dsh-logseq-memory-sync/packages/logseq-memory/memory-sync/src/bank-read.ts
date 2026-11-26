/**
 * Bank enumeration.
 *
 * The memory bank lives per project under `<memoryRoot>/<encodedKey>/` where
 * encodedKey = encodeProjectKey(cwd) (`--<sanitized cwd>--`). Encoded names
 * are NOT invertible, so we enumerate directories and read the files
 * directly instead of going through LocalMemoryBackend (whose listEntries
 * also hides inactive rows and lesson/summary timestamps).
 *
 * Files per project dir: bank.jsonl.zstd (zstd-framed JSONL; legacy
 * bank.jsonl plain JSONL), learned.md (one `- lesson` bullet per line),
 * memory_summary.md (single text blob).
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseBankText } from '@hy-sde-org/dsh-memory/local'
import { scanZstdFrames, decompressZstdFrameSync } from '@hy-sde-org/dsh-memory/frame-codec'

export type BankRow = ReturnType<typeof parseBankText>[number]

export interface LessonView {
  id: string
  content: string
}

export interface SummaryView {
  id: string
  content: string
}

export interface ProjectSnapshot {
  /** Directory name under the memory root (the encoded project key). */
  projectKey: string
  /** Raw bank rows (including inactive ones — the projector filters). */
  entries: BankRow[]
  lessons: LessonView[]
  summary: SummaryView | null
}

const BANK_FILE = 'bank.jsonl.zstd'
const LEGACY_BANK_FILE = 'bank.jsonl'
const LEARNED_FILE = 'learned.md'
const SUMMARY_FILE = 'memory_summary.md'

/** lessonIdOf is not exported from dsh-memory — same derivation (sha256 hex prefix). */
export function lessonIdOf(content: string): string {
  return `lesson_${createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 12)}`
}

export const SUMMARY_ID = 'summary_0'

/** Encoded project keys look like `--Users-hui-Documents-workspace--`. */
export function isProjectDirName(name: string): boolean {
  return name.startsWith('--') && name.endsWith('--') && name.length > 4
}

/** All project directories under the memory root, sorted for stable ordering. */
export function listProjectDirs(memoryRoot: string): string[] {
  if (!existsSync(memoryRoot)) return []
  return readdirSync(memoryRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isProjectDirName(entry.name))
    .map((entry) => entry.name)
    .sort()
}

/**
 * Decode bank.jsonl.zstd: scan zstd frames, synchronously decompress each
 * slice, concatenate — the payload is plain JSONL text. An empty buffer
 * passes through as '' (genuinely empty bank); anything else must be a
 * COMPLETE valid zstd stream — a torn final frame (crash mid-write) or
 * garbage bytes throw, because silently dropping rows would feed a partial
 * bank to the projector's removal loop.
 */
export function decodeBankBytes(bytes: Buffer): string {
  const scan = scanZstdFrames(bytes)
  if (scan.frames.length === 0 && scan.tornStart === undefined) return bytes.toString('utf8')
  if (scan.tornStart !== undefined) {
    throw new Error(`corrupt bank: torn final zstd frame at byte ${scan.tornStart}`)
  }
  let text = ''
  for (const frame of scan.frames) {
    text += decompressZstdFrameSync(bytes.subarray(frame.start, frame.end)).toString('utf8')
  }
  return text
}

function readTextIfExists(path: string): string | null {
  try {
    if (!existsSync(path)) return null
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function parseLessons(text: string): LessonView[] {
  const lessons: LessonView[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('- ')) continue
    const content = trimmed.slice(2).trim()
    if (content === '') continue
    lessons.push({ id: lessonIdOf(content), content })
  }
  return lessons
}

/** Read one project's bank files. Missing files degrade to empty sections;
 * an existing-but-unreadable bank THROWS — a degraded read must never look
 * like an empty bank, or the projector's removal loop would delete every
 * entry block for the cycle (corrupt zstd from a crash mid-write). */
export function readProjectSnapshot(memoryRoot: string, projectKey: string): ProjectSnapshot {
  const dir = join(memoryRoot, projectKey)

  let entries: BankRow[] = []
  const bankPath = join(dir, BANK_FILE)
  if (existsSync(bankPath)) {
    // Throws on unreadable/corrupt content on purpose: callers fail the sync
    // (lastError) instead of projecting an empty bank over the graph.
    entries = parseBankText(decodeBankBytes(readFileSync(bankPath)))
  } else {
    const legacy = readTextIfExists(join(dir, LEGACY_BANK_FILE))
    if (legacy !== null) {
      entries = parseBankText(legacy)
    }
  }

  const lessons = parseLessons(readTextIfExists(join(dir, LEARNED_FILE)) ?? '')
  const summaryText = readTextIfExists(join(dir, SUMMARY_FILE))
  const summary = summaryText === null ? null : { id: SUMMARY_ID, content: summaryText.replace(/\n+$/, '') }

  return { projectKey, entries, lessons, summary }
}

/** mtime of a project's bank file, newest source first (informational — used by tests/status; the full-resync loop itself walks projects in alphabetical order). */
export function bankMtimeMs(memoryRoot: string, projectKey: string): number {
  for (const file of [BANK_FILE, LEGACY_BANK_FILE]) {
    try {
      return statSync(join(memoryRoot, projectKey, file)).mtimeMs
    } catch {
      // try next
    }
  }
  return 0
}
