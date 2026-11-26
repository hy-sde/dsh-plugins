/**
 * Graph bootstrap: the property idents and the per-project page that the
 * projection needs, plus a typed read of a page's block tree.
 *
 * Property idents are created with an EXPLICIT ident (never nil-ident — that
 * fabricates a random :user.property/<name>-<rand8> on every call and never
 * dedupes). The namespace must contain ".property" (:dsh/id is rejected with
 * "DB write failed with invalid data"). upsert-property with an explicit
 * ident is idempotent, so running this batch on every cold sync is safe.
 *
 * Block identity: we only ever touch blocks whose uuid we derived
 * deterministically (see uuids.ts), so the tree read below needs no property
 * lookups — daemon-generated property VALUE blocks simply never match a
 * derived seed and are ignored.
 */
import type { DaemonClient } from './daemon-client.ts'
import { kw, uu, kwMap } from './transit.ts'

/** Every daemon RPC method rides the thread-api/ namespace. */
export const RPC_PREFIX = 'thread-api/'

/**
 * One outliner op: `[name-keyword, args]`. The op name is a transit KEYWORD
 * (:create-page), not a string — the daemon's malli op schema validates
 * `[:op :keyword]` and dispatches on keyword literals, so plain-string op
 * names fail validation.
 */
export function outlinerOp(name: string, args: unknown[]): unknown[] {
  return [kw(name), args]
}

/** The six block-property idents written on entry blocks (string values only). */
export const DSH_PROPERTY_NAMES = [
  'dsh-id',
  'dsh-importance',
  'dsh-source',
  'dsh-created-at',
  'dsh-updated-at',
  'dsh-active',
] as const

export type DshPropertyName = (typeof DSH_PROPERTY_NAMES)[number]
export function dshPropertyIdent(name: DshPropertyName): string {
  return `:dsh.property/${name}`
}

/** One idempotent batch creating/updating all six property idents. */
export async function ensureProperties(client: DaemonClient): Promise<void> {
  const ops = DSH_PROPERTY_NAMES.map((name) =>
    outlinerOp('upsert-property', [kw(dshPropertyIdent(name)), {}, kwMap([['property-name', name]])]),
  )
  await client.invoke('apply-outliner-ops', [ops, {}])
}

/**
 * Ensure the page exists and return its block uuid.
 *
 * There is no :thread-api/create-page RPC — pages are created with the
 * :create-page OUTLINER OP inside a dedicated single-op apply-outliner-ops
 * batch. Probe first: get-page-blocks-tree accepts a page NAME (the daemon
 * lowercases lookups via page-name-sanity-lc) and returns nil when missing;
 * when the page exists the single tree root IS the page block, so its uuid
 * is ours. The create-page op answers {:result [name uuid]}; uuid rides [1].
 * `pageName` may contain "/" — callers fall back to a different separator
 * when the daemon rejects it.
 */
export async function ensurePage(client: DaemonClient, pageName: string): Promise<string> {
  const roots = await fetchPageTreeRoots(client, pageName, false)
  if (roots !== null && roots.length === 1) {
    const root = parseTreeBlock(roots[0])
    if (root !== null) return root.uuid
  }
  const decoded = await client.invoke('apply-outliner-ops', [
    [outlinerOp('create-page', [pageName, {}])],
    {},
  ])
  const result =
    decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)[':result']
      : null
  if (Array.isArray(result) && typeof result[1] === 'string') {
    return result[1]
  }
  throw new Error(`create-page op returned no uuid for "${pageName}"`)
}

/** A block as read from get-page-blocks-tree (only the fields we use). */
export interface TreeBlock {
  uuid: string
  title: string
  /** block/updated-at epoch ms, when the daemon reports it. */
  updatedAt?: number | undefined
  children: TreeBlock[]
}

interface RawTreeBlock {
  [key: string]: unknown
}

/**
 * Raw tree read. Returns null when the daemon reports the page as missing
 * (nil); an array of raw roots otherwise. `asUuid` selects the arg encoding:
 * a page uuid rides as a transit uuid, a page name as a plain string.
 */
async function fetchPageTreeRoots(
  client: DaemonClient,
  pageId: string,
  asUuid: boolean,
): Promise<unknown[] | null> {
  const decoded = await client.invoke('get-page-blocks-tree', [asUuid ? uu(pageId) : pageId])
  if (!Array.isArray(decoded)) return null
  return decoded
}

/**
 * Read the page's top-level blocks with their children. The daemon roots the
 * vec-tree AT the page block, so a single root whose uuid matches the queried
 * page uuid is unwrapped (its children are the top-level blocks) — matching
 * the production client. Property VALUE blocks appear among children like
 * real blocks — callers filter by derived uuid seeds instead of walking
 * property metadata.
 */
export async function readPageTree(client: DaemonClient, pageUuid: string): Promise<TreeBlock[]> {
  const roots = await fetchPageTreeRoots(client, pageUuid, true)
  if (roots === null) return []
  if (roots.length === 1) {
    const root = parseTreeBlock(roots[0])
    if (root !== null && root.uuid === pageUuid) return root.children
  }
  return roots.map(parseTreeBlock).filter((block): block is TreeBlock => block !== null)
}

function parseTreeBlock(raw: unknown): TreeBlock | null {
  if (raw === null || typeof raw !== 'object') return null
  const record = raw as RawTreeBlock
  const uuid = asString(record[':block/uuid'])
  if (!uuid) return null
  const updatedAt = record[':block/updated-at']
  const childrenRaw = record[':block/children']
  return {
    uuid,
    title: asString(record[':block/title']) ?? asString(record[':block/content']) ?? '',
    updatedAt: typeof updatedAt === 'number' ? updatedAt : undefined,
    children: Array.isArray(childrenRaw)
      ? childrenRaw.map(parseTreeBlock).filter((child): child is TreeBlock => child !== null)
      : [],
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
