import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DaemonClient, readServerList, repoName } from '../src/daemon-client.ts'
import { outlinerOp } from '../src/graph-bootstrap.ts'
import { createFakeGraph, installFakeDaemon, writeServerList, FAKE_PORT } from './fake-daemon.ts'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lms-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('readServerList', () => {
  it('parses pid/port lines and skips malformed ones', () => {
    const root = tempDir()
    writeFileSync(join(root, 'server-list'), '111 46011\nnot a line\n222 46012\n')
    expect(readServerList(root)).toEqual([
      { pid: 111, port: 46011 },
      { pid: 222, port: 46012 },
    ])
  })

  it('returns [] when the file is missing', () => {
    expect(readServerList(join(tempDir(), 'nope'))).toEqual([])
  })
})

describe('repoName', () => {
  it('prefixes the db repo name', () => {
    expect(repoName('dsh-memory')).toBe('logseq_db_dsh-memory')
  })
})

describe('DaemonClient', () => {
  it('adopts a ready daemon from server-list and invokes through it', async () => {
    const graph = createFakeGraph()
    const root = tempDir()
    installFakeDaemon(graph, { rootDir: root })
    writeServerList(root, [{ pid: 4242, port: FAKE_PORT }])
    const client = new DaemonClient({
      graph: 'dsh-memory',
      logseqRoot: root,
      graphsDirName: 'graphs',
      logseqRepo: undefined,
      daemonBundle: undefined,
      daemonNodeModules: undefined,
    })
    await client.open()
    expect(client.endpoint?.port).toBe(FAKE_PORT)
    expect(client.endpoint?.adopted).toBe(true)
    // The adopted daemon's real pid is surfaced (not the port — #11).
    expect(client.endpoint?.pid).toBe(4242)
    // Pages are created via the :create-page OUTLINER OP — there is no
    // create-page RPC (#3/#4).
    const payload = (await client.invoke('apply-outliner-ops', [
      [outlinerOp('create-page', ['Test Page', {}])],
      {},
    ])) as Record<string, unknown>
    const created = payload[':result'] as [string, string]
    expect(created[0]).toBe('Test Page')
    expect(typeof created[1]).toBe('string')
    const tree = (await client.invoke('get-page-blocks-tree', [created[1]])) as unknown[]
    expect(Array.isArray(tree)).toBe(true)
    expect(tree.length).toBe(1)
    // Bare RPC methods are rejected exactly like the real daemon.
    await expect(client.invoke('create-page', ['X', {}])).rejects.toThrow(/not found thread-api/)
    await client.dispose()
    expect(client.endpoint).toBeNull()
  })

  it('keeps a single handle across concurrent opens', async () => {
    const graph = createFakeGraph()
    const root = tempDir()
    installFakeDaemon(graph, { rootDir: root })
    writeServerList(root, [{ pid: 4242, port: FAKE_PORT }])
    const client = new DaemonClient({ graph: 'dsh-memory', logseqRoot: root, graphsDirName: 'graphs' })
    await Promise.all([client.open(), client.open(), client.open()])
    // Every recorded call rides the thread-api/ namespace and no create-page
    // RPC ever exists (#1/#4).
    await client.invoke('get-page-blocks-tree', ['no-such-page'])
    expect(graph.calls.length).toBeGreaterThan(0)
    for (const call of graph.calls) {
      expect(call.method.startsWith('thread-api/')).toBe(true)
      expect(call.method).not.toContain('create-page')
    }
    expect(client.endpoint?.port).toBe(FAKE_PORT)
    await client.dispose()
  })

  // P1 regression: the real db-worker daemon creates its date-named log file
  // only when IT starts (ensure-log-file!), so a pre-spawn log snapshot can
  // miss it entirely — discovery must come from server-list + /healthz.
  it('discovers the spawned daemon via server-list even with no pre-existing log file', async () => {
    const graph = createFakeGraph()
    const root = tempDir()
    installFakeDaemon(graph, { rootDir: root })
    const graphDir = join(root, 'graphs', 'dsh-memory')
    mkdirSync(graphDir, { recursive: true }) // empty — no db-worker-node-* logs
    const bundle = join(root, 'fake-daemon-bundle.js')
    writeFileSync(bundle, '') // spawn target; the daemon itself is simulated
    const client = new DaemonClient({
      graph: 'dsh-memory',
      logseqRoot: root,
      graphsDirName: 'graphs',
      logseqRepo: undefined,
      daemonBundle: bundle,
    })
    // The daemon registers in server-list only AFTER binding — later than
    // the spawn snapshot, mirroring ensure-log-file! timing.
    const registration = setTimeout(() => {
      writeFileSync(join(root, 'server-list'), `4242 ${FAKE_PORT}\n`)
    }, 700)
    try {
      await client.open()
      expect(client.endpoint?.port).toBe(FAKE_PORT)
      // The healthz-confirmed REAL pid wins over child.pid (#11).
      expect(client.endpoint?.pid).toBe(4242)
      expect(client.endpoint?.adopted).toBe(false)
      // Discovery never needed a log file: the dir is still empty.
      expect(readdirSync(graphDir).filter((f) => f.startsWith('db-worker-node-'))).toEqual([])
    } finally {
      clearTimeout(registration)
      await client.dispose()
    }
  })

  it('falls back to tailing a log file the daemon creates after spawn', async () => {
    const graph = createFakeGraph()
    const root = tempDir()
    installFakeDaemon(graph, { rootDir: root })
    const graphDir = join(root, 'graphs', 'dsh-memory')
    mkdirSync(graphDir, { recursive: true })
    const bundle = join(root, 'fake-daemon-bundle.js')
    writeFileSync(bundle, '')
    const client = new DaemonClient({
      graph: 'dsh-memory',
      logseqRoot: root,
      graphsDirName: 'graphs',
      logseqRepo: undefined,
      daemonBundle: bundle,
    })
    // No server-list entry at all: only the ready line in a log file that
    // did not exist when open() snapshotted the directory.
    const day = new Date().toISOString().slice(0, 10).replaceAll('-', '')
    const write = setTimeout(() => {
      writeFileSync(
        join(graphDir, `db-worker-node-${day}.log`),
        'other startup noise\n:db-worker-node-ready {:host "127.0.0.1", :port 46011}\n',
      )
    }, 700)
    try {
      await client.open()
      expect(client.endpoint?.port).toBe(FAKE_PORT)
      expect(client.endpoint?.pid).toBe(4242)
    } finally {
      clearTimeout(write)
      await client.dispose()
    }
  })

  it('fails fast when no daemon serves the graph and no bundle is configured', async () => {
    const root = tempDir()
    const client = new DaemonClient({ graph: 'dsh-memory', logseqRoot: root, graphsDirName: 'graphs' })
    await expect(client.open()).rejects.toThrow(/daemon bundle missing/)
    await client.dispose()
  })

  it('surfaces exception codes from invoke as errors', async () => {
    const graph = createFakeGraph()
    const root = tempDir()
    installFakeDaemon(graph, { rootDir: root })
    writeServerList(root, [{ pid: 4242, port: FAKE_PORT }])
    const client = new DaemonClient({ graph: 'dsh-memory', logseqRoot: root, graphsDirName: 'graphs' })
    await client.open()
    await expect(client.invoke('no-such-method', [])).rejects.toThrow(/not found thread-api/)
    await client.dispose()
  })
})
