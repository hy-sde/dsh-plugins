/**
 * Thin Effect adapter over Pele's synchronous renderer and mounted view.
 *
 * Pele keeps its zero-runtime-dependency synchronous contract. Effect-aware
 * hosts that already carry Effect can use these wrappers for typed failures
 * and scope-owned teardown without forking the renderer. Diagram modules must
 * be registered with Pele before rendering, exactly as with the raw API.
 * `effect` and `pele` stay external so consumers share one runtime copy.
 * @module @hy-sde-org/dsh-genui/pele-effect
 */
import { Effect } from 'effect'
import {
  PeleError,
  mount,
  render,
  type MountOptions,
  type Mounted,
  type RenderOptions,
  type RenderResult,
} from 'pele'
import { mountAsync, renderAsync } from 'pele/lazy'

/** Source accepted by Pele's renderer: Mermaid text or an existing model. */
export type PeleSource = Parameters<typeof render>[0]

function asPeleError(cause: unknown): PeleError {
  return cause instanceof PeleError ? cause : new PeleError(cause instanceof Error ? cause.message : String(cause))
}

/**
 * Run Pele's synchronous renderer in a typed Effect failure channel.
 * @param source - Mermaid source (or a diagram model).
 * @param options - Pele render options passed through unchanged.
 * @returns an Effect yielding the render result or failing with {@link PeleError}.
 */
export function renderEffect(
  source: PeleSource,
  options?: RenderOptions,
): Effect.Effect<RenderResult, PeleError> {
  return Effect.try({
    try: () => render(source, options),
    catch: asPeleError,
  })
}

/**
 * Mount Pele into an element, owning teardown with the surrounding Effect scope.
 * @param element - host element for the rendered SVG.
 * @param source - Mermaid source.
 * @param options - Pele mount options passed through unchanged.
 * @returns a scoped Effect yielding the mounted view; closing the scope destroys it.
 */
export function mountScoped(
  element: HTMLElement,
  source: string,
  options?: MountOptions,
): Effect.Effect<Mounted, never, import('effect').Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => mount(element, source, options)),
    mounted => Effect.sync(() => { mounted.destroy() }),
  )
}

/**
 * Effect wrapper over Pele's lazy asynchronous renderer.
 * @param source - Mermaid source.
 * @param options - Pele render options passed through unchanged.
 * @returns an Effect yielding the render result or failing with {@link PeleError}.
 */
export function renderAsyncEffect(
  source: string,
  options?: RenderOptions,
): Effect.Effect<RenderResult, PeleError> {
  return Effect.tryPromise({ try: () => renderAsync(source, options), catch: asPeleError })
}

/**
 * Effect wrapper over Pele's lazy asynchronous mount.
 * @param element - host element for the rendered SVG.
 * @param source - Mermaid source.
 * @param options - Pele mount options passed through unchanged.
 * @returns an Effect yielding the mounted view or failing with {@link PeleError}.
 */
export function mountAsyncEffect(
  element: HTMLElement,
  source: string,
  options?: MountOptions,
): Effect.Effect<Mounted, PeleError> {
  return Effect.tryPromise({ try: () => mountAsync(element, source, options), catch: asPeleError })
}
