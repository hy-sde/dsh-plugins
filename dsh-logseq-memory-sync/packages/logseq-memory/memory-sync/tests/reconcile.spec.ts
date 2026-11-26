import { describe, expect, it, vi } from 'vitest'
import type { MemoryContext, MemoryEditInput, MemoryEditOp } from '@hy-sde-org/dsh-memory'
import { kwMap, rawMap, uu, decodeTransit, encodeTransit } from '../src/transit.ts'
import { Reconciler, type DeltaData } from '../src/reconcile.ts'
import { contextUuid, entryUuid, sectionUuid } from '../src/uuids.ts'

const PROJECT_KEY = '--Users-hui-a--'
const CWD = '/Users/hui/a'

interface EditCall {
  context: MemoryContext
  op: MemoryEditOp
  input: MemoryEditInput
}

function makeMemory() {
  const edits: EditCall[] = []
  return {
    edits,
    async edit(context: MemoryContext, op: MemoryEditOp, input: MemoryEditInput): Promise<unknown> {
      edits.push({ context, op, input })
      return { status: 'updated' }
    },
  }
}

function makeReconciler(rows: Array<{ id: string; content: string; updatedAt: number }>, maxTombstoneBatch = 10) {
  const memory = makeMemory()
  const warn = vi.fn()
  const reconciler = new Reconciler(memory, { memoryRoot: '/tmp/dsh-lms-test', maxTombstoneBatch, warn })
  reconciler.track(PROJECT_KEY, CWD, {
    projectKey: PROJECT_KEY,
    entries: rows.map((row) => ({
      id: row.id,
      content: row.content,
      source: 'retain',
      importance: 0.7,
      createdAt: row.updatedAt - 10,
      updatedAt: row.updatedAt,
      active: true,
    })),
    lessons: [],
    summary: null,
  })
  return { reconciler, memory, warn }
}

describe('Reconciler.handleDelta', () => {
  it('adopts a newer human edit into the bank row', async () => {
    const { reconciler, memory } = makeReconciler([{ id: 'm_1', content: 'hello', updatedAt: 100 }])
    const uuid = entryUuid(PROJECT_KEY, 'm_1')
    const counts = await reconciler.handleDelta({
      ':delta': { ':blocks': { [uuid]: { ':block/uuid': uuid, ':block/title': 'human edit', ':block/updated-at': 200 } } },
    })
    expect(counts.adopted).toBe(1)
    expect(counts.skipped).toBe(0)
    expect(memory.edits).toEqual([
      { context: { cwd: CWD }, op: 'update', input: { id: 'm_1', content: 'human edit' } },
    ])
  })

  it('ignores edits that are not newer or do not change content (loop breaker)', async () => {
    const { reconciler, memory } = makeReconciler([{ id: 'm_1', content: 'hello', updatedAt: 100 }])
    const uuid = entryUuid(PROJECT_KEY, 'm_1')
    const older = await reconciler.handleDelta({
      ':delta': { ':blocks': { [uuid]: { ':block/uuid': uuid, ':block/title': 'hello v2', ':block/updated-at': 100 } } },
    })
    expect(older).toMatchObject({ adopted: 0, skipped: 1 })
    const sameContent = await reconciler.handleDelta({
      ':delta': { ':blocks': { [uuid]: { ':block/uuid': uuid, ':block/title': 'hello', ':block/updated-at': 300 } } },
    })
    expect(sameContent).toMatchObject({ adopted: 0, skipped: 1 })
    expect(memory.edits).toEqual([])
  })

  it('never adopts non-entry seeds (sections, context children, lessons, unknown uuids)', async () => {
    const { reconciler, memory } = makeReconciler([{ id: 'm_1', content: 'hello', updatedAt: 100 }])
    const delta: DeltaData = {
      ':delta': {
        ':blocks': {
          [sectionUuid('entries', PROJECT_KEY)]: {
            ':block/uuid': sectionUuid('entries', PROJECT_KEY),
            ':block/title': 'scraped section',
            ':block/updated-at': 999,
          },
          [contextUuid(PROJECT_KEY, 'm_1')]: {
            ':block/uuid': contextUuid(PROJECT_KEY, 'm_1'),
            ':block/title': 'scraped context',
            ':block/updated-at': 999,
          },
          'ffffffff-ffff-4fff-8fff-ffffffffffff': {
            ':block/uuid': 'ffffffff-ffff-4fff-8fff-ffffffffffff',
            ':block/title': 'a human wrote this',
            ':block/updated-at': 999,
          },
        },
      },
    }
    const counts = await reconciler.handleDelta(delta)
    expect(counts).toMatchObject({ adopted: 0, skipped: 3 })
    expect(memory.edits).toEqual([])
  })

  it('invalidates the bank row when its graph block is deleted by a human', async () => {
    const { reconciler, memory } = makeReconciler([{ id: 'm_1', content: 'hello', updatedAt: 100 }])
    const uuid = entryUuid(PROJECT_KEY, 'm_1')
    const counts = await reconciler.handleDelta({
      ':delta': { ':deleted': { [uuid]: { ':rev': 5, ':db/id': 42 } } },
    })
    expect(counts.invalidated).toBe(1)
    expect(memory.edits).toEqual([{ context: { cwd: CWD }, op: 'invalidate', input: { id: 'm_1' } }])
  })

  it('skips tombstones for our own projector deletions', async () => {
    const { reconciler, memory } = makeReconciler([{ id: 'm_1', content: 'hello', updatedAt: 100 }])
    const uuid = entryUuid(PROJECT_KEY, 'm_1')
    const counts = await reconciler.handleDelta(
      { ':delta': { ':deleted': { [uuid]: {} } } },
      (candidate) => candidate === uuid,
    )
    expect(counts).toMatchObject({ invalidated: 0, skipped: 1 })
    expect(memory.edits).toEqual([])
  })

  it('applies the structural rebuild guard on large deletion batches', async () => {
    const { reconciler, memory, warn } = makeReconciler([{ id: 'm_1', content: 'hello', updatedAt: 100 }], 2)
    const deleted: Record<string, unknown> = {}
    for (let index = 0; index < 3; index++) deleted[`ffffffff-ffff-4fff-8fff-00000000000${index}`] = {}
    const counts = await reconciler.handleDelta({ ':delta': { ':deleted': deleted } })
    expect(counts.invalidated).toBe(0)
    expect(counts.skipped).toBe(3)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('structural rebuild guard'))
    expect(memory.edits).toEqual([])
  })

  it('tolerates empty deltas and untracked projects without throwing', async () => {
    const { reconciler, memory } = makeReconciler([])
    const empty = await reconciler.handleDelta({})
    expect(empty).toEqual({ adopted: 0, invalidated: 0, skipped: 0 })
    const unknown = await reconciler.handleDelta({
      ':delta': { ':blocks': { 'ffffffff-ffff-4fff-8fff-ffffffffffff': { ':block/uuid': 'ffffffff-ffff-4fff-8fff-ffffffffffff', ':block/title': 'x' } } },
    })
    expect(unknown.skipped).toBe(1)
    expect(memory.edits).toEqual([])
  })

  it('decodes a wire-accurate keyword-keyed delta through transit-js and reconciles it', async () => {
    // The real daemon emits sync-db-changes payloads as keyword-keyed maps.
    // Encode one the way the daemon does, decode it with the plugin's own
    // decoder, and prove handleDelta still produces nonzero counts — this is
    // the guard for the leading-colon key convention.
    const { reconciler, memory } = makeReconciler([{ id: 'm_1', content: 'hello', updatedAt: 100 }])
    const uuid = entryUuid(PROJECT_KEY, 'm_1')
    const payload = kwMap([
      ['graph-id', 'dsh-memory'],
      ['rev', 41],
      ['op-id', 42],
      [
        'delta',
        kwMap([
          ['blocks', rawMap([[uu(uuid), kwMap([['block/uuid', uuid], ['block/title', 'wire edit'], ['block/updated-at', 900]])]])],
          ['deleted', rawMap([])],
        ]),
      ],
    ])
    const decoded = decodeTransit(encodeTransit(payload))
    expect(Array.isArray(decoded)).toBe(false)
    const data = decoded as DeltaData
    const counts = await reconciler.handleDelta(data)
    expect(counts.adopted).toBe(1)
    expect(memory.edits).toEqual([
      { context: { cwd: CWD }, op: 'update', input: { id: 'm_1', content: 'wire edit' } },
    ])
  })
})
