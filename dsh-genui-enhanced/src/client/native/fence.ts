/**
 * Native `dsh-ui` fence layer.
 *
 * Registered into Chat's `conversation.chat.markdown.fence` slot under the
 * fence language `dsh-ui`. The fence body is resolved by the shared guard and
 * drawn by {@link GenuiBlockView}; no React root or JSX runtime is required.
 * @module @hy-sde-org/dsh-genui/client/native/fence
 */
import { Component, Mount } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Schema, Stream } from 'effect'
import { componentProps } from '@deepseek-ai/dsh-client-ui-primitives'
import { GenuiBlockView, type GenuiActionHandler } from './render.ts'

/** Props the Chat fence slot passes to its layers. */
export interface GenuiFenceProps {
  readonly lang: string
  readonly code: string
  readonly streaming: boolean
  readonly meta?: string | undefined
  readonly sessionId: string
}

interface RenderArgs {
  readonly code: string
  readonly streaming: boolean
  readonly sessionId: string
  readonly action: GenuiActionHandler
  readonly openFile?: ((path: string, line?: number) => void) | undefined
}

function runBlock(
  element: HTMLElement,
  args: RenderArgs,
  changes: Stream.Stream<RenderArgs>,
) {
  const view = new GenuiBlockView(element, {
    code: args.code,
    streaming: args.streaming,
    sessionId: args.sessionId,
    onAction: args.action,
    ...args.openFile === undefined ? {} : { openFile: args.openFile },
  })
  return Effect.acquireRelease(
    Effect.sync(() => view),
    current => Effect.sync(() => current.dispose()),
  ).pipe(
    Effect.flatMap(current => Stream.runForEach(changes, (next) => {
      return Effect.sync(() => {
        current.update({
          code: next.code,
          streaming: next.streaming,
          sessionId: next.sessionId,
          onAction: next.action,
          ...next.openFile === undefined ? {} : { openFile: next.openFile },
        })
      })
    })),
    Effect.as(Component.noop),
  )
}

const RenderBlock = Mount.make('GenuiBlock.render', {
  args: Schema.Struct({
    code: Schema.String,
    streaming: Schema.Boolean,
    sessionId: Schema.String,
    action: componentProps<GenuiActionHandler>(),
    openFile: Schema.optional(componentProps<(path: string, line?: number) => void>()),
  }),
}, runBlock)

/**
 * Build the native fence component bound to one action relay.
 * @param actionFor - resolves the per-session action handler.
 * @returns the component definition.
 */
export function makeGenuiFence(
  actionFor: (sessionId: string) => GenuiActionHandler,
  openFileFor?: (sessionId: string) => (path: string, line?: number) => void,
) {
  return Html.component({
    name: 'GenuiFence',
    props: componentProps<GenuiFenceProps>(),
    model: Schema.Struct({ generation: Schema.Number }),
    message: Schema.Never,
  }).make({
    init: () => ({ generation: 0 }),
    update: $ => $.model,
    view: h => h.div.attr('data-genui-native', '').children(
      h.div.key('block').children(
        h.div
          .attr('data-genui-block', '')
          .onMount(RenderBlock({
            code: h.props.code,
            streaming: h.props.streaming,
            sessionId: h.props.sessionId,
            action: actionFor(h.props.sessionId),
            ...openFileFor === undefined ? {} : { openFile: openFileFor(h.props.sessionId) },
          })),
      ),
    ),
  })
}
