/**
 * dsh-logseq-memory-sync — host-plane cordis plugin.
 *
 * Wires the halves together:
 * - `memory/change` events (from the memory plugin) schedule a debounced
 *   projection of that project's bank into the Logseq graph.
 * - `fullResyncOnStart` mirrors every project dir under the memory root.
 * - the daemon SSE pump feeds decoded `sync-db-changes` deltas into the
 *   reconciler, which adopts human edits back into the bank via
 *   `ctx.memory.edit` (LWW, tombstones, self-delete skipping).
 *
 * Registers nothing on ctx.memory; consumes it. Never writes db.sqlite and
 * never SIGTERMs a daemon it did not spawn (DaemonClient enforces both).
 */
import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { encodeProjectKey } from '@hy-sde-org/dsh-memory'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { listProjectDirs, readProjectSnapshot } from './bank-read.ts'
import { DaemonClient } from './daemon-client.ts'
import { Projector } from './projector.ts'
import { Reconciler, type DeltaData } from './reconcile.ts'
import { decodeTransit } from './transit.ts'

/** Plugin configuration (all optional; defaults mirror the logseq-manager plugin). */
export interface LogseqMemorySyncConfig {
  enabled?: boolean
  /** Logseq app data root holding `server-list` + `graphs/`. */
  logseqRoot?: string
  graphsDirName?: string
  /** Dedicated DB-version graph name (never a personal .md graph). */
  graph?: string
  daemonBundle?: string | undefined
  daemonNodeModules?: string | undefined
  /** dsh-logseq checkout — needed only when the graph must be scaffolded. */
  logseqRepo?: string | undefined
  /** Memory bank root; defaults to `<dsh home>/memories`. */
  memoryRoot?: string
  pagePrefix?: string
  syncDebounceMs?: number
  twoWay?: boolean
  maxBlocksPerBatch?: number
  fullResyncOnStart?: boolean
  /** More tombstones than this per delta = structural rebuild, ignored. */
  maxTombstoneBatch?: number
}

interface Settings {
  enabled: boolean
  logseqRoot: string
  graphsDirName: string
  graph: string
  daemonBundle?: string | undefined
  daemonNodeModules?: string | undefined
  logseqRepo?: string | undefined
  memoryRoot: string
  pagePrefix: string
  syncDebounceMs: number
  twoWay: boolean
  maxBlocksPerBatch: number
  fullResyncOnStart: boolean
  maxTombstoneBatch: number
}

function expandHomePath(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

export function normalizeConfig(config: LogseqMemorySyncConfig = {}): Settings {
  return {
    enabled: config.enabled ?? true,
    logseqRoot: expandHomePath(config.logseqRoot ?? '/Users/hui/logseq'),
    graphsDirName: config.graphsDirName ?? 'graphs',
    graph: config.graph ?? 'dsh-memory',
    daemonBundle: config.daemonBundle,
    daemonNodeModules: config.daemonNodeModules,
    logseqRepo: config.logseqRepo ? expandHomePath(config.logseqRepo) : undefined,
    memoryRoot: expandHomePath(config.memoryRoot ?? join(resolveDshHome(), 'memories')),
    pagePrefix: config.pagePrefix ?? 'agent-memory',
    syncDebounceMs: Math.max(0, Math.floor(config.syncDebounceMs ?? 1_500)),
    twoWay: config.twoWay ?? true,
    maxBlocksPerBatch: Math.max(1, Math.floor(config.maxBlocksPerBatch ?? 200)),
    fullResyncOnStart: config.fullResyncOnStart ?? true,
    maxTombstoneBatch: Math.max(1, Math.floor(config.maxTombstoneBatch ?? 10)),
  }
}

interface ProjectStatus {
  pageName?: string | undefined
  lastSyncAt?: number | undefined
  lastError?: string | undefined
}

interface SyncStatus {
  projects: Map<string, ProjectStatus>
  queueDepth: number
  recentErrors: string[]
}

/**
 * projectKey → cwd registry (the sidecar that makes startup mirrors two-way).
 *
 * `encodeProjectKey` is lossy — a mirrored dir name cannot be turned back
 * into a cwd — and `memory/change` is the only place a real cwd appears. The
 * registry records those pairings in the PLUGIN's own state dir (a sibling of
 * the memory root, never inside the bank: the memory seam owns bank files),
 * so a restarted session tracks every previously-seen project for two-way
 * reconcile. Projects with no registry entry stay mirror-only.
 */
const REGISTRY_DIRNAME = 'logseq-memory-sync'

interface ProjectCwdRegistry {
  version: 1
  projects: Record<string, string>
}

function loadCwdRegistry(stateDir: string): Map<string, string> {
  const map = new Map<string, string>()
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, 'registry.json'), 'utf8')) as ProjectCwdRegistry
    if (raw && raw.version === 1 && typeof raw.projects === 'object' && raw.projects !== null) {
      for (const [projectKey, cwd] of Object.entries(raw.projects)) {
        if (typeof cwd === 'string' && cwd !== '') map.set(projectKey, cwd)
      }
    }
  } catch {
    // missing/corrupt registry → start empty; entries rebuild from events
  }
  return map
}

function saveCwdRegistry(stateDir: string, registry: Map<string, string>): void {
  const payload: ProjectCwdRegistry = { version: 1, projects: Object.fromEntries(registry) }
  mkdirSync(stateDir, { recursive: true })
  const file = join(stateDir, 'registry.json')
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(payload, null, 2))
  renameSync(tmp, file)
}

export const name = 'logseq-memory-sync'
export const inject = ['connection', 'memory']

export function apply(ctx: Context, config: LogseqMemorySyncConfig = {}): void {
  const settings = normalizeConfig(config)
  const status: SyncStatus = { projects: new Map(), queueDepth: 0, recentErrors: [] }
  const pushError = (message: string): void => {
    status.recentErrors.push(`${new Date().toISOString()} ${message}`)
    if (status.recentErrors.length > 50) status.recentErrors.shift()
    ctx.logger.warn(`logseq-memory-sync: ${message}`)
  }
  if (!settings.enabled) return

  const client = new DaemonClient({
    logseqRoot: settings.logseqRoot,
    graphsDirName: settings.graphsDirName,
    graph: settings.graph,
    daemonBundle: settings.daemonBundle,
    daemonNodeModules: settings.daemonNodeModules,
    logseqRepo: settings.logseqRepo,
    warn: pushError,
  })
  const projector = new Projector(client, {
    pagePrefix: settings.pagePrefix,
    maxBlocksPerBatch: settings.maxBlocksPerBatch,
    warn: pushError,
  })
  const reconciler = new Reconciler(ctx.memory, {
    memoryRoot: settings.memoryRoot,
    maxTombstoneBatch: settings.maxTombstoneBatch,
    warn: pushError,
  })

  const disposers: Array<() => void> = []
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const cwdByProject = new Map<string, string>()
  const inflight = new Set<string>()
  const dirty = new Set<string>()

  // #5 sidecar: plugin state dir NEXT TO the memory root (never inside it).
  const stateDir = join(dirname(settings.memoryRoot), REGISTRY_DIRNAME)
  const cwdRegistry = loadCwdRegistry(stateDir)
  for (const [projectKey, cwd] of cwdRegistry) cwdByProject.set(projectKey, cwd)
  const rememberCwd = (projectKey: string, cwd: string): void => {
    if (cwdByProject.get(projectKey) === cwd) return
    cwdByProject.set(projectKey, cwd)
    cwdRegistry.set(projectKey, cwd)
    try {
      saveCwdRegistry(stateDir, cwdRegistry)
    } catch (error) {
      pushError(`registry save failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const runSync = async (projectKey: string): Promise<void> => {
    if (inflight.has(projectKey)) {
      // A change landed mid-sync. Mark dirty so it re-runs after the current
      // cycle completes instead of evaporating (timer + queue slot are gone).
      dirty.add(projectKey)
      return
    }
    inflight.add(projectKey)
    try {
      const outcome = await projector.syncProject(settings.memoryRoot, { projectKey })
      // Snapshot AFTER the sync: the reconciler's LWW baseline must be the
      // bank as of sync completion, or a bank write landing mid-sync gets
      // compared against a pre-sync row and an older graph edit could win.
      const snapshot = readProjectSnapshot(settings.memoryRoot, projectKey)
      const cwd = cwdByProject.get(projectKey)
      if (cwd !== undefined) reconciler.track(projectKey, cwd, snapshot)
      const ps: ProjectStatus = status.projects.get(projectKey) ?? {}
      ps.pageName = outcome.pageName
      ps.lastSyncAt = Date.now()
      ps.lastError = undefined
      status.projects.set(projectKey, ps)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushError(`sync failed for ${projectKey}: ${message}`)
      const ps: ProjectStatus = status.projects.get(projectKey) ?? {}
      ps.lastError = message
      status.projects.set(projectKey, ps)
    } finally {
      inflight.delete(projectKey)
      if (dirty.delete(projectKey)) scheduleSync(projectKey)
    }
  }

  const scheduleSync = (projectKey: string): void => {
    const existing = timers.get(projectKey)
    if (existing !== undefined) clearTimeout(existing)
    else status.queueDepth++
    const timer = setTimeout(() => {
      timers.delete(projectKey)
      status.queueDepth--
      void runSync(projectKey)
    }, settings.syncDebounceMs)
    timer.unref?.()
    timers.set(projectKey, timer)
  }

  // Bank changed (save/learn/edit) → re-project that project after the debounce.
  disposers.push(
    ctx.on('memory/change', (payload: { cwd?: string }) => {
      const cwd = payload?.cwd
      if (typeof cwd !== 'string' || cwd === '') return
      const projectKey = encodeProjectKey(cwd)
      rememberCwd(projectKey, cwd)
      scheduleSync(projectKey)
    }),
  )

  // Full mirror of every project dir under the memory root at startup.
  // Registry-backed projects reconcile two-way (cwd came from a past
  // memory/change); the rest mirror only until their first change event.
  if (settings.fullResyncOnStart) {
    void (async () => {
      try {
        for (const projectKey of listProjectDirs(settings.memoryRoot)) {
          if (!cwdByProject.has(projectKey)) {
            pushError(
              `project ${projectKey} mirrored read-only: no cwd recorded yet — ` +
                'two-way adopt activates after its first memory/change',
            )
          }
          await runSync(projectKey)
        }
      } catch (error) {
        pushError(`full resync failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
  }

  // Two-way: decoded SSE deltas → reconciler (LWW adopt + human tombstones).
  if (settings.twoWay) {
    disposers.push(
      client.subscribe((event) => {
        if (event.type !== 'sync-db-changes') return
        if (typeof event.payload !== 'string' || event.payload === '') return
        let decoded: unknown
        try {
          decoded = decodeTransit(event.payload)
        } catch (error) {
          pushError(`delta decode failed: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
        // payload shape is [':sync-db-changes', data]
        const data = (Array.isArray(decoded) ? decoded[1] : decoded) as DeltaData
        reconciler
          .handleDelta(data, (uuid) => projector.isSelfDelete(uuid))
          .catch((error: unknown) =>
            pushError(`reconcile failed: ${error instanceof Error ? error.message : String(error)}`),
          )
      }),
    )
  }

  disposers.push(
    ctx.connection.fetch.register({
      path: '/api/logseq-memory/status',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () =>
        new Response(
          JSON.stringify({
            graph: settings.graph,
            twoWay: settings.twoWay,
            pagePrefix: settings.pagePrefix,
            memoryRoot: settings.memoryRoot,
            daemon: client.endpoint,
            queueDepth: status.queueDepth,
            projects: [...status.projects.entries()].map(([projectKey, ps]) => ({
              projectKey,
              pageName: ps.pageName,
              lastSyncAt: ps.lastSyncAt,
              lastError: ps.lastError,
            })),
            recentErrors: status.recentErrors.slice(-10),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    }),
  )

  ctx.effect(
    () => () => {
      for (const dispose of disposers.splice(0)) dispose()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      void client.dispose()
    },
    'logseq-memory-sync',
  )
}

export default { name, inject, apply }
