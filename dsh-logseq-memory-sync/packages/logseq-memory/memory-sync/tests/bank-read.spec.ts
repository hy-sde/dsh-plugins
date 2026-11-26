import { compressZstdFrame } from '@hy-sde-org/dsh-memory/frame-codec'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isProjectDirName, listProjectDirs, readProjectSnapshot, bankMtimeMs } from '../src/bank-read.ts'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lms-bank-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function bankLine(id: string, content: string, updatedAt: number): string {
  return JSON.stringify({ id, content, source: 'retain', importance: 0.7, createdAt: updatedAt - 10, updatedAt })
}

describe('listProjectDirs / isProjectDirName', () => {
  it('lists encoded project dirs sorted, skipping other names', () => {
    const root = tempDir()
    mkdirSync(join(root, '--Users-hui-b--'))
    mkdirSync(join(root, '--Users-hui-a--'))
    mkdirSync(join(root, 'plain'))
    mkdirSync(join(root, '--x'))
    expect(listProjectDirs(root)).toEqual(['--Users-hui-a--', '--Users-hui-b--'])
    expect(isProjectDirName('--Users-hui-a--')).toBe(true)
    expect(isProjectDirName('--x')).toBe(false)
    expect(listProjectDirs(join(root, 'missing'))).toEqual([])
  })
})

describe('readProjectSnapshot', () => {
  it('reads a zstd-framed bank plus lessons and summary', async () => {
    const root = tempDir()
    const dir = join(root, '--Users-hui-a--')
    mkdirSync(dir)
    const bank = [bankLine('m_1', 'hello', 100), bankLine('m_2', 'world', 200)].join('\n') + '\n'
    writeFileSync(join(dir, 'bank.jsonl.zstd'), await compressZstdFrame(bank))
    writeFileSync(join(dir, 'learned.md'), '# learned\n- keep it simple\n- second lesson\n')
    writeFileSync(join(dir, 'memory_summary.md'), 'a summary\n\n')

    const snap = readProjectSnapshot(root, '--Users-hui-a--')
    expect(snap.projectKey).toBe('--Users-hui-a--')
    expect(snap.entries.map((entry) => entry.id)).toEqual(['m_1', 'm_2'])
    expect(snap.entries[0]?.content).toBe('hello')
    expect(snap.entries[0]?.active).toBe(true)
    expect(snap.lessons.map((lesson) => lesson.id)).toHaveLength(2)
    expect(snap.lessons[0]?.content).toBe('keep it simple')
    expect(snap.summary?.id).toBe('summary_0')
    expect(snap.summary?.content).toBe('a summary')
  })

  it('falls back to legacy bank.jsonl and degrades missing files', () => {
    const root = tempDir()
    const dir = join(root, '--Users-hui-b--')
    mkdirSync(dir)
    writeFileSync(join(dir, 'bank.jsonl'), bankLine('m_9', 'legacy', 5) + '\n')

    const snap = readProjectSnapshot(root, '--Users-hui-b--')
    expect(snap.entries.map((entry) => entry.id)).toEqual(['m_9'])
    expect(snap.lessons).toEqual([])
    expect(snap.summary).toBeNull()
  })

  it('returns empty sections for a missing project dir', () => {
    const root = tempDir()
    const snap = readProjectSnapshot(root, '--nothing--')
    expect(snap.entries).toEqual([])
    expect(snap.lessons).toEqual([])
    expect(snap.summary).toBeNull()
  })

  it('reports the bank file mtime', async () => {
    const root = tempDir()
    const dir = join(root, '--Users-hui-c--')
    mkdirSync(dir)
    writeFileSync(join(dir, 'bank.jsonl.zstd'), await compressZstdFrame(bankLine('m_1', 'x', 1) + '\n'))
    expect(bankMtimeMs(root, '--Users-hui-c--')).toBeGreaterThan(0)
    expect(bankMtimeMs(root, '--nothing--')).toBe(0)
  })
})
