/**
 * One db-worker-node daemon client for the plugin's dedicated Logseq DB
 * graph. Ported from dsh-logseq-manager `src/daemon.ts` (production-verified),
 * collapsed to a single graph:
 *
 * 1. If a ready daemon for the repo advertises in `<logseqRoot>/server-list`
 *    and serves the same root — adopt it (desktop Logseq, the CLI, or a
 *    leaked worker from a previous session). Never fight it for the lock.
 * 2. Otherwise scaffold the graph storage (when `logseqRepo` is configured)
 *    and spawn `node <daemonBundle> --root-dir <root> --repo logseq_db_<graph>
 *    --owner-source cli`, discovering the bound port by tailing the per-graph
 *    `db-worker-node-*` logs for `:db-worker-node-ready {:host ..., :port N}`.
 *
 * Differences from the manager (documented for the lead report):
 * - spawn sets `NODE_PATH=<daemonNodeModules>` when configured, so the bundle
 *   can resolve keytar/ws/@zvec from a staged node_modules (the manager does
 *   not set env at all and relies on adoption in production).
 * - the storage scaffold only runs when the graph dir is missing (the manager
 *   runs createGraph before every spawn); this keeps the common existing-graph
 *   path working without `logseqRepo` configured.
 * - `warn` is injectable instead of `console.error`.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { invokeDaemon } from './transit.ts'
import { RPC_PREFIX } from './graph-bootstrap.ts'

export interface ServerListEntry {
  pid: number
  port: number
}

export interface DaemonEndpoint {
  pid: number
  port: number
  repo: string
  rootDir: string
  status: string
}

/** child=null marks an ADOPTED daemon — its owner shuts it down, never us. */
export interface DaemonHandle {
  /** Real daemon pid — captured at adoption/probe time, not child?.pid. */
  pid: number
  child: ChildProcess | null
  port: number
  repo: string
}

export interface DaemonEvent {
  type: string
  payload: string
}

export type EventListener = (event: DaemonEvent) => void

export interface DaemonClientOptions {
  logseqRoot: string
  graphsDirName: string
  graph: string
  daemonBundle?: string | undefined
  daemonNodeModules?: string | undefined
  logseqRepo?: string | undefined
  warn?: (message: string) => void
}

const READY_PATTERN = /:db-worker-node-ready \{:host "([^"]+)", :port (\d+)\}/g
/** Fresh-graph first open includes sqlite schema init (~20s observed); existing graphs open in ~1s. */
const DISCOVERY_TIMEOUT_MS = 45_000
const POLL_INTERVAL_MS = 400
const ADOPT_WINDOW_MS = 4_000
const SERVER_LIST_PATTERN = /^(\d+)\s+(\d+)$/
/** Log-tail markers of a lost lock fight (db busy or admission rejected). */
const LOCKED_LOG_PATTERN = /database is locked|repo-locked|ownership admission/i
/** Fetch/transport failures and ownership revocation that trigger re-scan. */
const RECOVERABLE_INVOKE_PATTERN =
  /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|terminated|repo-locked|ownership/i

export function repoName(graph: string): string {
  return `logseq_db_${graph}`
}

export function readServerList(root: string): ServerListEntry[] {
  const file = join(root, 'server-list')
  if (!existsSync(file)) return []
  const entries: ServerListEntry[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = SERVER_LIST_PATTERN.exec(line.trim())
    if (match?.[1] && match[2]) entries.push({ pid: Number(match[1]), port: Number(match[2]) })
  }
  return entries
}

/** GET /healthz — 200 when ready, 503 while starting; both carry identity. */
async function probeDaemon(port: number): Promise<DaemonEndpoint | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(1_200),
    })
    const body = (await response.json()) as Record<string, unknown>
    return {
      pid: Number(body.pid),
      port: Number(body.port ?? port),
      repo: String(body.repo ?? ''),
      rootDir: String(body['root-dir'] ?? ''),
      status: String(body.status ?? ''),
    }
  } catch {
    return null
  }
}

export class DaemonClient {
  private handle: DaemonHandle | null = null
  private opening: Promise<void> | null = null
  private readonly listeners = new Set<EventListener>()
  private readonly controller = new AbortController()
  private pumpRunning = false

  constructor(private readonly options: DaemonClientOptions) {}

  get graph(): string {
    return this.options.graph
  }

  get repo(): string {
    return repoName(this.options.graph)
  }

  get endpoint(): { pid: number; port: number; adopted: boolean } | null {
    if (!this.handle) return null
    return { pid: this.handle.pid, port: this.handle.port, adopted: !this.handle.child }
  }

  private get logseqRoot(): string {
    return this.options.logseqRoot
  }

  private get graphDir(): string {
    return join(this.logseqRoot, this.options.graphsDirName, this.options.graph)
  }

  private warn(message: string): void {
    this.options.warn?.(message)
  }

  private sameRoot(rootDir: string): boolean {
    return rootDir !== '' && resolve(rootDir) === resolve(this.logseqRoot)
  }

  private async healthy(port: number): Promise<boolean> {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
        signal: AbortSignal.timeout(1_500),
      })
      return response.ok
    } catch {
      return false
    }
  }

  /** First ready daemon for the repo advertised in the root's server-list. */
  private async discoverReadyDaemon(): Promise<DaemonEndpoint | null> {
    for (const entry of readServerList(this.logseqRoot)) {
      const endpoint = await probeDaemon(entry.port)
      if (
        endpoint &&
        endpoint.status === 'ready' &&
        endpoint.repo === this.repo &&
        this.sameRoot(endpoint.rootDir)
      ) {
        return endpoint
      }
    }
    return null
  }

  private async waitForReadyDaemon(windowMs: number): Promise<DaemonEndpoint | null> {
    const deadline = Date.now() + windowMs
    for (;;) {
      const found = await this.discoverReadyDaemon()
      if (found) return found
      if (Date.now() >= deadline) return null
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 500))
    }
  }

  /** Open (adopt or spawn) the graph's daemon. Idempotent; single-flight. */
  async open(): Promise<void> {
    if (this.opening) return this.opening
    const task = this.openInner().finally(() => {
      this.opening = null
    })
    this.opening = task
    return task
  }

  private async openInner(): Promise<void> {
    if (this.controller.signal.aborted) throw new Error('daemon client disposed')
    const existing = this.handle
    if (existing && (await this.healthy(existing.port))) return
    if (existing) this.kill()

    // 1. Adopt an already-running daemon — never fight it for the lock.
    const running = await this.discoverReadyDaemon()
    if (running) {
      if (this.controller.signal.aborted) throw new Error('daemon client disposed')
      this.handle = { child: null, port: running.port, repo: this.repo, pid: running.pid }
      return
    }

    // 2. Nobody serves the graph: ensure storage exists and spawn a worker.
    const { daemonBundle, daemonNodeModules, logseqRepo } = this.options
    if (!daemonBundle || !existsSync(daemonBundle)) {
      throw new Error(`daemon bundle missing or not configured: ${daemonBundle ?? '(none)'}`)
    }
    if (!existsSync(this.logseqRoot)) throw new Error(`logseq root missing: ${this.logseqRoot}`)

    if (!existsSync(this.graphDir)) {
      if (!logseqRepo) {
        throw new Error(
          `graph dir missing: ${this.graphDir} — set logseqRepo (autoCreateGraph) or open the graph once in Logseq`,
        )
      }
      const require = createRequire(join(logseqRepo, 'package.json'))
      const lifecycle = require(join(logseqRepo, 'deps/graph-lifecycle/index.cjs')) as {
        resolveStorage: (root: string, fallback: string) => string
        createGraph: (storage: string, repo: string) => unknown
      }
      lifecycle.createGraph(
        lifecycle.resolveStorage(this.logseqRoot, join(this.logseqRoot, this.options.graphsDirName)),
        this.repo,
      )
    }

    if (this.controller.signal.aborted) throw new Error('daemon client disposed')

    // Baseline offsets for tail discovery: pre-existing log bytes belong to
    // earlier runs, so tail reads start after them. The FILE LIST itself is
    // re-derived on every poll (the daemon creates its date-named log file
    // only at startup, after this snapshot).
    const logSizes = new Map<string, number>()
    if (existsSync(this.graphDir)) {
      for (const file of readdirSync(this.graphDir).filter((f) => f.startsWith('db-worker-node-'))) {
        logSizes.set(file, statSync(join(this.graphDir, file)).size)
      }
    }

    const child = spawn(
      'node',
      [daemonBundle, '--root-dir', this.logseqRoot, '--repo', this.repo, '--owner-source', 'cli'],
      {
        stdio: 'ignore',
        env:
          daemonNodeModules && daemonNodeModules !== ''
            ? { ...process.env, NODE_PATH: daemonNodeModules }
            : undefined,
      },
    )
    child.on('error', (error) => {
      this.warn(`daemon spawn failed: ${String(error)}`)
    })

    try {
      // PRIMARY discovery signal: the daemon self-registers in
      // <logseqRoot>/server-list as soon as it binds; log tailing is only the
      // fallback (see discoverSpawnedDaemon). A healthz-confirmed endpoint is
      // adopted with its REAL pid rather than child.pid.
      const endpoint = await this.discoverSpawnedDaemon(logSizes)
      if (endpoint === null) {
        throw new Error('spawned daemon did not become ready within the discovery window')
      }
      if (this.controller.signal.aborted) {
        child.kill('SIGTERM')
        this.handle = null
        throw new Error('daemon client disposed')
      }
      this.handle = { child, port: endpoint.port, repo: this.repo, pid: endpoint.pid || (child.pid ?? 0) }
    } catch (error) {
      // 3. The spawn lost the race or hit the lock — re-scan once before
      //    failing; another opener may have become ready in the meantime.
      //    Only SIGTERM when NO healthz-healthy daemon serves this graph —
      //    killing a healthy daemon just because discovery timed out would
      //    destroy a usable worker.
      const winner = await this.waitForReadyDaemon(ADOPT_WINDOW_MS)
      if (winner) {
        if (this.controller.signal.aborted) throw new Error('daemon client disposed')
        this.handle = { child: null, port: winner.port, repo: this.repo, pid: winner.pid }
        return
      }
      child.kill('SIGTERM')
      if (this.logTailHasLock(logSizes)) {
        throw new Error(
          `Graph "${this.options.graph}" is locked by another Logseq process that is not advertising in server-list. ` +
            'Close the graph in desktop Logseq (or kill the stale db-worker-node process), then retry.',
        )
      }
      throw error
    }
  }

  /** Re-list the graph log dir on every poll — the daemon creates its
   * date-named log file only when IT starts, so a pre-spawn snapshot can
   * miss today's file entirely (fresh graphs, first open of a day). */
  private currentLogFiles(): string[] {
    try {
      return existsSync(this.graphDir)
        ? readdirSync(this.graphDir).filter((file) => file.startsWith('db-worker-node-'))
        : []
    } catch {
      return []
    }
  }

  /** True when freshly-written log bytes show a lost lock fight. Consumes
   * the same offset map as discovery, so only unconsumed bytes are scanned. */
  private logTailHasLock(logSizes: Map<string, number>): boolean {
    for (const file of this.currentLogFiles()) {
      try {
        const path = join(this.graphDir, file)
        const from = logSizes.get(file) ?? 0
        const size = statSync(path).size
        if (size <= from) continue
        const tail = readFileSync(path).subarray(from).toString('utf8')
        logSizes.set(file, size)
        if (LOCKED_LOG_PATTERN.test(tail)) return true
      } catch {
        // log file may rotate; skip
      }
    }
    return false
  }

  /**
   * Discover the just-spawned daemon and return its healthz-verified
   * endpoint. PRIMARY signal: the daemon self-registers in
   * `<logseqRoot>/server-list` when it binds — re-parse that file and probe
   * /healthz on every poll, so discovery works even when the daemon has not
   * written (or has only just created) its log file. SECONDARY fallback:
   * tail fresh log bytes for the :db-worker-node-ready line, re-listing the
   * log directory each poll and healthz-verifying any port found there.
   * Returns null only after the full window elapsed without a healthy,
   * matching daemon.
   */
  private async discoverSpawnedDaemon(logSizes: Map<string, number>): Promise<DaemonEndpoint | null> {
    const deadline = Date.now() + DISCOVERY_TIMEOUT_MS
    for (;;) {
      if (this.controller.signal.aborted) throw new Error('daemon client disposed')
      // PRIMARY: server-list entries are appended by the daemon on bind.
      for (const entry of readServerList(this.logseqRoot)) {
        const endpoint = await probeDaemon(entry.port)
        if (this.matchesGraph(endpoint)) return endpoint
      }
      if (Date.now() >= deadline) return null
      await new Promise((resolveDelay) => setTimeout(resolveDelay, POLL_INTERVAL_MS))
      // SECONDARY: fresh log bytes only (offsets per file; new files start
      // at 0 because the map has no entry for them yet).
      for (const file of this.currentLogFiles()) {
        try {
          const path = join(this.graphDir, file)
          const from = logSizes.get(file) ?? 0
          const size = statSync(path).size
          if (size <= from) continue
          const tail = readFileSync(path).subarray(from).toString('utf8')
          logSizes.set(file, size)
          for (const match of tail.matchAll(READY_PATTERN)) {
            const endpoint = await probeDaemon(Number(match[2]))
            if (this.matchesGraph(endpoint)) return endpoint
          }
        } catch {
          // log file may rotate; keep polling
        }
      }
      if (Date.now() >= deadline) return null
    }
  }

  /** A /healthz endpoint counts when it is ready, serves our repo, and sits
   * on our root directory. */
  private matchesGraph(endpoint: DaemonEndpoint | null): boolean {
    return (
      endpoint !== null && endpoint.status === 'ready' && endpoint.repo === this.repo && this.sameRoot(endpoint.rootDir)
    )
  }

  /**
   * Drop the handle and SIGTERM only a daemon WE spawned (an adopted daemon's
   * owner shuts it down). Deliberately does NOT abort the event controller:
   * the SSE pump self-heals by re-opening (adopt-or-spawn) on its next loop
   * iteration, so invoke-failure recovery does not permanently kill
   * subscriptions.
   */
  private kill(): void {
    const handle = this.handle
    if (!handle) return
    this.handle = null
    if (!handle.child) return // adopted daemon — its owner shuts it down
    try {
      handle.child.kill('SIGTERM')
    } catch {
      // already exited
    }
  }

  /** Invoke a thread-api method on the graph's daemon. `args` excludes the repo. */
  async invoke(method: string, args: unknown[]): Promise<unknown> {
    await this.open()
    const handle = this.handle
    if (!handle) throw new Error(`graph "${this.options.graph}" is not open`)
    const rpcMethod = method.startsWith(RPC_PREFIX) ? method : RPC_PREFIX + method
    try {
      return await invokeDaemon(handle.port, handle.repo, rpcMethod, args)
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      if (!RECOVERABLE_INVOKE_PATTERN.test(text)) throw error
      // The serving daemon died or its ownership was revoked (e.g. the
      // desktop took the graph over). Re-scan once: a fresh daemon takes
      // over transparently, otherwise drop the handle with guidance.
      const replacement = await this.waitForReadyDaemon(ADOPT_WINDOW_MS)
      if (replacement && replacement.port !== handle.port) {
        this.handle = { child: null, port: replacement.port, repo: handle.repo, pid: replacement.pid }
        return invokeDaemon(replacement.port, handle.repo, rpcMethod, args)
      }
      this.kill()
      if (/repo-locked|ownership/i.test(text)) {
        throw new Error(
          `Graph "${this.options.graph}" was taken over by another Logseq process. ` +
            'Close it there first, then reopen it here.',
        )
      }
      throw new Error(`The daemon serving graph "${this.options.graph}" went away. Reopen the graph.`)
    }
  }

  /**
   * Subscribe to the graph's change events (the daemon's SSE /v1/events).
   * One pump; it survives daemon restarts by re-reading the current handle's
   * port on every (re)connect. Returns an unsubscribe fn.
   */
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener)
    if (!this.pumpRunning) {
      this.pumpRunning = true
      void this.pumpEvents()
    }
    return () => {
      this.listeners.delete(listener)
    }
  }

  private dispatch(event: DaemonEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (error) {
        this.warn(`event listener failed: ${String(error)}`)
      }
    }
  }

  /** Forward the daemon's SSE change stream; reconnect until killed. */
  private async pumpEvents(): Promise<void> {
    const { controller } = this
    try {
      for (;;) {
        if (controller.signal.aborted) return
        const handle = this.handle
        if (!handle) {
          try {
            await this.open()
          } catch (error) {
            this.warn(`event pump open failed: ${String(error)}`)
          }
          if (controller.signal.aborted) return
          // open() failed or the graph is still coming up — back off before retrying.
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_000))
          continue
        }
        try {
          const response = await fetch(`http://127.0.0.1:${handle.port}/v1/events`, {
            signal: controller.signal,
          })
          if (!response.ok || !response.body) throw new Error(`events stream ${response.status}`)
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let boundary = buffer.indexOf('\n\n')
            while (boundary >= 0) {
              const frame = buffer.slice(0, boundary)
              buffer = buffer.slice(boundary + 2)
              boundary = buffer.indexOf('\n\n')
              for (const line of frame.split('\n')) {
                if (!line.startsWith('data: ')) continue
                try {
                  const parsed = JSON.parse(line.slice(6)) as { type?: unknown; payload?: unknown }
                  this.dispatch({
                    type: typeof parsed.type === 'string' ? parsed.type : '',
                    payload: typeof parsed.payload === 'string' ? parsed.payload : '',
                  })
                } catch {
                  // malformed frame — skip
                }
              }
            }
          }
        } catch (error) {
          if (controller.signal.aborted) return
          this.warn(`event stream error: ${String(error)}`)
          // A dead handle (e.g. the desktop closed the daemon) must not be
          // refetched forever: health-check it and drop it so the next loop
          // re-opens via the normal adopt-or-spawn path.
          const current = this.handle
          if (current && !(await this.healthy(current.port))) {
            this.handle = null
            this.warn(`daemon on port ${current.port} is gone; re-opening`)
          }
        }
        if (controller.signal.aborted) return
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_000))
      }
    } finally {
      this.pumpRunning = false
    }
  }

  async dispose(): Promise<void> {
    this.controller.abort()
    this.kill()
  }
}
