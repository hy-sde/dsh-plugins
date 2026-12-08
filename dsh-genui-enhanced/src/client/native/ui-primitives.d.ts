/**
 * The host runtime exports `componentProps` from its React-free primitives
 * package; this package's pinned dev copy predates that export, so declare the
 * single member the native renderer consumes.
 */
import type { Schema } from 'effect'

declare module '@deepseek-ai/dsh-client-ui-primitives' {
  /** Opaque same-process component props schema (reference equivalence). */
  export function componentProps<Props extends object>(): Schema.declare<Props, Props>
}
