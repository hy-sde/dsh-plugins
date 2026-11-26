import { describe, expect, it } from 'vitest'
import { buildDesiredPage, FALLBACK_SEPARATOR, pageNameFor, slugOf } from '../src/project.ts'
import { SUMMARY_ID } from '../src/bank-read.ts'
import type { ProjectSnapshot } from '../src/bank-read.ts'

function snapshot(overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return {
    projectKey: '--Users-hui-Documents-workspace--',
    entries: [],
    lessons: [],
    summary: null,
    ...overrides,
  }
}

function row(id: string, content: string, updatedAt: number, context?: string) {
  return {
    id,
    content,
    source: 'retain',
    importance: 0.7,
    createdAt: 1,
    updatedAt,
    active: true,
    ...(context === undefined ? {} : { context }),
  }
}

describe('page naming', () => {
  it('derives the slug from the encoded key body', () => {
    expect(slugOf('--Users-hui-Documents-workspace--')).toBe('Users-hui-Documents-workspace')
    expect(slugOf('short')).toBe('short')
  })

  it('builds page names with the active separator', () => {
    const projectKey = '--Users-hui-Documents-workspace--'
    expect(pageNameFor(projectKey, { pagePrefix: 'agent-memory' })).toBe('agent-memory/Users-hui-Documents-workspace')
    expect(
      pageNameFor(projectKey, { pagePrefix: 'agent-memory', separator: FALLBACK_SEPARATOR }),
    ).toBe('agent-memory · Users-hui-Documents-workspace')
  })
})

describe('buildDesiredPage', () => {
  it('projects entries, lessons, and the summary with string props', () => {
    const snap = snapshot({
      entries: [row('m_2', 'newer', 200), row('m_1', 'older', 100, 'some context')],
      lessons: [{ id: 'lesson_abc', content: 'be careful' }],
      summary: { id: SUMMARY_ID, content: 'the gist' },
    })
    const page = buildDesiredPage(snap, 'agent-memory/pk')
    expect(page.pageName).toBe('agent-memory/pk')
    expect(page.sections.map((section) => section.title)).toEqual(['Entries', 'Lessons', 'Summary'])

    const entries = page.sections[0]?.blocks ?? []
    expect(entries.map((block) => block.title)).toEqual(['newer', 'older'])
    const older = entries[1]
    expect(older?.props).toMatchObject({ 'dsh-id': 'm_1', 'dsh-source': 'retain', 'dsh-importance': '0.7', 'dsh-active': 'true' })
    expect(String(older?.props['dsh-created-at'])).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(older?.children?.[0]?.title).toBe('context: some context')

    const lessons = page.sections[1]?.blocks ?? []
    expect(lessons).toHaveLength(1)
    expect(lessons[0]?.props).toMatchObject({ 'dsh-id': 'lesson_abc', 'dsh-source': 'learn' })

    const summary = page.sections[2]?.blocks ?? []
    expect(summary).toHaveLength(1)
    expect(summary[0]?.props).toMatchObject({ 'dsh-id': SUMMARY_ID, 'dsh-source': 'memory_summary.md' })
  })

  it('skips inactive entries and entries without context get no children', () => {
    const snap = snapshot({
      entries: [row('m_1', 'gone', 1), { ...row('m_2', 'stays', 2), active: false }],
    })
    const page = buildDesiredPage(snap, 'p')
    expect(page.sections[0]?.blocks.map((block) => block.uuid)).toHaveLength(1)
    expect(page.sections[0]?.blocks[0]?.children).toBeUndefined()
    expect(page.sections[2]?.blocks).toHaveLength(0)
  })
})
