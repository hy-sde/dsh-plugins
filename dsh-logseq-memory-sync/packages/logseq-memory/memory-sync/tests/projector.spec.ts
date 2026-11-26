import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DaemonClient } from '../src/daemon-client.ts'
import { Projector } from '../src/projector.ts'
import { entryUuid } from '../src/uuids.ts'
import { createFakeGraph, installFakeDaemon, writeServerList, FAKE_PORT, type FakeGraph } from './fake-daemon.ts'

const dirs: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dsh-lms-${prefix}-`))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

const PROJECT_KEY = '--Users-hui-a--'

function bankLine(id: string, content: string, updatedAt: number): string {
  return JSON.stringify({ id, content, source: 'retain', importance: 0.7, createdAt: updatedAt - 10, updatedAt })
}

async function makeProjector(): Promise<{
  client: DaemonClient
  projector: Projector
  memoryRoot: string
  projectDir: string
  graph: FakeGraph
}> {
  const graph = createFakeGraph()
  const logseqRoot = tempDir('logseq')
  installFakeDaemon(graph, { rootDir: logseqRoot })
  writeServerList(logseqRoot, [{ pid: 4242, port: FAKE_PORT }])
  const memoryRoot = tempDir('mem')
  const projectDir = join(memoryRoot, PROJECT_KEY)
  mkdirSync(projectDir)
  writeFileSync(join(projectDir, 'bank.jsonl'), bankLine('m_1', 'hello', 100) + '\n')
  const client = new DaemonClient({ graph: 'dsh-memory', logseqRoot, graphsDirName: 'graphs' })
  const projector = new Projector(client, { pagePrefix: 'agent-memory', maxBlocksPerBatch: 200 })
  return { client, projector, memoryRoot, projectDir, graph }
}

describe('Projector.syncProject', () => {
  it('inserts the full projection on first sync, then converges to a no-op', async () => {
    const { client, projector, memoryRoot } = await makeProjector()
    try {
      const first = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(first.pageName).toBe('agent-memory/Users-hui-a')
      expect(first.pageUuid).toBeTruthy()
      expect(first.inserted).toBe(4) // 3 sections + 1 entry
      expect(first.updated).toBe(0)
      expect(first.removed).toBe(0)
      expect(first.batches).toBe(1)
      expect(first.fullWrite).toBe(false)

      const second = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(second.inserted).toBe(0)
      expect(second.updated).toBe(0)
      expect(second.propsRefreshed).toBe(0)
      expect(second.removed).toBe(0)
      expect(second.batches).toBe(0)
    } finally {
      await client.dispose()
    }
  })

  it('sends apply-outliner-ops batches with ops and opts as separate args', async () => {
    const { client, projector, memoryRoot, graph } = await makeProjector()
    try {
      await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
    } finally {
      await client.dispose()
    }
    const batches = graph.calls.filter((call) => call.method === 'thread-api/apply-outliner-ops')
    expect(batches.length).toBeGreaterThanOrEqual(1)
    for (const batch of batches) {
      // ops and opts must be TWO separate invoke args (ops, {}) — merging crashes real daemons
      expect(batch.argsLen).toBe(2)
      expect(Array.isArray(batch.ops)).toBe(true)
    }
    const insertBatch = batches.find((batch) =>
      (batch.ops as unknown[][]).some((op) => op[0] === ':insert-blocks'),
    )
    expect(insertBatch).toBeDefined()
    const ops = insertBatch?.ops as unknown[][]
    const inserts = ops.filter((op) => op[0] === ':insert-blocks')
    expect(inserts.length).toBeGreaterThanOrEqual(4)
    for (const insert of inserts) {
      const [blocks, parent, opts] = insert[1] as [unknown[], string, Record<string, unknown>]
      expect(Array.isArray(blocks)).toBe(true)
      expect(typeof parent).toBe('string')
      expect(opts[':keep-uuid?']).toBe(true)
      const block = blocks[0] as Record<string, string>
      expect(typeof block[':block/uuid']).toBe('string')
      expect(typeof block[':block/title']).toBe('string')
    }
    const propOps = ops.filter((op) => op[0] === ':set-block-property')
    expect(propOps.length).toBeGreaterThanOrEqual(5) // entry carries 5 dsh-* props
    for (const propOp of propOps) {
      const [, , value] = propOp[1] as [string, string, unknown]
      expect(typeof value).toBe('string')
      expect(String((propOp[1] as unknown[])[1]).startsWith(':dsh.property/')).toBe(true)
    }
  })

  it('updates content when the bank row changes', async () => {
    const { client, projector, memoryRoot, projectDir } = await makeProjector()
    try {
      await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      writeFileSync(join(projectDir, 'bank.jsonl'), bankLine('m_1', 'hello v2', 200) + '\n')
      const outcome = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(outcome.updated).toBe(1)
      expect(outcome.inserted).toBe(0)
      expect(outcome.removed).toBe(0)
    } finally {
      await client.dispose()
    }
  })

  it('removes graph blocks when bank rows disappear and marks them self-deletes', async () => {
    const { client, projector, memoryRoot, projectDir } = await makeProjector()
    try {
      await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      const uuid = entryUuid(PROJECT_KEY, 'm_1')
      expect(projector.isSelfDelete(uuid)).toBe(false)
      writeFileSync(join(projectDir, 'bank.jsonl'), '')
      const outcome = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(outcome.removed).toBe(1)
      expect(projector.isSelfDelete(uuid)).toBe(true)
    } finally {
      await client.dispose()
    }
  })

  it('keeps insertion idempotent across repeated syncs (upsert-merge)', async () => {
    const { client, projector, memoryRoot } = await makeProjector()
    try {
      await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      const before = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      const after = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(before.inserted).toBe(0)
      expect(after.inserted).toBe(0)
    } finally {
      await client.dispose()
    }
  })
  it('persists the fallback separator so later syncs stop retrying the rejected page name (#6)', async () => {
    const { client, projector, memoryRoot, graph } = await makeProjector()
    try {
      graph.rejectSlashPages = true
      const first = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(first.pageName).toBe('agent-memory · Users-hui-a')
      expect(graph.pages.has('agent-memory · users-hui-a')).toBe(true)

      const createOps = (): number =>
        graph.calls.filter(
          (call) => call.method === 'thread-api/apply-outliner-ops' && JSON.stringify(call.ops).includes('create-page'),
        ).length
      const afterFirst = createOps()
      expect(afterFirst).toBeGreaterThan(0)

      const second = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(second.inserted).toBe(0)
      expect(createOps()).toBe(afterFirst) // no second create-page attempt
    } finally {
      await client.dispose()
    }
  })

  it('leaves the cached state untouched when a sync fails mid-flight (#7)', async () => {
    const { client, projector, memoryRoot, projectDir } = await makeProjector()
    try {
      const first = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(first.inserted).toBe(4)

      // edit the bank row, then make every apply-outliner-ops call fail
      writeFileSync(join(projectDir, 'bank.jsonl'), bankLine('m_1', 'changed', 200) + '\n')
      const fakeFetch = globalThis.fetch
      vi.stubGlobal('fetch', async (input: unknown, init?: unknown) => {
        const body = init !== undefined && typeof (init as RequestInit).body === 'string' ? String((init as RequestInit).body) : ''
        if (body.includes('apply-outliner-ops')) throw new Error('daemon down')
        return (fakeFetch as (i: unknown, r?: unknown) => Promise<Response>)(input, init)
      })
      await expect(projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })).rejects.toThrow('daemon down')

      // heal: the edit must still apply (a phantom cache write would swallow it)
      vi.stubGlobal('fetch', fakeFetch)
      const third = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(third.updated).toBe(1)
    } finally {
      await client.dispose()
    }
  })

  // P3 regression: full-write mode means the cache is UNKNOWN — it must not
  // reuse stale sections/blocks, or re-inserts get silently suppressed when
  // the page was lost AND the recovery tree read also fails.
  it('writes the full desired state when the tree read fails in full-write mode', async () => {
    const { client, projector, memoryRoot } = await makeProjector()
    try {
      const first = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(first.inserted).toBe(4)

      // Break the tree read: the RPC itself rejects (page lost/recreated and
      // the recovery read fails too) — this is what forces full-write mode.
      // Reject only the tree read BY UUID — ensurePage's existence probe
      // uses the page NAME, and must keep working for the sync to reach the
      // failing tree read.
      const pageUuid = first.pageUuid
      const realInvoke = client.invoke.bind(client)
      ;(client as unknown as { invoke: typeof client.invoke }).invoke = async (method, args) => {
        // The tree read rides the uuid as a transit uuid marker; ensurePage's
        // probe rides the page NAME as a plain string.
        const uuidArg = args[0] as { $uuid?: string } | undefined
        if (method === 'get-page-blocks-tree' && uuidArg?.$uuid === pageUuid) {
          throw new Error('rpc unavailable')
        }
        return realInvoke(method, args)
      }
      const second = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(second.fullWrite).toBe(true)
      // Stale cache would suppress these: every desired section/entry block
      // must re-insert (3 sections + 1 entry).
      expect(second.inserted).toBe(4)

      // Restore the read: the next sync sees the re-written state and converges.
      ;(client as unknown as { invoke: typeof client.invoke }).invoke =
        realInvoke as typeof client.invoke
      const third = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(third.fullWrite).toBe(false)
      expect(third.inserted).toBe(0)
      expect(third.updated).toBe(0)
      expect(third.removed).toBe(0)
    } finally {
      await client.dispose()
    }
  })

  it('re-inserts blocks the tree lost while their bank rows are still desired', async () => {
    const { client, projector, memoryRoot, graph } = await makeProjector()
    try {
      const first = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(first.inserted).toBe(4)

      // Graph-side loss: wipe the page tree (human deleted the blocks; the
      // plugin's recentDeletes tombstones know nothing about it).
      graph.pageRoots.set(first.pageUuid, [])

      const second = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      // The tree read is ground truth: every desired block must re-insert.
      // A carried-forward cache would have suppressed all four inserts.
      expect(second.inserted).toBe(4)
      expect(second.removed).toBe(0)
      expect(second.fullWrite).toBe(false)

      // …and the state converges again afterwards.
      const third = await projector.syncProject(memoryRoot, { projectKey: PROJECT_KEY })
      expect(third.inserted).toBe(0)
      expect(third.updated).toBe(0)
    } finally {
      await client.dispose()
    }
  })
})
