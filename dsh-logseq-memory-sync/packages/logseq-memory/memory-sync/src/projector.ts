/**
 * Projector: bank snapshot → Logseq page.
 *
 * State (the per-project graph cache) is rebuilt from TREE READS of the
 * page; every block we own is recognized by its derived uuid (uuids.ts), so
 * no property reads are needed. When the tree read fails the cache is
 * "unknown" and the projector writes the FULL desired state — safe because
 * keep-uuid? insert is an idempotent upsert-merge and every property update
 * is an idempotent :transact, so correctness never depends on diff accuracy.
 *
 * Removals (bank row gone / deactivated) run only against a known cache;
 * with an unknown cache stale blocks are left in place and warned about.
 * Deletion of an entry block removes its subtree (context child included).
 *
 * Write shape: ONE atomic apply-outliner-ops batch per cycle for sections +
 * blocks + properties, then a second batch for context children (they
 * parent onto blocks created in the first batch). Batches are split when
 * they exceed maxBlocksPerBatch ops.
 *
 * Block maps and op options are ALWAYS built with kwMap: daemons reject
 * plain string keys ("Doesn't support namespace: block/title").
 */
import type { DaemonClient } from './daemon-client.ts'
import { ensurePage, ensureProperties, outlinerOp, readPageTree, type TreeBlock } from './graph-bootstrap.ts'
import { buildDesiredPage, DEFAULT_SEPARATOR, FALLBACK_SEPARATOR, pageNameFor, type DesiredBlock, type DesiredPage } from './project.ts'
import { sectionUuid, SECTION_KINDS, contextUuid, entryUuid, type SectionKind } from './uuids.ts'
import { readProjectSnapshot, type ProjectSnapshot } from './bank-read.ts'
import { kw, kwMap, uu } from './transit.ts'

export interface SyncTarget {
  projectKey: string
}

export interface SyncOutcome {
  projectKey: string
  pageName: string
  pageUuid: string
  inserted: number
  updated: number
  propsRefreshed: number
  removed: number
  batches: number
  /** True when the tree read failed and the full desired state was written. */
  fullWrite: boolean
}

interface CachedBlock {
  uuid: string
  title: string
  updatedAt?: number | undefined
}

interface ProjectGraphState {
  pageName: string
  pageUuid: string
  separator: string
  sections: Map<SectionKind, boolean>
  blocks: Map<string, CachedBlock>
}

export interface ProjectorOptions {
  pagePrefix: string
  maxBlocksPerBatch: number
  warn?: (message: string) => void
}

/** Every uuid the desired projection still owns (sections, entries, context children). */
function collectDesiredUuids(desired: DesiredPage): Set<string> {
  const uuids = new Set<string>()
  const walk = (block: DesiredBlock): void => {
    uuids.add(block.uuid)
    for (const child of block.children ?? []) walk(child)
  }
  for (const section of desired.sections) {
    uuids.add(section.uuid)
    for (const block of section.blocks) walk(block)
  }
  return uuids
}

export class Projector {
  private readonly states = new Map<string, ProjectGraphState>()
  /** uuid → expiry ts for blocks this projector just removed (reconciler skip list). */
  private readonly recentDeletes = new Map<string, number>()
  private propertiesEnsured = false

  constructor(
    private readonly client: DaemonClient,
    private readonly options: ProjectorOptions,
  ) {
    this.warn = options.warn ?? (() => {})
  }

  private readonly warn: (message: string) => void

  get trackedProjects(): string[] {
    return [...this.states.keys()]
  }

  /** Cached page uuid for a project, when known. */
  pageUuidOf(projectKey: string): string | undefined {
    return this.states.get(projectKey)?.pageUuid
  }

  /** True while a uuid was removed by THIS projector (reconciler skip list). */
  isSelfDelete = (uuid: string): boolean => {
    const now = Date.now()
    for (const [key, expiry] of this.recentDeletes) if (expiry <= now) this.recentDeletes.delete(key)
    return this.recentDeletes.has(uuid)
  }

  private recordSelfDeletes(uuids: string[]): void {
    const expiry = Date.now() + 30_000
    for (const uuid of uuids) this.recentDeletes.set(uuid, expiry)
  }

  async syncProject(memoryRoot: string, target: SyncTarget): Promise<SyncOutcome> {
    const snapshot = readProjectSnapshot(memoryRoot, target.projectKey)
    const existing = this.states.get(target.projectKey)
    let separator = existing?.separator ?? DEFAULT_SEPARATOR

    // Page: the :create-page op is idempotent by title; remember the
    // separator that worked — the fallback is PERSISTED into the state below,
    // otherwise every cycle would re-attempt the rejected page name.
    let pageName = pageNameFor(target.projectKey, { pagePrefix: this.options.pagePrefix, separator })
    let pageUuid: string
    try {
      pageUuid = await ensurePage(this.client, pageName)
    } catch (error) {
      if (separator === DEFAULT_SEPARATOR) {
        separator = FALLBACK_SEPARATOR
        pageName = pageNameFor(target.projectKey, { pagePrefix: this.options.pagePrefix, separator })
        pageUuid = await ensurePage(this.client, pageName)
      } else {
        throw error
      }
    }

    // Cache: rebuild from a fresh tree read; fall back to full-write mode.
    let state: ProjectGraphState
    let fullWrite = false
    try {
      const roots = await readPageTree(this.client, pageUuid)
      state = this.stateFromTree(target.projectKey, snapshot, pageName, pageUuid, separator, roots)
    } catch (error) {
      // Full-write invariant (module header): the cache is UNKNOWN — the page
      // may have been lost or recreated wholesale. Carry over only the page
      // coordinates; sections and blocks start EMPTY so every desired
      // section/block re-inserts instead of being suppressed by stale cache.
      fullWrite = true
      this.warn(`tree read failed for ${target.projectKey}; writing full state (${String(error)})`)
      state = {
        pageName,
        pageUuid,
        separator,
        sections: new Map(SECTION_KINDS.map((kind) => [kind, false as boolean])),
        blocks: new Map(),
      }
    }
    const desired = buildDesiredPage(snapshot, pageName)
    // The tree read is ground truth for block existence: a block the tree no
    // longer shows while its bank row is still desired must RE-INSERT on this
    // sync, so its cache entry is deliberately dropped here. Only carry the
    // previous cache forward for rows that vanished from the bank — they no
    // longer derive seeds, so a fresh tree pass cannot see their blocks and
    // removal detection needs the uuid we KNOW we wrote earlier.
    const desiredUuids = collectDesiredUuids(desired)
    if (existing !== undefined && !fullWrite) {
      for (const [uuid, cached] of existing.blocks) {
        if (!state.blocks.has(uuid) && !desiredUuids.has(uuid)) state.blocks.set(uuid, cached)
      }
    }
    this.states.set(target.projectKey, state)

    if (!this.propertiesEnsured) {
      await ensureProperties(this.client)
      this.propertiesEnsured = true
    }

    // Full-write re-inserts everything still desired; only cached entries
    // absent from the bank now have their removals skipped, so warn with that
    // count rather than the whole previous cache size.
    const staleCount = existing === undefined
      ? 0
      : [...existing.blocks.keys()].filter((uuid) => !desiredUuids.has(uuid)).length
    const outcome = await this.applyDiff(state, desired, fullWrite, staleCount)
    return { projectKey: target.projectKey, pageName, pageUuid, ...outcome, fullWrite }
  }

  /** Recognize our blocks among the tree roots via derived uuid seeds. */
  private stateFromTree(
    projectKey: string,
    snapshot: ProjectSnapshot,
    pageName: string,
    pageUuid: string,
    separator: string,
    roots: TreeBlock[],
  ): ProjectGraphState {
    const seeds = new Set<string>(SECTION_KINDS.map((kind) => sectionUuid(kind, projectKey)))
    for (const row of snapshot.entries) {
      seeds.add(entryUuid(projectKey, row.id))
      seeds.add(contextUuid(projectKey, row.id))
    }
    for (const lesson of snapshot.lessons) seeds.add(entryUuid(projectKey, lesson.id))
    if (snapshot.summary) seeds.add(entryUuid(projectKey, snapshot.summary.id))

    const sections = new Map<SectionKind, boolean>()
    const blocks = new Map<string, CachedBlock>()
    const visit = (block: TreeBlock): void => {
      if (seeds.has(block.uuid)) {
        const sectionKind = SECTION_KINDS.find((kind) => sectionUuid(kind, projectKey) === block.uuid)
        if (sectionKind) {
          sections.set(sectionKind, true)
        } else {
          blocks.set(block.uuid, { uuid: block.uuid, title: block.title, updatedAt: block.updatedAt })
        }
      }
      for (const child of block.children) visit(child)
    }
    for (const root of roots) visit(root)
    return { pageName, pageUuid, separator, sections, blocks }
  }

  private async applyDiff(
    state: ProjectGraphState,
    desired: DesiredPage,
    fullWrite: boolean,
    staleBlocks = 0,
  ): Promise<{ inserted: number; updated: number; propsRefreshed: number; removed: number; batches: number }> {
    const ops: unknown[] = []
    const contextOps: unknown[] = []
    // Property updates resolve datascript entity ids through ONE :aevt
    // :block/uuid datoms scan per sync cycle (lazily, only when a block
    // actually needs property work).
    let eids: Map<string, number> | null = null
    const resolveEids = async (): Promise<Map<string, number>> => {
      eids ??= await this.scanBlockEids()
      return eids
    }
    let inserted = 0
    let updated = 0
    let propsRefreshed = 0
    let removed = 0

    const desiredUuids = new Set<string>()
    // Cache mutations are STAGED and committed only after every batch
    // applies. Writing them before the RPC would leave phantom entries on a
    // failed invoke — the carry-forward loop would then suppress those
    // inserts forever (cached exists, equal title, fresh updatedAt).
    const sectionMarks: SectionKind[] = []
    const blockUpserts = new Map<string, CachedBlock>()
    const blockRemovals: string[] = []

    for (const section of desired.sections) {
      desiredUuids.add(section.uuid)
      if (!state.sections.get(section.kind)) {
        ops.push(insertBlockOp(section.uuid, section.title, state.pageUuid))
        sectionMarks.push(section.kind)
        inserted++
      }
    }

    for (const section of desired.sections) {
      for (const block of section.blocks) {
        desiredUuids.add(block.uuid)
        if (block.children) for (const child of block.children) desiredUuids.add(child.uuid)
        const cached = state.blocks.get(block.uuid)
        if (!cached) {
          ops.push(insertBlockOp(block.uuid, block.title, section.uuid))
          ops.push(...(await this.propertyUpdateOps(block, await resolveEids())))
          blockUpserts.set(block.uuid, { uuid: block.uuid, title: block.title, updatedAt: Date.now() })
          inserted++
        } else if (cached.title !== block.title) {
          // Updates ride the :transact map-form: :save-block and
          // :set-block-property both 500 on blocks that already carry
          // :dsh.property/* value entities (real-daemon E2E).
          ops.push(transactTitleOp(block.uuid, block.title))
          ops.push(...(await this.propertyUpdateOps(block, await resolveEids())))
          blockUpserts.set(block.uuid, { ...cached, title: block.title, updatedAt: Date.now() })
          updated++
        } else if (
          typeof cached.updatedAt !== 'number' ||
          propsTimestamp(block) > cached.updatedAt
        ) {
          // Content converged; the bank row is newer (or block age unknown) —
          // refresh metadata only. Idempotent, and reconcile ignores saves
          // whose content matches the bank, so this cannot ping-pong.
          ops.push(...(await this.propertyUpdateOps(block, await resolveEids())))
          propsRefreshed++
        }
        if (block.children) {
          for (const child of block.children) {
            if (state.blocks.has(child.uuid) || blockUpserts.has(child.uuid)) continue
            contextOps.push(insertBlockOp(child.uuid, child.title, block.uuid))
            blockUpserts.set(child.uuid, { uuid: child.uuid, title: child.title, updatedAt: Date.now() })
            inserted++
          }
        }
      }
    }

    // Removals only against a KNOWN cache — stale blocks stay put otherwise.
    if (!fullWrite) {
      for (const uuid of [...state.blocks.keys()]) {
        if (desiredUuids.has(uuid) || blockUpserts.has(uuid)) continue
        ops.push(outlinerOp('delete-blocks', [[uu(uuid)], {}]))
        blockRemovals.push(uuid)
        removed++
      }
    } else if (staleBlocks > 0) {
      this.warn(`full-write mode: skipping ${staleBlocks} cached removals for safety`)
    }

    let batches = 0
    for (const chunk of chunkOps(ops, this.options.maxBlocksPerBatch)) {
      await this.client.invoke('apply-outliner-ops', [chunk, {}])
      batches++
    }
    for (const chunk of chunkOps(contextOps, this.options.maxBlocksPerBatch)) {
      await this.client.invoke('apply-outliner-ops', [chunk, {}])
      batches++
    }
    // All batches applied — commit the staged cache mutations. A mid-way
    // failure throws above and leaves the cache untouched (re-applying an
    // applied prefix is safe: keep-uuid? inserts are idempotent upsert-merges,
    // save-block overwrites, delete-blocks no-ops unknown uuids).
    for (const kind of sectionMarks) state.sections.set(kind, true)
    for (const [uuid, cached] of blockUpserts) state.blocks.set(uuid, cached)
    for (const uuid of blockRemovals) state.blocks.delete(uuid)
    this.recordSelfDeletes(blockRemovals)
    return { inserted, updated, propsRefreshed, removed, batches }
  }

  private async invokeDatoms(args: unknown[]): Promise<unknown[][]> {
    const result: unknown = await this.client.invoke('datoms', args)
    return Array.isArray(result) ? (result as unknown[][]) : []
  }

  /** uuid → datascript entity id, from one :aevt :block/uuid scan. */
  private async scanBlockEids(): Promise<Map<string, number>> {
    const eids = new Map<string, number>()
    for (const row of await this.invokeDatoms([kw(':aevt'), kw('block/uuid')])) {
      const uuid = row[2]
      if (typeof uuid === 'string') eids.set(uuid, Number(row[0]))
    }
    return eids
  }

  /**
   * Property writes for a block that may ALREADY carry :dsh.property value
   * datoms: transact each property's VALUE ENTITY (:block/title — the value
   * entity is the child block set-block-property created). A prop with no
   * value entity falls back to fresh-style :set-block-property ONLY when the
   * block carries no :dsh.property value datoms at all (mixed states 500 on
   * real daemons); equal values are skipped entirely (no no-op transacts, no
   * updated-at churn).
   */
  private async propertyUpdateOps(
    block: DesiredBlock,
    eids: Map<string, number>,
  ): Promise<unknown[]> {
    const names = Object.keys(block.props)
    if (names.length === 0) return []
    const blockEid = eids.get(block.uuid)
    if (blockEid === undefined) return propertyOps(block)
    const valued = new Map<string, number>()
    for (const row of await this.invokeDatoms([kw(':eavt'), blockEid])) {
      const attr = row[1]
      if (typeof attr !== 'string' || !attr.startsWith(':dsh.property/')) continue
      if (typeof row[2] === 'number') valued.set(attr.slice(':dsh.property/'.length), row[2])
    }
    const ops: unknown[] = []
    for (const [name, entry] of Object.entries(block.props)) {
      const value = entry ?? ''
      const valueEid = valued.get(name)
      if (valueEid === undefined) {
        // Mixed state (some value entities present, this one missing) 500s on
        // real daemons, so the fresh-style fallback is only safe when the
        // block carries no :dsh.property value datoms at all; otherwise skip
        // like the unreadable-value-entity path.
        if (valued.size === 0) {
          ops.push(outlinerOp('set-block-property', [uu(block.uuid), kw(`:dsh.property/${name}`), value]))
        } else {
          this.warn(`property ${name} has no value entity on ${block.uuid}; skipping (block carries other value datoms)`)
        }
        continue
      }
      // One :eavt dump per value entity yields both its uuid and current
      // title, so unchanged values skip without an RPC-side write.
      const valueUuid = await this.valueEntityUuid(valueEid)
      if (valueUuid === undefined) {
        this.warn(`property value entity ${valueEid} unreadable for ${block.uuid}/${name}; skipping`)
        continue
      }
      if (valueUuid.title !== value) ops.push(transactTitleOp(valueUuid.uuid, value))
    }
    return ops
  }

  private async valueEntityUuid(
    valueEid: number,
  ): Promise<{ uuid: string; title: string } | undefined> {
    let uuid: string | undefined
    let title: string | undefined
    for (const row of await this.invokeDatoms([kw(':eavt'), valueEid])) {
      const attr = row[1]
      if (attr === ':block/uuid' && typeof row[2] === 'string') uuid = row[2]
      if (attr === ':block/title' && typeof row[2] === 'string') title = row[2]
    }
    if (uuid === undefined) return undefined
    return { uuid, title: title ?? '' }
  }
}

/**
 * Fresh-style property writes via :set-block-property. Only valid on blocks
 * that carry NO :dsh.property value datoms yet — real daemons 500 with
 * "Cannot store nil as a value" once value entities exist, so updates go
 * through propertyUpdateOps/:transact instead.
 */
function propertyOps(block: DesiredBlock): unknown[] {
  const ops: unknown[] = []
  for (const [name, value] of Object.entries(block.props)) {
    ops.push(outlinerOp('set-block-property', [uu(block.uuid), kw(`:dsh.property/${name}`), value]))
  }
  return ops
}

/**
 * :transact map-form op writing :block/title (and nothing else) on the block
 * addressed by a [:block/uuid <uuid>] lookup ref. Works on entry blocks AND
 * property value entities alike; the daemon bumps :block/updated-at itself.
 */
function transactTitleOp(uuid: string, title: string): unknown {
  return outlinerOp(
    'transact',
    [[kwMap([['db/id', [kw('block/uuid'), uu(uuid)]], ['block/title', title]])], {}],
  )
}

function propsTimestamp(block: DesiredBlock): number {
  const raw = block.props['dsh-updated-at']
  if (raw === undefined) return 0
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? 0 : parsed
}

/** insert-blocks op with a kw-map block payload and keep-uuid? (idempotent upsert-merge). */
function insertBlockOp(uuid: string, title: string, parentUuid: string): unknown {
  return outlinerOp(
    'insert-blocks',
    [[kwMap([['block/uuid', uu(uuid)], ['block/title', title]])], uu(parentUuid), kwMap([['keep-uuid?', true]])],
  )
}

function chunkOps(ops: unknown[], maxPerBatch: number): unknown[][] {
  const limit = Math.max(1, Math.floor(maxPerBatch))
  const chunks: unknown[][] = []
  for (let index = 0; index < ops.length; index += limit) {
    chunks.push(ops.slice(index, index + limit))
  }
  return chunks
}
