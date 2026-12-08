/**
 * dsh-genui browser half (native Effect UI): the ```dsh-ui fence layer, the
 * keyed toolview for the `render_ui` tool, and the session panel dock.
 *
 * This entry is React-free. The fence registers into Chat's language-keyed
 * `conversation.chat.markdown.fence` slot; the body is resolved by the shared
 * guard and drawn as DOM by {@link GenuiBlockView}. Charts, Mermaid/Pele
 * diagrams, three.js scenes and plots still come from the plugin's lazy
 * engine assets, so the main bundle stays small.
 * @module @hy-sde-org/dsh-genui/client
 */
import { assetUrl } from './asset-loader.ts'
import { dictOf, setLocale, t } from './i18n/runtime.ts'
import { fileAddressFor } from './file-address.ts'
import { createPanelSlashSource } from './panel-command.ts'
import { makeGenuiFence } from './native/fence.ts'
import { GenuiPanel } from './native/panel.ts'
import type { GenuiActionHandler } from './native/render.ts'
import { GenuiToolView } from './native/toolview.ts'
import { mountAchievementToasts } from './native/toast.ts'

/** The plugin's entry id — mirrors the loader entry name (package name). */
const PLUGIN_ID = '@hy-sde-org/dsh-genui'

/** Add low-priority prefetch links for the lazy engine assets (mermaid/three). */
export function prefetchGenuiAssets(): void {
  if (typeof document === 'undefined') return
  for (const file of ['mermaid.js', 'three.js']) {
    if (document.head.querySelector(`link[rel="prefetch"][href="${assetUrl(file)}"]`) !== null) continue
    const link = document.createElement('link')
    link.rel = 'prefetch'
    link.as = 'script'
    link.href = assetUrl(file)
    document.head.appendChild(link)
  }
}

/** Locale service the host may provide (read optionally). */
interface LocaleService {
  register?: (namespace: string, dictionaries: Record<string, Record<string, string>>) => () => void
  getLocale?: () => { active?: string }
  subscribe?: (listener: () => void) => () => void
}

/** Conversation surface behind a session scope. */
interface ConversationLike {
  send: (message: string) => Promise<unknown>
}

/** Session scope surface behind `ctx.sessions.scope`. */
interface SessionScopeLike {
  get: (name: string) => unknown
}

/** Session list snapshot fields the file opener needs. */
interface SessionListLike {
  getSnapshot: () => { byId?: Record<string, { cwd?: string } | undefined> }
}

/** Sidebar tab service surface used by file links. */
interface SidebarRightLike {
  openResource?: (address: string, options?: { params: { line: number } }) => void
}

/** Slot service surface used here (the host owns the typed SlotMap). */
interface SlotsLike {
  inject: (name: string, register: () => unknown) => () => void
  register: (options: Record<string, unknown>, component: unknown) => () => void
}

/** Cordis services this entry consumes. */
interface NativeClientContext {
  readonly slots: SlotsLike
  readonly sessions: {
    scope: (sessionId: string) => SessionScopeLike | undefined
    list?: SessionListLike | undefined
  }
  readonly effect: (factory: () => () => void, label?: string) => void
  readonly get: (name: string, strict?: false) => unknown
  readonly inject?: (services: readonly string[], callback: (scope: {
    readonly get: (name: string) => unknown
    readonly effect: (factory: () => () => void, label?: string) => void
  }) => void) => unknown
}

/**
 * Relay one inline action back to the session's model turn.
 * @param ctx - client context.
 * @param sessionId - owning session.
 * @param action - action name from the spec.
 * @param payload - action payload.
 */
function sendInlineGenuiAction(
  ctx: NativeClientContext,
  sessionId: string,
  action: string,
  payload: Record<string, unknown>,
): void {
  const conversation = ctx.sessions.scope(sessionId)?.get('conversation')
  if (conversation === null || conversation === undefined || typeof (conversation as ConversationLike).send !== 'function') return
  const payloadText = Object.keys(payload).length === 0
    ? ''
    : t('action.payload', { json: JSON.stringify(payload) })
  void (conversation as ConversationLike).send(t('action.inline', { action, payload: payloadText })).catch(() => {
    // A failed prompt (session gone, agent busy) drops the action; the
    // rendered components stay interactive.
  })
}

/**
 * Bridge this package's locale to the host language preference and publish
 * its dictionaries; hosts without the service keep browser detection.
 * @param ctx - client context.
 * @returns disposer.
 */
function bridgeLocale(ctx: NativeClientContext): () => void {
  const locale = ctx.get('locale') as LocaleService | undefined
  if (locale === undefined) return () => {}
  const disposers: Array<() => void> = []
  try {
    disposers.push(locale.register?.('genui', { en: { ...dictOf('en') }, zh: { ...dictOf('zh') } }) ?? (() => {}))
  } catch {
    // Another GenUI instance already owns the namespace; rendering still reads
    // this package's own runtime dictionaries.
  }
  const sync = (): void => {
    const active = locale.getLocale?.().active
    if (typeof active === 'string') setLocale(active)
  }
  sync()
  if (locale.subscribe !== undefined) disposers.push(locale.subscribe(sync))
  return () => {
    for (const dispose of disposers) dispose()
  }
}

/**
 * Build the session-scoped file opener used by native link nodes and the
 * panel. The sidebar service is optional: hosts without it keep a plain link.
 * @param ctx - client context.
 * @param sessionId - owning session.
 * @returns path/line opener.
 */
function openFileFor(ctx: NativeClientContext, sessionId: string): (path: string, line?: number) => void {
  return (path, line) => {
    const sidebar = ctx.get('sidebarRight', false) as SidebarRightLike | undefined
    if (sidebar?.openResource === undefined) return
    const snapshot = ctx.sessions.list?.getSnapshot()
    const cwd = snapshot?.byId?.[sessionId]?.cwd
    const address = fileAddressFor(sessionId, cwd, path)
    if (line === undefined) sidebar.openResource(address)
    else sidebar.openResource(address, { params: { line } })
  }
}

/**
 * Relay a `/panel <instruction>` request to the model; the dock itself is the
 * immediate feedback and the model replaces the default panel content.
 * @param ctx - client context.
 * @param sessionId - owning session.
 * @param instruction - user instruction, already trimmed.
 */
function sendPanelInstruction(ctx: NativeClientContext, sessionId: string, instruction: string): void {
  const conversation = ctx.sessions.scope(sessionId)?.get('conversation')
  if (conversation === null || conversation === undefined || typeof (conversation as ConversationLike).send !== 'function') return
  void (conversation as ConversationLike).send(
    `用户执行了 /panel 并请求：${instruction}。请只输出一个 panel:true 的 dsh-ui 围栏来更新会话面板，内容按请求定制；回复文本至多一行 10 字以内的确认（如"已更新"），不要解释、不要普通围栏。`,
  ).catch(() => {
    // A failed prompt drops the instruction; the panel stays interactive.
  })
}

/**
 * Cordis client entry: install the native fence layer for the plugin
 * lifetime.
 * @param ctx - client plugin context.
 */
export function apply(ctx: NativeClientContext): () => void {
  const localeDispose = bridgeLocale(ctx)
  console.info('[genui] client active; renderer=effect-ui')
  const handlers = new Map<string, GenuiActionHandler>()
  const actionFor = (sessionId: string): GenuiActionHandler => {
    const existing = handlers.get(sessionId)
    if (existing !== undefined) return existing
    const handler: GenuiActionHandler = (action, payload) => {
      sendInlineGenuiAction(ctx, sessionId, action, payload)
    }
    handlers.set(sessionId, handler)
    return handler
  }
  const Fence = makeGenuiFence(actionFor, sessionId => openFileFor(ctx, sessionId))
  const disposers: Array<() => void> = [localeDispose]
  disposers.push(ctx.slots.inject('conversation.chat.markdown.fence', () => ctx.slots.register({
    name: 'conversation.chat.markdown.fence',
    key: 'dsh-ui',
    id: `${PLUGIN_ID}/fence/dsh-ui`,
  }, Fence)))
  disposers.push(ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: 'render_ui',
  }, GenuiToolView)))
  disposers.push(ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'genui-panel',
    order: 50,
    inject: (sessionId: string) => ({
      sendGenuiAction: (action: string, payload: Record<string, unknown>) => {
        const conversation = ctx.sessions.scope(sessionId)?.get('conversation')
        if (conversation === null || conversation === undefined || typeof (conversation as ConversationLike).send !== 'function') return
        const payloadText = Object.keys(payload).length === 0
          ? ''
          : t('action.payload', { json: JSON.stringify(payload) })
        void (conversation as ConversationLike).send(t('action.panel', { action, payload: payloadText })).catch(() => {
          // The panel stays interactive when the prompt cannot be sent.
        })
      },
      insertTemplate: (text: string) => {
        const scoped = ctx.sessions.scope(sessionId)
        const conversation = scoped?.get('conversation') as {
          input?: { for?(actx: unknown): { setDraft(text: string): void } | undefined }
        } | undefined
        conversation?.input?.for?.(scoped)?.setDraft(text)
      },
      openFile: (path: string, line?: number) => openFileFor(ctx, sessionId)(path, line),
    }),
  }, GenuiPanel)))
  disposers.push(mountAchievementToasts())
  ctx.inject?.(['inputTriggers'], (scope) => {
    const slash = scope.get('inputTriggers') as { registerSource(source: unknown): () => void } | undefined
    if (slash === undefined) return
    scope.effect(() => slash.registerSource(createPanelSlashSource((sessionId, instruction) => {
      sendPanelInstruction(ctx, sessionId, instruction)
    })), 'genui: /panel')
  })
  prefetchGenuiAssets()
  return () => {
    for (const dispose of disposers) dispose()
  }
}

/** Browser services this client needs: the slots registry and session scopes. */
export const inject = ['slots', 'sessions']
