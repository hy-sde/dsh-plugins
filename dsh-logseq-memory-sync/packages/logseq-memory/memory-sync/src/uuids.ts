/**
 * Deterministic block identity.
 *
 * Every block we own gets a uuid derived from a seed string via
 * `seedUuid` (sha256 rendered as a uuid-v4-shaped string). This makes the
 * graph↔bank mapping bidirectional WITHOUT reading block properties:
 * given a bank snapshot we recompute every expected uuid, and given a
 * graph-side uuid we can test membership against the seed set.
 *
 * Seeds are per-project scoped — datascript block uuids are unique per
 * GRAPH, and e.g. the summary id "summary_0" is identical across projects,
 * so unscoped seeds would upsert-merge different projects' blocks into one.
 */
import { createHash } from 'node:crypto'

export type SectionKind = 'entries' | 'lessons' | 'summary'

export const SECTION_KINDS: readonly SectionKind[] = ['entries', 'lessons', 'summary']

export const SECTION_TITLES: Record<SectionKind, string> = {
  entries: 'Entries',
  lessons: 'Lessons',
  summary: 'Summary',
}

/** uuid-v4-shaped rendering of sha256(seed): 8-4-4-4-12 with v4/variant bits set. */
export function seedUuid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex')
  const chars = hex.slice(0, 32).split('')
  // version 4
  chars[12] = '4'
  // variant: one of 8/9/a/b
  const variant = parseInt(chars[16] ?? '0', 16)
  chars[16] = ((variant & 0x3) | 0x8).toString(16)
  const s = chars.join('')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
}

export function entryUuid(projectKey: string, bankId: string): string {
  return seedUuid(`dsh-mem:${projectKey}:${bankId}`)
}

export function contextUuid(projectKey: string, bankId: string): string {
  return seedUuid(`dsh-mem-ctx:${projectKey}:${bankId}`)
}

export function sectionUuid(kind: SectionKind, projectKey: string): string {
  return seedUuid(`dsh-mem-sec:${kind}:${projectKey}`)
}

/** Seeds for everything the projection may own for one project snapshot. */
export function projectSeedMap(
  projectKey: string,
  bankIds: readonly string[],
): Map<string, { kind: 'entry' | 'context'; bankId: string }> {
  const map = new Map<string, { kind: 'entry' | 'context'; bankId: string }>()
  for (const bankId of bankIds) {
    map.set(entryUuid(projectKey, bankId), { kind: 'entry', bankId })
    map.set(contextUuid(projectKey, bankId), { kind: 'context', bankId })
  }
  for (const kind of SECTION_KINDS) {
    map.set(sectionUuid(kind, projectKey), { kind: 'entry', bankId: `__section__:${kind}` })
  }
  return map
}
