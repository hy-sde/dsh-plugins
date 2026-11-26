/**
 * In-memory Logseq daemon used by the suites: stubs globalThis.fetch so a
 * real DaemonClient adopts the fake (server-list + /healthz) and then drives
 * the graph purely through /v1/invoke ops, exactly like the production path.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, vi } from 'vitest'
import Transit from 'transit-js'
import { decodeTransit, encodeArgs, kwMap, type JsonValue } from '../src/transit.ts'

const writer = Transit.writer('json', { cache: false })

export const FAKE_PORT = 46011
export const FAKE_ROOT = '/fake-logseq-root'

export interface FakeBlock {
  uuid: string
  title: string
  updatedAt: number
  pageUuid: string
  parentUuid: string | null
}

export interface FakeCall {
  method: string
  ops: unknown
  /** Number of decoded invoke args (ops and opts are separate args). */
  argsLen: number
}

/** One datascript datom: [entity, attribute (colon-prefixed), value]. */
export type FakeDatom = [e: number, a: string, v: unknown]

/** Property value entity: the child block a real daemon hangs the value on. */
export interface FakeValueEntity {
  eid: number
  uuid: string
  title: string
  updatedAt: number
  parentUuid: string
  ident: string
}

export interface FakeGraph {
  pages: Map<string, string>
  blocks: Map<string, FakeBlock>
  pageRoots: Map<string, string[]>
  props: Map<string, Map<string, string>>
  calls: FakeCall[]
  /** When true, create-page rejects titles containing '/' (separator probe path). */
  rejectSlashPages: boolean
  /** Datascript-style datom log backing the datoms RPC. */
  datoms: FakeDatom[]
  nextEid: number
  /** uuid → entity id, for entry blocks AND property value entities. */
  eidByUuid: Map<string, number>
  /** Value entities created by :set-block-property, keyed by uuid. */
  valueEntities: Map<string, FakeValueEntity>
}

export function createFakeGraph(): FakeGraph {
  return {
    pages: new Map(),
    blocks: new Map(),
    pageRoots: new Map(),
    props: new Map(),
    calls: [],
    rejectSlashPages: false,
    datoms: [],
    nextEid: 100,
    eidByUuid: new Map(),
    valueEntities: new Map(),
  }
}

function recordBlock(graph: FakeGraph, uuid: string, title: string): number {
  const eid = graph.nextEid++
  graph.eidByUuid.set(uuid, eid)
  graph.datoms.push(
    [eid, ':block/uuid', uuid],
    [eid, ':block/title', title],
    [eid, ':block/updated-at', Date.now()],
  )
  return eid
}

function setDatom(graph: FakeGraph, eid: number, attr: string, value: unknown): void {
  const existing = graph.datoms.find(([e, a]) => e === eid && a === attr)
  if (existing !== undefined) existing[2] = value
  else graph.datoms.push([eid, attr, value])
}

/** Drop every datom of a block and of the value entities parented by it. */
function removeBlockDatoms(graph: FakeGraph, uuid: string): void {
  const eid = graph.eidByUuid.get(uuid)
  if (eid === undefined) return
  graph.datoms = graph.datoms.filter(([e]) => e !== eid)
  graph.eidByUuid.delete(uuid)
  graph.props.delete(uuid)
  for (const [vuuid, entity] of [...graph.valueEntities]) {
    if (entity.parentUuid !== uuid) continue
    graph.datoms = graph.datoms.filter(([e]) => e !== entity.eid)
    graph.eidByUuid.delete(vuuid)
    graph.valueEntities.delete(vuuid)
  }
}

const REAL_VALUED_REJECTION = (eid: number): string =>
  `Cannot store nil as a value at {:db/ident nil, :db/id #datascript/AutoTempid [${eid}], ` +
  `:logseq.property/_created-from-property #datascript/AutoTempid [${eid + 1}]} ` +
  '(:transact/syntax — real-daemon rejection on blocks carrying :dsh.property/* values)'

/** Decoded invoke args arrive as [repo, ...args] with ':kw' string keys. */
function plainMap(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object') return {}
  const entries = (value as { _entries?: unknown[] })._entries
  if (Array.isArray(entries)) {
    const out: Record<string, unknown> = {}
    for (let i = 0; i + 1 < entries.length; i += 2) {
      out[String(entries[i]).replace(/^:/, '')] = entries[i + 1]
    }
    return out
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key.replace(/^:/, '')] = entry
  }
  return out
}

function opName(op: unknown): string {
  const raw = String((op as unknown[])[0])
  if (!raw.startsWith(':')) {
    throw new Error(`fake daemon: op name must be a transit keyword, got "${raw}"`)
  }
  return raw.slice(1)
}

function opArgs(op: unknown): unknown[] {
  return (op as unknown[])[1] as unknown[]
}

function treeBlock(graph: FakeGraph, uuid: string): JsonValue {
  const block = graph.blocks.get(uuid)
  const children: JsonValue[] = graph.blocks.get(uuid) === undefined
    ? []
    : [...graph.blocks.values()]
        .filter((child) => child.parentUuid === uuid)
        .map((child) => treeBlock(graph, child.uuid))
  // Keyword keys must ride kwMap — plain-object keys get their leading colon
  // stripped by encodeArgs, so tree blocks are emitted the way a real daemon
  // does (cljs keyword maps).
  return kwMap([
    ['block/uuid', uuid],
    ['block/title', block?.title ?? ''],
    ['block/updated-at', block?.updatedAt ?? 0],
    ['block/children', children],
  ])
}

function applyOp(graph: FakeGraph, op: unknown): unknown {
  const name = opName(op)
  const args = opArgs(op)
  switch (name) {
    case 'insert-blocks': {
      const payloads = (args[0] as unknown[]) ?? []
      const parentUuid = String(args[1])
      for (const raw of payloads) {
        const block = plainMap(raw)
        const uuid = String(block['block/uuid'])
        const title = String(block['block/title'] ?? block['block/content'] ?? '')
        const existing = graph.blocks.get(uuid)
        if (existing) {
          // Upsert semantics: an existing uuid re-links under the parent the
          // way a real insert-blocks does (e.g. re-insert after the block
          // vanished from the tree while its datom lingered).
          existing.title = title
          existing.updatedAt = Date.now()
          const eid = graph.eidByUuid.get(uuid)
          if (eid !== undefined) {
            setDatom(graph, eid, ':block/title', title)
            setDatom(graph, eid, ':block/updated-at', existing.updatedAt)
          }
          const newPageUuid = graph.blocks.get(parentUuid)?.pageUuid ?? parentUuid
          existing.parentUuid = graph.blocks.has(parentUuid) ? parentUuid : null
          existing.pageUuid = newPageUuid
          const roots = graph.pageRoots.get(newPageUuid) ?? []
          if (existing.parentUuid === null) {
            if (!roots.includes(uuid)) roots.push(uuid)
            graph.pageRoots.set(newPageUuid, roots)
          } else {
            graph.pageRoots.set(newPageUuid, roots.filter((root) => root !== uuid))
          }
          continue
        }
        const pageUuid = graph.blocks.get(parentUuid)?.pageUuid ?? parentUuid
        graph.blocks.set(uuid, {
          uuid,
          title,
          updatedAt: Date.now(),
          pageUuid,
          parentUuid: graph.blocks.has(parentUuid) ? parentUuid : null,
        })
        recordBlock(graph, uuid, title)
        const roots = graph.pageRoots.get(pageUuid) ?? []
        roots.push(uuid)
        graph.pageRoots.set(pageUuid, roots)
      }
      return
    }
    case 'save-block': {
      const block = plainMap(args[0])
      const uuid = String(block['block/uuid'])
      const eid = graph.eidByUuid.get(uuid)
      if (
        eid !== undefined &&
        graph.datoms.some(([e, a]) => e === eid && a.startsWith(':dsh.property/'))
      ) {
        throw new Error(REAL_VALUED_REJECTION(eid))
      }
      const existing = graph.blocks.get(uuid)
      if (existing) {
        existing.title = String(block['block/title'] ?? block['block/content'] ?? existing.title)
        existing.updatedAt = Date.now()
        if (eid !== undefined) {
          setDatom(graph, eid, ':block/title', existing.title)
          setDatom(graph, eid, ':block/updated-at', existing.updatedAt)
        }
      }
      return
    }
    case 'delete-blocks': {
      const uuids = (args[0] as unknown[]).map(String)
      for (const uuid of uuids) {
        const block = graph.blocks.get(uuid)
        if (!block) continue
        const roots = graph.pageRoots.get(block.pageUuid) ?? []
        graph.pageRoots.set(
          block.pageUuid,
          roots.filter((root) => root !== uuid),
        )
        for (const child of [...graph.blocks.values()].filter((b) => b.parentUuid === uuid)) {
          graph.blocks.delete(child.uuid)
          removeBlockDatoms(graph, child.uuid)
        }
        graph.blocks.delete(uuid)
        removeBlockDatoms(graph, uuid)
      }
      return
    }
    case 'set-block-property': {
      const uuid = String(args[0])
      const ident = String(args[1])
      const value = args[2]
      if (typeof value !== 'string') {
        throw new Error(`fake daemon: property values must be strings (${ident})`)
      }
      const blockEid = graph.eidByUuid.get(uuid)
      if (blockEid === undefined) {
        throw new Error(`Set block property failed: block or property doesn't exist (${uuid})`)
      }
      if (graph.datoms.some(([e, a]) => e === blockEid && a === ident)) {
        throw new Error(REAL_VALUED_REJECTION(blockEid))
      }
      const props = graph.props.get(uuid) ?? new Map<string, string>()
      props.set(ident.replace(/^:/, ''), value)
      graph.props.set(uuid, props)
      // Value-entity model (mirrors the real daemon): the value rides a CHILD
      // block whose :block/title IS the value string.
      const veid = graph.nextEid++
      const vuuid = randomUUID()
      graph.datoms.push(
        [veid, ':block/uuid', vuuid],
        [veid, ':block/title', value],
        [veid, ':block/parent', blockEid],
        [blockEid, ident, veid],
      )
      graph.eidByUuid.set(vuuid, veid)
      graph.valueEntities.set(vuuid, {
        eid: veid,
        uuid: vuuid,
        title: value,
        updatedAt: Date.now(),
        parentUuid: uuid,
        ident,
      })
      return
    }
    case 'transact': {
      // [:transact [[txMap opts]]] — :db/id is a [:block/uuid <uuid>] lookup
      // ref; works on entry blocks AND value entities. :block/updated-at is
      // bumped by the daemon itself (value-entity tx bumps the parent too).
      const txArgs = (args[0] as unknown[]) ?? []
      const txMap = plainMap(txArgs[0])
      const dbId = txMap['db/id']
      const newText = txMap['block/title']
      let uuid: string | undefined
      if (Array.isArray(dbId) && String(dbId[0]).replace(/^:/, '') === 'block/uuid') {
        uuid = String(dbId[1])
      }
      if (uuid === undefined) {
        throw new Error('fake daemon: :transact requires a [:block/uuid <uuid>] lookup ref')
      }
      const valueEntity = graph.valueEntities.get(uuid)
      if (valueEntity !== undefined) {
        if (typeof newText === 'string') {
          valueEntity.title = newText
          valueEntity.updatedAt = Date.now()
          setDatom(graph, valueEntity.eid, ':block/title', newText)
          setDatom(graph, valueEntity.eid, ':block/updated-at', valueEntity.updatedAt)
          const parent = graph.blocks.get(valueEntity.parentUuid)
          if (parent !== undefined) {
            parent.updatedAt = Date.now()
            const parentEid = graph.eidByUuid.get(parent.uuid)
            if (parentEid !== undefined) {
              setDatom(graph, parentEid, ':block/updated-at', parent.updatedAt)
            }
          }
        }
        return null
      }
      const existing = graph.blocks.get(uuid)
      if (existing === undefined) {
        throw new Error(`fake daemon: :transact block not found "${uuid}"`)
      }
      if (typeof newText === 'string') {
        existing.title = newText
        existing.updatedAt = Date.now()
        const eid = graph.eidByUuid.get(uuid)
        if (eid !== undefined) {
          setDatom(graph, eid, ':block/title', newText)
          setDatom(graph, eid, ':block/updated-at', existing.updatedAt)
        }
      }
      return null
    }
    case 'upsert-property': {
      // Idempotent ident creation; nothing for the fake to persist.
      return null
    }
    case 'create-page': {
      // [:create-page [title opts]] — result is [name uuid] (op.cljs:476).
      const title = String(args[0])
      if (graph.rejectSlashPages && title.includes('/')) {
        throw new Error('fake daemon: page title contains /')
      }
      const key = title.toLowerCase()
      let uuid = graph.pages.get(key)
      if (!uuid) {
        uuid = `${String(graph.pages.size + 1).padStart(8, '0')}-0000-4000-8000-000000000000`
        graph.pages.set(key, uuid)
        graph.pageRoots.set(uuid, [])
        pageTitles.set(uuid, title)
      }
      return [title, uuid]
    }
    default:
      throw new Error(`fake daemon: unknown outliner op "${name}"`)
  }
}

/** Page uuid → original title (page-block root title in the tree). */
const pageTitles = new Map<string, string>()

function invoke(graph: FakeGraph, rawMethod: string, args: JsonValue[]): unknown {
  // Real protocol: every RPC method rides the thread-api/ namespace; a bare
  // name throws `not found thread-api: :name` (db_worker_node.cljs).
  if (!rawMethod.startsWith('thread-api/')) {
    throw new Error(`not found thread-api: :${rawMethod}`)
  }
  const method = rawMethod.slice('thread-api/'.length)
  graph.calls.push({ method: rawMethod, ops: args[0], argsLen: args.length })
  switch (method) {
    case 'get-page-blocks-tree': {
      // Accepts a page NAME (lowercased lookup, like page-name-sanity-lc) or
      // a page uuid; a missing page is nil. The vec-tree is rooted AT the
      // page block — top-level blocks ride its :block/children.
      const probe = String(args[0])
      const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      const pageUuid = UUID_SHAPE.test(probe)
        ? (graph.pageRoots.has(probe) ? probe : undefined)
        : graph.pages.get(probe.toLowerCase())
      if (pageUuid === undefined) return null
      const title = pageTitles.get(pageUuid) ?? probe
      const children = (graph.pageRoots.get(pageUuid) ?? [])
        .filter((uuid) => graph.blocks.has(uuid))
        .map((uuid) => treeBlock(graph, uuid))
      const pageRoot = kwMap([
        ['block/uuid', pageUuid],
        ['block/title', title],
        ['block/updated-at', 0],
        ['block/children', children],
      ])
      return [pageRoot]
    }
    case 'apply-outliner-ops': {
      const ops = (args[0] as unknown[]) ?? []
      let last: unknown = null
      for (const op of ops) last = applyOp(graph, op)
      // apply-ops! returns the LAST op's result, wrapped as {:result ...}.
      // kwMap keeps the ':result' key a transit keyword (plain-object keys
      // would have their colon stripped by encodeArgs).
      return kwMap([['result', last as JsonValue]])
    }
    case 'datoms': {
      // [index & components] — ':aevt' narrows by attribute (, value);
      // ':eavt' by [entity (, attribute)]. Rows are [e a v] triples.
      const index = String(args[0])
      const c0 = args[1]
      const c1 = args[2]
      if (index !== ':aevt' && index !== ':eavt') {
        throw new Error(`fake daemon: unsupported datoms index "${index}"`)
      }
      return graph.datoms
        .filter((row) => {
          if (index === ':aevt') {
            if (c0 !== undefined && String(c0) !== row[1]) return false
            if (c1 !== undefined && row[2] !== c1) return false
            return true
          }
          if (c0 !== undefined && Number(c0) !== row[0]) return false
          if (c1 !== undefined && String(c1) !== row[1]) return false
          return true
        })
        .map((row) => [row[0], row[1], row[2]])
    }
    default:
      throw new Error(`not found thread-api: :${method}`)
  }
}

/**
 * Stub globalThis.fetch for /healthz (plain JSON) and /v1/invoke (transit).
 * Returns a restore function; tests can also grab `calls` off the graph.
 */
export function installFakeDaemon(
  graph: FakeGraph,
  options: { repo?: string; rootDir?: string } = {},
): void {
  const repo = options.repo ?? 'logseq_db_dsh-memory'
  const rootDir = options.rootDir ?? FAKE_ROOT
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/healthz')) {
      return Response.json({
        pid: 4242,
        port: FAKE_PORT,
        repo,
        'root-dir': rootDir,
        status: 'ready',
      })
    }
    if (url.endsWith('/v1/invoke')) {
      try {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          method?: string
          argsTransit?: string
        }
        const decoded = decodeTransit(String(body.argsTransit))
        let result: unknown
        try {
          const args = Array.isArray(decoded) ? (decoded.slice(1) as JsonValue[]) : []
          result = invoke(graph, String(body.method ?? ''), args)
        } catch (error) {
          return Response.json(
            { ok: false, code: 'exception', message: String(error) },
            { status: 500 },
          )
        }
        return Response.json({ ok: true, resultTransit: writer.write(encodeArgs(result as JsonValue)) })
      } catch (error) {
        return Response.json({ ok: false, code: 'exception', message: String(error) }, { status: 500 })
      }
    }
    return new Response('not found', { status: 404 })
  }
  vi.stubGlobal('fetch', fetchImpl)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Materialize a server-list entry so DaemonClient adopts the fake. */
export function writeServerList(root: string, entries: Array<{ pid: number; port: number }>): string {
  mkdirSync(root, { recursive: true })
  const body = entries.map(({ pid, port }) => `${pid} ${port}\n`).join('')
  writeFileSync(join(root, 'server-list'), body)
  return join(root, 'server-list')
}
