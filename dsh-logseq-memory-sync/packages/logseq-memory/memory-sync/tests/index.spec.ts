import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply, normalizeConfig } from '../src/index.ts'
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
  vi.useRealTimers()
})

function bankLine(id: string, content: string, updatedAt: number): string {
  return JSON.stringify({ id, content, source: 'retain', importance: 0.7, createdAt: updatedAt - 10, updatedAt })
}

function makeFakeCtx() {
  const teardowns: Array<() => void> = []
  const memoryChangeListeners: Array<(payload: unknown) => void> = []
  const registeredRoutes: Array<{ path: string; fetch: (request: Request) => Promise<Response> }> = []
  const ctx = {
    logger: { warn: vi.fn() },
    effect(fn: () => unknown): void {
      const dispose = fn() as (() => void) | undefined
      if (dispose) teardowns.push(dispose)
    },
    on(event: string, listener: (payload: unknown) => void): () => void {
      if (event !== 'memory/change') return () => {}
      memoryChangeListeners.push(listener)
      return () => {}
    },
    connection: {
      fetch: {
        register(route: { path: string; fetch: (request: Request) => Promise<Response> }): () => void {
          registeredRoutes.push(route)
          return () => {}
        },
      },
    },
  } as unknown as Context
  return { ctx, teardowns, registeredRoutes, memoryChangeListeners }
}

describe('normalizeConfig', () => {
  it('applies documented defaults and clamps', () => {
    const settings = normalizeConfig({})
    expect(settings.enabled).toBe(true)
    expect(settings.logseqRoot).toBe('/Users/hui/logseq')
    expect(settings.graphsDirName).toBe('graphs')
    expect(settings.graph).toBe('dsh-memory')
    expect(settings.pagePrefix).toBe('agent-memory')
    expect(settings.syncDebounceMs).toBe(1500)
    expect(settings.twoWay).toBe(true)
    expect(settings.maxBlocksPerBatch).toBe(200)
    expect(settings.fullResyncOnStart).toBe(true)
    expect(settings.maxTombstoneBatch).toBe(10)
    expect(settings.memoryRoot).toMatch(/memories$/)
    const clamped = normalizeConfig({ syncDebounceMs: -5, maxBlocksPerBatch: 0, maxTombstoneBatch: 0.5 })
    expect(clamped.syncDebounceMs).toBe(0)
    expect(clamped.maxBlocksPerBatch).toBe(1)
    expect(clamped.maxTombstoneBatch).toBe(1)
    expect(clamped.memoryRoot).toMatch(/memories$/)
    const home = normalizeConfig({ memoryRoot: '~/dsh-mem-test-root' })
    expect(home.memoryRoot.startsWith('/')).toBe(true)
    expect(home.memoryRoot.endsWith('/dsh-mem-test-root')).toBe(true)
  })
})

describe('apply lifecycle', () => {
  it('is a no-op when disabled', () => {
    const { ctx } = makeFakeCtx()
    apply(ctx, { enabled: false })
  })

  it('registers the status route and syncs a project after a memory/change event', async () => {
    vi.useFakeTimers()
    const graph: FakeGraph = createFakeGraph()
    const logseqRoot = tempDir('logseq')
    installFakeDaemon(graph, { rootDir: logseqRoot })
    writeServerList(logseqRoot, [{ pid: 4242, port: FAKE_PORT }])
    const memoryRoot = join(tempDir('root'), 'memories')
    mkdirSync(memoryRoot, { recursive: true })
    const projectDir = join(memoryRoot, '--Users-hui-a--')
    mkdirSync(projectDir)
    writeFileSync(join(projectDir, 'bank.jsonl'), bankLine('m_1', 'hello', 100) + '\n')

    const { ctx, teardowns, registeredRoutes, memoryChangeListeners } = makeFakeCtx()
    apply(ctx, {
      logseqRoot,
      graphsDirName: 'graphs',
      memoryRoot,
      syncDebounceMs: 20,
      twoWay: false,
      fullResyncOnStart: false,
    })
    expect(registeredRoutes).toHaveLength(1)
    expect(registeredRoutes[0]?.path).toBe('/api/logseq-memory/status')

    // status before any sync: project list empty
    const before = await registeredRoutes[0]?.fetch(new Request('http://localhost/api/logseq-memory/status'))
    const beforeBody = (await before?.json()) as { projects: unknown[]; graph: string }
    expect(beforeBody.graph).toBe('dsh-memory')
    expect(beforeBody.projects).toEqual([])

    // memory/change with a cwd schedules a debounced sync for the matching project
    for (const listener of memoryChangeListeners) listener({ cwd: '/Users/hui/a' })
    await vi.advanceTimersByTimeAsync(120)

    const after = await registeredRoutes[0]?.fetch(new Request('http://localhost/api/logseq-memory/status'))
    const afterBody = (await after?.json()) as {
      projects: Array<{ projectKey: string; pageName?: string; lastError?: string }>
      queueDepth: number
    }
    expect(afterBody.projects).toHaveLength(1)
    expect(afterBody.projects[0]?.projectKey).toBe('--Users-hui-a--')
    expect(afterBody.projects[0]?.pageName).toBe('agent-memory/Users-hui-a')
    expect(afterBody.projects[0]?.lastError).toBeUndefined()
    expect(graph.pages.has('agent-memory/users-hui-a')).toBe(true)

    for (const dispose of teardowns.splice(0)) dispose()
  })
  it('records the project cwd into the registry sidecar (#5)', async () => {
    vi.useFakeTimers()
    const graph: FakeGraph = createFakeGraph()
    const logseqRoot = tempDir('logseq')
    installFakeDaemon(graph, { rootDir: logseqRoot })
    writeServerList(logseqRoot, [{ pid: 4242, port: FAKE_PORT }])
    const memoryRoot = join(tempDir('root'), 'memories')
    mkdirSync(memoryRoot, { recursive: true })
    const projectDir = join(memoryRoot, '--Users-hui-a--')
    mkdirSync(projectDir)
    writeFileSync(join(projectDir, 'bank.jsonl'), bankLine('m_1', 'hello', 100) + '\n')

    const { ctx, teardowns, memoryChangeListeners } = makeFakeCtx()
    apply(ctx, { logseqRoot, graphsDirName: 'graphs', memoryRoot, syncDebounceMs: 20, twoWay: false, fullResyncOnStart: false })
    for (const listener of memoryChangeListeners) listener({ cwd: '/Users/hui/a' })
    await vi.advanceTimersByTimeAsync(120)

    const registryPath = join(dirname(memoryRoot), 'logseq-memory-sync', 'registry.json')
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { version: number; projects: Record<string, string> }
    expect(registry.version).toBe(1)
    expect(registry.projects['--Users-hui-a--']).toBe('/Users/hui/a')
    for (const dispose of teardowns.splice(0)) dispose()
  })

  it('re-tracks registry-known projects on startup without a mirror-only warning (#5)', async () => {
    vi.useFakeTimers()
    const graph: FakeGraph = createFakeGraph()
    const logseqRoot = tempDir('logseq')
    installFakeDaemon(graph, { rootDir: logseqRoot })
    writeServerList(logseqRoot, [{ pid: 4242, port: FAKE_PORT }])
    const memoryRoot = join(tempDir('root'), 'memories')
    mkdirSync(memoryRoot, { recursive: true })
    const projectDir = join(memoryRoot, '--Users-hui-a--')
    mkdirSync(projectDir)
    writeFileSync(join(projectDir, 'bank.jsonl'), bankLine('m_1', 'hello', 100) + '\n')

    // pre-seed the registry so startup knows the cwd for this project
    const stateDir = join(dirname(memoryRoot), 'logseq-memory-sync')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'registry.json'), JSON.stringify({ version: 1, projects: { '--Users-hui-a--': '/Users/hui/a' } }))

    const { ctx, teardowns, registeredRoutes } = makeFakeCtx()
    apply(ctx, { logseqRoot, graphsDirName: 'graphs', memoryRoot, syncDebounceMs: 20, twoWay: false, fullResyncOnStart: true })
    await vi.advanceTimersByTimeAsync(60)

    const route = registeredRoutes[0]
    const response = await route?.fetch(new Request('http://localhost/api/logseq-memory/status'))
    const body = (await response?.json()) as {
      projects: Array<{ projectKey: string; lastSyncAt?: number }>
      recentErrors: string[]
    }
    expect(body.projects).toHaveLength(1)
    expect(body.projects[0]?.projectKey).toBe('--Users-hui-a--')
    expect(body.projects[0]?.lastSyncAt).toBeTypeOf('number')
    expect(body.recentErrors).toEqual([])
    for (const dispose of teardowns.splice(0)) dispose()
  })

  it('warns mirror-only for startup projects with no recorded cwd (#5)', async () => {
    vi.useFakeTimers()
    const graph: FakeGraph = createFakeGraph()
    const logseqRoot = tempDir('logseq')
    installFakeDaemon(graph, { rootDir: logseqRoot })
    writeServerList(logseqRoot, [{ pid: 4242, port: FAKE_PORT }])
    const memoryRoot = join(tempDir('root'), 'memories')
    mkdirSync(memoryRoot, { recursive: true })
    const projectDir = join(memoryRoot, '--Users-hui-a--')
    mkdirSync(projectDir)
    writeFileSync(join(projectDir, 'bank.jsonl'), bankLine('m_1', 'hello', 100) + '\n')

    const { ctx, teardowns, registeredRoutes } = makeFakeCtx()
    apply(ctx, { logseqRoot, graphsDirName: 'graphs', memoryRoot, syncDebounceMs: 20, twoWay: false, fullResyncOnStart: true })
    await vi.advanceTimersByTimeAsync(60)

    const route = registeredRoutes[0]
    const response = await route?.fetch(new Request('http://localhost/api/logseq-memory/status'))
    const body = (await response?.json()) as { recentErrors: string[] }
    expect(body.recentErrors.length).toBe(1)
    expect(body.recentErrors[0]).toContain('mirrored read-only')
    for (const dispose of teardowns.splice(0)) dispose()
  })

  it('re-runs a sync queued while another sync was in flight (#8)', async () => {
    vi.useFakeTimers()
    const graph: FakeGraph = createFakeGraph()
    const logseqRoot = tempDir('logseq')
    installFakeDaemon(graph, { rootDir: logseqRoot })
    writeServerList(logseqRoot, [{ pid: 4242, port: FAKE_PORT }])
    const memoryRoot = join(tempDir('root'), 'memories')
    mkdirSync(memoryRoot, { recursive: true })
    const projectDir = join(memoryRoot, '--Users-hui-a--')
    mkdirSync(projectDir)
    writeFileSync(join(projectDir, 'bank.jsonl'), bankLine('m_1', 'hello', 100) + '\n')

    const { ctx, teardowns, registeredRoutes, memoryChangeListeners } = makeFakeCtx()
    apply(ctx, { logseqRoot, graphsDirName: 'graphs', memoryRoot, syncDebounceMs: 20, twoWay: false, fullResyncOnStart: false })

    // gate the FIRST /v1/invoke so runSync #1 stays in flight
    const fakeFetch = globalThis.fetch as (input: unknown, init?: unknown) => Promise<Response>
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let gated = false
    vi.stubGlobal('fetch', async (input: unknown, init?: unknown) => {
      const url = String(input)
      if (url.includes('/v1/invoke') && !gated) {
        gated = true
        await gate
      }
      return fakeFetch(input, init)
    })

    for (const listener of memoryChangeListeners) listener({ cwd: '/Users/hui/a' })
    await vi.advanceTimersByTimeAsync(20) // runSync #1 starts, blocks on the gate
    for (const listener of memoryChangeListeners) listener({ cwd: '/Users/hui/a' })
    await vi.advanceTimersByTimeAsync(20) // timer fires while in flight -> dirty marker
    release()
    await vi.advanceTimersByTimeAsync(20) // runSync #1 finishes -> dirty re-arm
    await vi.advanceTimersByTimeAsync(20) // runSync #2 completes

    const treeCalls = graph.calls.filter((call) => call.method === 'thread-api/get-page-blocks-tree')
    expect(treeCalls.length).toBeGreaterThanOrEqual(3) // >= 2 full syncs happened
    const route = registeredRoutes[0]
    const response = await route?.fetch(new Request('http://localhost/api/logseq-memory/status'))
    const body = (await response?.json()) as { projects: Array<{ lastSyncAt?: number }>; queueDepth: number }
    expect(body.projects[0]?.lastSyncAt).toBeTypeOf('number')
    expect(body.queueDepth).toBe(0)
    for (const dispose of teardowns.splice(0)) dispose()
  })
})
