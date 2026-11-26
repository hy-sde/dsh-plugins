/**
 * Reconciler: Logseq graph changes → memory bank edits (the "two-way" half).
 *
 * Feed it decoded `sync-db-changes` deltas (see transit.decodeTransit). For
 * every block uuid in the delta we test membership against the per-project
 * derived seed sets (uuids.ts) — no property reads. Then:
 *
 * - block updated by a human, newer than the bank row, content differs
 *   → `memory.edit(ctx, 'update', { id, content })` (LWW adopt).
 * - block deleted by a human → `memory.edit(ctx, 'invalidate', { id })`
 *   (tombstone bank-side). Deletes the PROJECTOR caused are skipped via an
 *   injected self-delete predicate, and mass deletes (> maxTombstoneBatch)
 *   are ignored entirely (structural rebuild / page delete).
 *
 * Never adopted or invalidated: lesson ids ("lesson_*"), the summary id
 * ("summary_0"), section-parent seeds, and context child blocks (the bank
 * edit API takes no context field).
 */
import type { MemoryContext, MemoryEditInput, MemoryEditOp } from '@hy-sde-org/dsh-memory'
import type { ProjectSnapshot } from './bank-read.ts'
import { contextUuid, entryUuid, sectionUuid, SECTION_KINDS } from './uuids.ts'

/** Structural interface over ctx.memory — avoids importing the service class. */
export interface MemoryEditSurface {
  edit(context: MemoryContext, op: MemoryEditOp, input: MemoryEditInput): Promise<unknown>
}

export interface ReconcilerOptions {
  memoryRoot: string
  /** More tombstones than this in one delta = structural rebuild, ignore. */
  maxTombstoneBatch?: number
  warn?: (message: string) => void
}

export interface ReconcileCounts {
  adopted: number
  invalidated: number
  skipped: number
}

interface TrackedProject {
  projectKey: string
  cwd: string
  snapshot: ProjectSnapshot
}

interface SeedTarget {
  projectKey: string
  cwd: string
  kind: 'entry' | 'context' | 'section'
  bankId: string
}

/** Decoded sync-db-changes delta (post-normalize keyword keys). */
/**
 * Decoded sync-db-changes payload. transit-js normalizes keyword map keys to
 * ':name' strings, so every key this interface reads uses the leading-colon
 * convention end to end (inner block maps keep their ':block/uuid' reads).
 * Real daemon shape: {:graph-id, :rev, :op-id, :blocks uuid→{...},
 * :deleted uuid→{...}, :children {parent→{remove, upsert}}, :tx-meta …}.
 */
export interface DeltaData {
  ':repo'?: unknown
  ':graph-id'?: unknown
  ':rev'?: unknown
  ':op-id'?: unknown
  ':delta'?: {
    ':blocks'?: Record<string, unknown>
    ':deleted'?: Record<string, unknown>
  }
}

interface BlockDelta {
  uuid: string
  title?: unknown
  updatedAt?: unknown
}

export class Reconciler {
  private readonly tracked = new Map<string, TrackedProject>()
  private readonly seedCache = new Map<string, Map<string, SeedTarget>>()
  private readonly maxTombstoneBatch: number

  constructor(
    private readonly memory: MemoryEditSurface,
    private readonly options: ReconcilerOptions,
  ) {
    this.maxTombstoneBatch = Math.max(1, options.maxTombstoneBatch ?? 10)
  }

  /** Refresh the bank snapshot used for seed derivation + LWW comparisons. */
  track(projectKey: string, cwd: string, snapshot: ProjectSnapshot): void {
    this.tracked.set(projectKey, { projectKey, cwd, snapshot })
    this.seedCache.delete(projectKey)
  }

  forget(projectKey: string): void {
    this.tracked.delete(projectKey)
    this.seedCache.delete(projectKey)
  }

  get trackedProjects(): string[] {
    return [...this.tracked.keys()]
  }

  private seedsFor(projectKey: string): Map<string, SeedTarget> {
    const cached = this.seedCache.get(projectKey)
    if (cached) return cached
    const tracked = this.tracked.get(projectKey)
    if (!tracked) return new Map()
    const seeds = new Map<string, SeedTarget>()
    const put = (uuid: string, target: Omit<SeedTarget, 'projectKey' | 'cwd'>): void => {
      seeds.set(uuid, { projectKey, cwd: tracked.cwd, ...target })
    }
    for (const kind of SECTION_KINDS) put(sectionUuid(kind, projectKey), { kind: 'section', bankId: `__section__:${kind}` })
    for (const row of tracked.snapshot.entries) {
      put(entryUuid(projectKey, row.id), { kind: 'entry', bankId: row.id })
      put(contextUuid(projectKey, row.id), { kind: 'context', bankId: row.id })
    }
    for (const lesson of tracked.snapshot.lessons) put(entryUuid(projectKey, lesson.id), { kind: 'entry', bankId: lesson.id })
    if (tracked.snapshot.summary) put(entryUuid(projectKey, tracked.snapshot.summary.id), { kind: 'entry', bankId: tracked.snapshot.summary.id })
    this.seedCache.set(projectKey, seeds)
    return seeds
  }

  /** Attribute a graph-side uuid to a tracked project's seed. */
  private resolve(uuid: string): SeedTarget | undefined {
    for (const projectKey of this.tracked.keys()) {
      const seed = this.seedsFor(projectKey).get(uuid)
      if (seed) return seed
    }
    return undefined
  }

  private parseBlockDelta(raw: unknown): BlockDelta | null {
    if (raw === null || typeof raw !== 'object') return null
    const record = raw as Record<string, unknown>
    const uuid = typeof record[':block/uuid'] === 'string' ? record[':block/uuid'] : undefined
    if (!uuid) return null
    return { uuid, title: record[':block/title'], updatedAt: record[':block/updated-at'] }
  }

  /**
   * Apply one decoded delta. Returns per-action counts. Edits are issued
   * concurrently and failures are logged, never thrown — one bad row must
   * not stall the stream.
   */
  async handleDelta(data: DeltaData, isSelfDelete?: (uuid: string) => boolean): Promise<ReconcileCounts> {
    const counts: ReconcileCounts = { adopted: 0, invalidated: 0, skipped: 0 }
    const delta = data[':delta']
    if (!delta) return counts

    const edits: Array<{ context: MemoryContext; op: MemoryEditOp; input: MemoryEditInput; label: string }> = []

    const deleted = delta[':deleted']
    if (deleted && typeof deleted === 'object') {
      const uuids = Object.keys(deleted)
      const structural = uuids.length > this.maxTombstoneBatch
      if (structural) {
        this.options.warn?.(`ignoring ${uuids.length} deletions (structural rebuild guard)`)
        counts.skipped += uuids.length
      } else {
        for (const uuid of uuids) {
          if (isSelfDelete?.(uuid)) {
            counts.skipped++
            continue
          }
          const seed = this.resolve(uuid)
          if (!seed || seed.kind !== 'entry' || !isBankEntryId(seed.bankId)) {
            counts.skipped++
            continue
          }
          edits.push({
            context: { cwd: seed.cwd },
            op: 'invalidate',
            input: { id: seed.bankId },
            label: `invalidate ${seed.bankId}`,
          })
        }
      }
    }

    const blocks = delta[':blocks']
    if (blocks && typeof blocks === 'object') {
      for (const [uuid, raw] of Object.entries(blocks)) {
        const block = this.parseBlockDelta(raw)
        if (!block) continue
        const seed = this.resolve(block.uuid ?? uuid)
        if (!seed || seed.kind !== 'entry' || !isBankEntryId(seed.bankId)) {
          counts.skipped++
          continue
        }
        if (typeof block.title !== 'string' || block.title === '') {
          counts.skipped++
          continue
        }
        const row = this.tracked.get(seed.projectKey)?.snapshot.entries.find((entry) => entry.id === seed.bankId)
        if (!row) {
          counts.skipped++
          continue
        }
        const blockUpdatedAt = typeof block.updatedAt === 'number' ? block.updatedAt : 0
        if (blockUpdatedAt <= row.updatedAt || block.title === row.content) {
          counts.skipped++
          continue
        }
        edits.push({
          context: { cwd: seed.cwd },
          op: 'update',
          input: { id: seed.bankId, content: block.title },
          label: `update ${seed.bankId}`,
        })
      }
    }

    for (const edit of edits) {
      try {
        await this.memory.edit(edit.context, edit.op, edit.input)
        if (edit.op === 'update') counts.adopted++
        else counts.invalidated++
      } catch (error) {
        this.options.warn?.(`reconcile ${edit.label} failed: ${String(error)}`)
      }
    }
    return counts
  }
}

/** Only real bank rows (m_<ts>_<rand>) are adopt/tombstone targets. */
export function isBankEntryId(id: string): boolean {
  return id.startsWith('m_')
}
