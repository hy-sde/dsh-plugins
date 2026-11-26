import { describe, expect, it } from 'vitest'
import { contextUuid, entryUuid, projectSeedMap, SECTION_KINDS, sectionUuid, seedUuid } from '../src/uuids.ts'

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('seedUuid', () => {
  it('derives stable v4-shaped uuids from a seed', () => {
    const first = seedUuid('dsh-mem:pk:m_1')
    const second = seedUuid('dsh-mem:pk:m_1')
    expect(first).toBe(second)
    expect(first).toMatch(V4)
  })

  it('differs across seeds', () => {
    expect(seedUuid('a')).not.toBe(seedUuid('b'))
  })
})

describe('derived uuids', () => {
  it('separates entry, context, and section identities', () => {
    const entry = entryUuid('--pk--', 'm_1')
    const context = contextUuid('--pk--', 'm_1')
    expect(entry).toMatch(V4)
    expect(context).toMatch(V4)
    expect(entry).not.toBe(context)
    for (const kind of SECTION_KINDS) {
      expect(sectionUuid(kind, '--pk--')).toMatch(V4)
    }
    expect(new Set(SECTION_KINDS.map((kind) => sectionUuid(kind, '--pk--'))).size).toBe(SECTION_KINDS.length)
  })

  it('scopes by project so ids never collide across pages', () => {
    expect(entryUuid('--a--', 'm_1')).not.toBe(entryUuid('--b--', 'm_1'))
    expect(sectionUuid('entries', '--a--')).not.toBe(sectionUuid('entries', '--b--'))
  })
})

describe('projectSeedMap', () => {
  it('maps entry and context uuids plus the three section placeholders', () => {
    const map = projectSeedMap('--pk--', ['m_1', 'm_2'])
    expect(map.size).toBe(2 * 2 + 3)
    expect(map.get(entryUuid('--pk--', 'm_1'))).toEqual({ kind: 'entry', bankId: 'm_1' })
    expect(map.get(contextUuid('--pk--', 'm_1'))).toEqual({ kind: 'context', bankId: 'm_1' })
    for (const kind of SECTION_KINDS) {
      expect(map.get(sectionUuid(kind, '--pk--'))).toEqual({
        kind: 'entry',
        bankId: `__section__:${kind}`,
      })
    }
  })
})
