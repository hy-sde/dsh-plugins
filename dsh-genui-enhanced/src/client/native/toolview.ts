/**
 * Native `render_ui` tool card.
 *
 * The host projects the repaired spec into the settled result's `meta`.
 * This keyed toolview reads that meta, renders it with {@link GenuiBlockView},
 * and publishes the spec to the session panel store so repeated calls update
 * one dock surface instead of stacking cards.
 * @module @hy-sde-org/dsh-genui/client/native/toolview
 */
import { Component, Mount } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Schema, Stream } from 'effect'
import { componentProps } from '@deepseek-ai/dsh-client-ui-primitives'
import css from '../GenuiBlock.module.css'
import { repairGenuiSpec } from '../guard.ts'
import { toolStateKey } from '../interaction-store.ts'
import type { GenuiSpec } from '../spec.ts'
import { applyPanelOperation } from '../panel-store.ts'
import { GenuiBlockView, type GenuiActionHandler } from './render.ts'

/** Props the Tool slot passes to the keyed `render_ui` view. */
export interface GenuiToolProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly block: {
    readonly callId?: string
    readonly meta?: unknown
    readonly seq?: number
  }
  readonly toolName: string
  readonly sessionId: string
  readonly openFile?: ((path: string, line?: number) => void) | undefined
}

interface ToolCardArgs {
  readonly spec: GenuiSpec
  readonly sessionId: string
  readonly callId: string
  readonly seq: number
  readonly openFile?: ((path: string, line?: number) => void) | undefined
}

function publish(args: ToolCardArgs): void {
  if (args.spec.items.length === 0) return
  applyPanelOperation(args.sessionId, {
    sourceId: JSON.stringify(['render_ui', args.callId]),
    order: [args.seq, -1, 0],
    mode: 'replace',
    spec: args.spec,
  })
}

function runCard(element: HTMLElement, args: ToolCardArgs, changes: Stream.Stream<ToolCardArgs>) {
  const view = new GenuiBlockView(element, {
    spec: args.spec,
    sessionId: args.sessionId,
    stateKey: toolStateKey(args.sessionId, args.callId),
    exportEnabled: true,
    ...args.openFile === undefined ? {} : { openFile: args.openFile },
  })
  publish(args)
  return Effect.acquireRelease(
    Effect.sync(() => view),
    current => Effect.sync(() => current.dispose()),
  ).pipe(
    Effect.flatMap(current => Stream.runForEach(changes, next => Effect.sync(() => {
      if (next.spec !== args.spec || next.sessionId !== args.sessionId || next.callId !== args.callId) {
        current.update({
          spec: next.spec,
          sessionId: next.sessionId,
          stateKey: toolStateKey(next.sessionId, next.callId),
          exportEnabled: true,
          ...next.openFile === undefined ? {} : { openFile: next.openFile },
        })
        publish(next)
      }
    }))),
    Effect.as(Component.noop),
  )
}

const ToolCard = Mount.make('GenuiTool.card', {
  args: Schema.Struct({
    spec: componentProps<GenuiSpec>(),
    sessionId: Schema.String,
    callId: Schema.String,
    seq: Schema.Number,
    openFile: Schema.optional(componentProps<(path: string, line?: number) => void>()),
  }),
}, runCard)

/**
 * Keyed tool card for `render_ui`.
 */
export const GenuiToolView = Html.component({
  name: 'GenuiToolView',
  props: componentProps<GenuiToolProps>(),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: $ => $.model,
  view: (h) => {
    const props = h.props
    const block = props.block
    const callId = typeof block.callId === 'string' ? block.callId : ''
    const spec = props.phase === 'result' && block.meta !== undefined ? repairGenuiSpec(block.meta) : null
    if (spec === null || spec.items.length === 0) {
      return h.div.class(css.toolFallback).attr('data-genui-tool', '').children(
        h.span.class(css.toolFallbackTitle).children(props.toolName),
        h.span.class(css.toolFallbackMeta).children(callId),
      )
    }
    return h.div.class(css.tool).attr('data-genui-tool', '').children(
      h.div
        .attr('data-genui-tool-card', '')
        .onMount(ToolCard({
          spec,
          sessionId: props.sessionId,
          callId,
          seq: typeof block.seq === 'number' ? block.seq : 0,
          ...props.openFile === undefined ? {} : { openFile: props.openFile },
        })),
    )
  },
})

/** One action relay is not attached to tool cards; keep the type import meaningful. */
export type GenuiToolActionHandler = GenuiActionHandler
