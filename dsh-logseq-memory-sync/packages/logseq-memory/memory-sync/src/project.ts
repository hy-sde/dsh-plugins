/**
 * Page naming and desired-state planning (pure functions).
 *
 * One Logseq page per project: `<pagePrefix>/<slug>` where the slug is the
 * ENCODED PROJECT KEY BODY (e.g. `Users-hui-Documents-workspace` for
 * `/Users/hui/Documents/workspace`). The encoded key is one-way (runs of
 * path separators collapse to `-`), so the body is used verbatim: it is
 * deterministic per project, needs no cwd (full-resync enumerates bank dirs
 * without one), and cannot collide. Page → project mapping is by TITLE.
 *
 * Sections under the page, in fixed order: Entries / Lessons / Summary.
 * Entry blocks carry the six `:dsh.property/dsh-*` string properties and an
 * optional `context: <text>` child block. Lesson and summary blocks carry
 * only dsh-id + dsh-source (they are read-only on the memory side and never
 * adopted back).
 */
import type { DshPropertyName } from './graph-bootstrap.ts'
import { SECTION_TITLES, contextUuid, entryUuid, sectionUuid, type SectionKind } from './uuids.ts'
import type { ProjectSnapshot } from './bank-read.ts'

export const DEFAULT_SEPARATOR = '/'
export const FALLBACK_SEPARATOR = ' · '

/**
 * The human-readable slug for a project: the encoded key minus its `--`
 * wrappers (`--Users-hui-Documents-workspace--` → `Users-hui-Documents-workspace`).
 */
export function slugOf(projectKey: string): string {
  return projectKey.startsWith('--') && projectKey.endsWith('--') && projectKey.length > 4
    ? projectKey.slice(2, -2)
    : projectKey
}

export interface PageNameOptions {
  pagePrefix: string
  separator?: string
}

export function pageNameFor(projectKey: string, options: PageNameOptions): string {
  const separator = options.separator ?? DEFAULT_SEPARATOR
  return `${options.pagePrefix}${separator}${slugOf(projectKey)}`
}
export interface DesiredBlock {
  uuid: string
  title: string
  props: Partial<Record<DshPropertyName, string>>
  children?: DesiredBlock[]
}

export interface DesiredSection {
  kind: SectionKind
  uuid: string
  title: string
  blocks: DesiredBlock[]
}

export interface DesiredPage {
  pageName: string
  sections: DesiredSection[]
}

function iso(value: number): string {
  return new Date(value).toISOString()
}

function entryProps(row: ProjectSnapshot['entries'][number]): Partial<Record<DshPropertyName, string>> {
  const props: Partial<Record<DshPropertyName, string>> = {
    'dsh-id': row.id,
    'dsh-importance': String(row.importance),
    'dsh-source': String(row.source),
    'dsh-created-at': iso(row.createdAt),
    'dsh-updated-at': iso(row.updatedAt),
    'dsh-active': row.active === false ? 'false' : 'true',
  }
  return props
}

function desiredEntryBlocks(snapshot: ProjectSnapshot): DesiredBlock[] {
  const active = snapshot.entries.filter((row) => row.active !== false)
  active.sort((a, b) => b.updatedAt - a.updatedAt)
  return active.map((row) => {
    const context = typeof row.context === 'string' && row.context !== '' ? row.context : undefined
    const block: DesiredBlock = {
      uuid: entryUuid(snapshot.projectKey, row.id),
      title: row.content,
      props: entryProps(row),
      ...(context === undefined ? {} : {
        children: [
          {
            uuid: contextUuid(snapshot.projectKey, row.id),
            title: `context: ${context}`,
            props: {},
          },
        ],
      }),
    }
    return block
  })
}

function desiredLessonBlocks(snapshot: ProjectSnapshot): DesiredBlock[] {
  return snapshot.lessons.map((lesson) => ({
    uuid: entryUuid(snapshot.projectKey, lesson.id),
    title: lesson.content,
    props: { 'dsh-id': lesson.id, 'dsh-source': 'learn' },
  }))
}

function desiredSummaryBlocks(snapshot: ProjectSnapshot): DesiredBlock[] {
  if (!snapshot.summary) return []
  return [
    {
      uuid: entryUuid(snapshot.projectKey, snapshot.summary.id),
      title: snapshot.summary.content,
      props: { 'dsh-id': snapshot.summary.id, 'dsh-source': 'memory_summary.md' },
    },
  ]
}

/** The full desired state of one project page. */
export function buildDesiredPage(
  snapshot: ProjectSnapshot,
  pageName: string,
): DesiredPage {
  const byKind = (kind: SectionKind, blocks: DesiredBlock[]): DesiredSection => ({
    kind,
    uuid: sectionUuid(kind, snapshot.projectKey),
    title: SECTION_TITLES[kind],
    blocks,
  })
  return {
    pageName,
    sections: [
      byKind('entries', desiredEntryBlocks(snapshot)),
      byKind('lessons', desiredLessonBlocks(snapshot)),
      byKind('summary', desiredSummaryBlocks(snapshot)),
    ],
  }
}

