/**
 * Transit bridge between the plugin host (plain JSON world) and the Logseq
 * db-worker-node daemon (transit-json over /v1/invoke).
 *
 * Ported verbatim from dsh-logseq-manager `src/transit.ts`
 * (production-verified against desktop Logseq release daemons).
 *
 * Client-side conventions:
 * - `{$kw: "ns/name"}`   → transit Keyword VALUE (never a marker KEY — the
 *   daemon walker keywordizes string keys anyway, and `{:__kw ...}` maps broke
 *   datoms/pull during debugging).
 * - `{$uuid: "..."}`     → transit UUID.
 * - plain objects/arrays/scalars pass through; leading ':' stripped from
 *   object keys.
 *
 * Daemon-side conventions (verified): string keys keywordized by the
 * mapBuilder + keywordize-transit-args walker; Keyword/UUID values arrive as
 * cljs objects; tagged scalars fall back to {__tag, __rep} via defaultHandler.
 */
import Transit from 'transit-js'

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

export function kw(name: string): JsonValue {
  return { $kw: name.replace(/^:/, '') }
}

export function uu(value: string): JsonValue {
  return { $uuid: value }
}

/**
 * A map whose KEYS must arrive as real transit keywords — required by
 * release-build daemons (desktop Logseq), which lack the dev bundle's
 * daemon-side keywordize walker. Encoded via Transit.map with keyword keys,
 * so the daemon sees {:block/uuid #uuid ...} instead of string keys.
 */
export function kwMap(entries: Array<[string, JsonValue]>): JsonValue {
  return { $kwmap: entries }
}

export function encodeArgs(value: JsonValue): unknown {
  if (Array.isArray(value)) return value.map(encodeArgs)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, JsonValue>
    if (typeof record.$kw === 'string') return Transit.keyword(record.$kw.replace(/^:/, ''))
    if (typeof record.$uuid === 'string') return Transit.uuid(record.$uuid)
    if (Array.isArray(record.$kwmap)) {
      const flat: unknown[] = []
      for (const [key, item] of record.$kwmap as Array<[string | JsonValue, JsonValue]>) {
        // String keys become keywords (kwMap convention); already-marked keys
        // (kw()/uu() markers) pass through as-is (uuid-keyed delta maps).
        if (typeof key === 'string') flat.push(Transit.keyword(key.replace(/^:/, '')), encodeArgs(item))
        else flat.push(encodeArgs(key), encodeArgs(item))
      }
      // transit-js's bundled d.ts omits api.map (a standalone factory at
      // runtime) — cast instead of augmenting the package types.
      return (Transit as unknown as { map: (entries: unknown[]) => unknown }).map(flat)
    }
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(record)) {
      out[key.replace(/^:/, '')] = encodeArgs(item)
    }
    return out
  }
  return value
}

const reader = Transit.reader('json', {
  defaultHandler: (tag: string, rep: unknown) => ({ __tag: tag, __rep: rep }),
}) as { read: (payload: string) => unknown }

function isTransitUuid(value: unknown): boolean {
  try {
    return Boolean(Transit.isUUID(value))
  } catch {
    return false
  }
}

function keywordToString(value: { _ns?: unknown; _name: unknown }): string {
  const ns = typeof value._ns === 'string' && value._ns ? `${value._ns}/` : ''
  return `:${ns}${String(value._name)}`
}

function mapKey(key: JsonValue): string {
  return typeof key === 'string' ? key : JSON.stringify(key)
}

function normalize(value: unknown): JsonValue {
  if (Array.isArray(value)) return value.map(normalize)
  if (value === null || value === undefined) return null
  if (typeof value !== 'object') return value as JsonValue

  const source = value as Record<string, unknown> & { _entries?: unknown[] }
  if (isTransitUuid(value)) return String(value)
  // transit-js decodes KNOWN tags like "list"/"set" through its own built-in
  // decoders into TaggedValue {tag, rep, hashCode:-1} — the reader
  // defaultHandler never fires for them.
  if (typeof source.tag === 'string' && 'rep' in source && 'hashCode' in source) {
    const rep = normalize(source.rep)
    if (Array.isArray(rep) && ['list', 'set', 'vec', 'vector', 'array'].includes(source.tag)) {
      return rep
    }
    return { __tag: source.tag, __rep: rep }
  }
  if (typeof source.__tag === 'string') {
    const rep = normalize(source.__rep)
    if (Array.isArray(rep) && ['list', 'set', 'vector', 'array'].includes(source.__tag)) return rep
    return { __tag: source.__tag, __rep: rep }
  }
  if (typeof source._name === 'string' && 'hashCode' in source) {
    return keywordToString(source as never)
  }
  if (Array.isArray(source._entries)) {
    const out: Record<string, JsonValue> = {}
    const entries = source._entries as unknown[]
    for (let index = 0; index + 1 < entries.length; index += 2) {
      out[mapKey(normalize(entries[index]))] = normalize(entries[index + 1])
    }
    return out
  }
  const out: Record<string, JsonValue> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = normalize(item)
  }
  return out
}

export function decodeTransit(payload: string): JsonValue {
  return normalize(reader.read(payload))
}

interface InvokeResponse {
  ok?: boolean
  code?: string
  message?: string
  error?: string | { code?: string; message?: string }
  resultTransit?: string
}

const writer = Transit.writer('json', { cache: false }) as { write: (value: unknown) => string }

/** POST one method invocation to the daemon; returns the DECODED result. */
/** Build a transit map with arbitrary (already-marked) keys — e.g. uuid-keyed delta maps. */
export function rawMap(entries: Array<[JsonValue, JsonValue]>): JsonValue {
  return { $kwmap: entries }
}

/** Serialize a JsonValue tree (kw/uu/kwMap markers) to a transit-json wire string, the way the daemon writes payloads. */
export function encodeTransit(value: JsonValue): string {
  return writer.write(encodeArgs(value))
}

export async function invokeDaemon(
  port: number,
  repo: string,
  method: string,
  args: unknown[],
): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      method,
      argsTransit: writer.write(encodeArgs([repo, ...args] as JsonValue[])),
    }),
  })
  const body = (await response.json()) as InvokeResponse
  if (!response.ok || body.ok === false || body.code === 'exception') {
    const raw = body.message ?? body.error ?? `invoke ${method} failed (${response.status})`
    const detail =
      typeof raw === 'string'
        ? raw
        : typeof raw?.message === 'string'
          ? raw.message
          : JSON.stringify(raw)
    throw new Error(detail)
  }
  return body.resultTransit !== undefined ? decodeTransit(body.resultTransit) : body
}
