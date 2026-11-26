/**
 * Ambient type shim for `transit-js` (the package ships no usable types).
 * Mirrors the surface this plugin uses; the runtime API is the CJS default
 * export (transit-js ^0.8.874).
 */
declare module 'transit-js' {
  /** Cljs keyword decoded by the JSON reader: namespaced `:ns/name`. */
  interface TransitKeyword {
    _name: string
    _ns?: string
    hashCode(): number
  }

  /** Cljs UUID decoded by the JSON reader; stringifies to the uuid text. */
  interface TransitUuid {
    toString(): string
    hashCode(): number
  }

  interface TransitWriter {
    write(value: unknown): string
  }

  interface TransitReader {
    read(payload: string): unknown
  }

  interface TransitStatic {
    keyword(name: string): TransitKeyword
    uuid(value: string): TransitUuid
    /** Standalone map factory (omitted from transit-js's bundled d.ts). */
    map(entries: unknown[]): unknown
    isUUID(value: unknown): boolean
    writer(mode: string, options?: Record<string, unknown>): TransitWriter
    reader(mode: string, options?: Record<string, unknown>): TransitReader
  }

  const Transit: TransitStatic
  export default Transit
  export type { TransitKeyword, TransitUuid, TransitWriter, TransitReader, TransitStatic }
}
