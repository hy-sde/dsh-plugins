/**
 * Native session panel dock.
 *
 * The `render_ui` tool card publishes each settled spec into the panel store;
 * this dock renders the folded snapshot in place above the composer and
 * re-renders the same block when the model updates it. Collapsed by default,
 * expandable, vertically resizable, with the template center and trophy
 * shelves hosted in the same body.
 * @module @hy-sde-org/dsh-genui/client/native/panel
 */
import { Component, Mount } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Schema } from 'effect'
import { componentProps } from '@deepseek-ai/dsh-client-ui-primitives'
import { subscribeLocale, t } from '../i18n/runtime.ts'
import { buildAchievementsSpec } from '../achievements.ts'
import { getAchievementSnapshot, subscribeAchievements } from '../achievement-store.ts'
import { genuiTemplates, categoryLabelKey, TEMPLATE_CATEGORIES, type TemplateCategory } from '../templates.ts'
import { panelStateKey } from '../interaction-store.ts'
import {
  clearSessionPanel, getPanelExpandToken, getPanelSpec, setLocalPanel,
  subscribePanel, subscribePanelExpand,
} from '../panel-store.ts'
import { recordPanel, recordTemplateUse } from '../achievement-store.ts'
import { append, classes, clear, copyText, el } from './dom.ts'
import { GenuiBlockView, type GenuiActionHandler } from './render.ts'
import type { GenuiSpec } from '../spec.ts'
import css from '../GenuiBlock.module.css'
import tplCss from '../TemplateDrawer.module.css'

const PANEL_HEIGHT_MIN = 120
const PANEL_HEIGHT_MAX = 600
const ONBOARD_KEY = 'dsh.genui.panel-hint'
const CATEGORIES = ['all', ...TEMPLATE_CATEGORIES] as const
type Category = TemplateCategory | 'all'

interface PanelArgs {
  readonly sessionId: string
  readonly sendGenuiAction: GenuiActionHandler
  readonly insertTemplate: (text: string) => void
  readonly openFile?: ((path: string, line?: number) => void) | undefined
}

/** One mounted dock: owns the panel DOM, block view and all subscriptions. */
class PanelView {
  private readonly unsubscribe: Array<() => void> = []
  private block: GenuiBlockView | undefined
  private preview: GenuiBlockView | undefined
  private spec: GenuiSpec | null = null
  private collapsed = true
  private height: number | null = null
  private drawer: 'templates' | 'achievements' | null = null
  private category: Category = 'all'
  private selected: string | null = null
  private copied = false
  private flash: string | null = null
  private flashTimer: ReturnType<typeof setTimeout> | undefined
  private hint = false
  private hintTimer: ReturnType<typeof setTimeout> | undefined
  private readonly root = el('section', { class: css.panel, attrs: { 'data-genui-panel': '' } })
  private readonly header = el('div', { class: css.panelHeader })
  private readonly body = el('div', { class: css.panelBody, attrs: { 'data-genui-panel-body': '' } })
  private readonly hintNode = el('div', { class: css.panelHint, attrs: { role: 'status' } })
  private readonly flashNode = el('div', { class: css.panelFlash, attrs: { role: 'status' } })

  constructor(private readonly host: HTMLElement, private readonly args: PanelArgs) {
    this.hint = this.hintVisible()
    this.unsubscribe.push(subscribePanel(() => { this.syncSpec() }))
    this.unsubscribe.push(subscribePanelExpand(() => {
      if (getPanelExpandToken(args.sessionId) > 0) {
        this.collapsed = false
        this.render()
      }
    }))
    this.unsubscribe.push(subscribeLocale(() => { this.render() }))
    this.unsubscribe.push(subscribeAchievements(() => {
      if (this.drawer === 'achievements') this.renderBody()
    }))
    this.syncSpec()
    this.render()
    if (this.spec !== null) recordPanel()
    if (this.hint) this.armHint()
  }

  dispose(): void {
    for (const off of this.unsubscribe.splice(0)) off()
    if (this.flashTimer !== undefined) clearTimeout(this.flashTimer)
    if (this.hintTimer !== undefined) clearTimeout(this.hintTimer)
    this.block?.dispose()
    this.preview?.dispose()
    clearSessionPanel(this.args.sessionId)
    this.host.replaceChildren()
  }

  private hintVisible(): boolean {
    try {
      return localStorage.getItem(ONBOARD_KEY) !== '1'
    } catch {
      return true
    }
  }

  private armHint(): void {
    this.hintTimer = setTimeout(() => {
      try { localStorage.setItem(ONBOARD_KEY, '1') } catch { /* private mode */ }
      this.hint = false
      this.render()
    }, 6000)
  }

  private syncSpec(): void {
    const next = getPanelSpec(this.args.sessionId)
    if (next !== this.spec) {
      this.spec = next
      if (next !== null) this.hint = this.hintVisible()
      this.render()
    }
  }

  private showFlash(text: string): void {
    this.flash = text
    if (this.flashTimer !== undefined) clearTimeout(this.flashTimer)
    this.flashTimer = setTimeout(() => {
      this.flash = null
      this.render()
    }, 2500)
    this.render()
  }

  private render(): void {
    if (this.spec === null) {
      this.host.replaceChildren()
      return
    }
    clear(this.header)
    clear(this.body)
    clear(this.root)
    const hasSpec = this.spec !== null
    this.root.hidden = false
    if (!this.collapsed) this.root.append(this.resizeHandle())
    const title = this.spec.title ?? t('panel.title.default')
    const toggle = el('button', {
      class: css.panelToggle, attrs: { type: 'button', 'aria-expanded': this.collapsed ? 'false' : 'true' },
      on: {
        click: () => {
          this.collapsed = !this.collapsed
          this.render()
        },
      },
    },
    el('span', { class: css.panelBadge }, t('panel.badge')),
    el('span', { class: css.panelTitle }, title),
    el('span', { class: css.panelChevron, attrs: { 'aria-hidden': 'true' } }, this.chevron()))
    const templates = el('button', {
      class: classes(css.panelTpl, this.drawer === 'templates' ? css.panelTplActive : undefined),
      attrs: { type: 'button', 'aria-label': t('panel.templates.aria'), title: t('panel.templates.title') },
      on: {
        click: () => {
          this.collapsed = false
          this.drawer = this.drawer === 'templates' ? null : 'templates'
          this.render()
        },
      },
    }, t('panel.templates'))
    const achievements = el('button', {
      class: classes(css.panelTpl, this.drawer === 'achievements' ? css.panelTplActive : undefined),
      attrs: { type: 'button', 'aria-label': t('panel.achievements.aria'), title: t('panel.achievements.title') },
      on: {
        click: () => {
          this.collapsed = false
          this.drawer = this.drawer === 'achievements' ? null : 'achievements'
          this.render()
        },
      },
    }, t('panel.achievements'))
    const close = el('button', {
      class: css.panelClose, attrs: { type: 'button', 'aria-label': t('panel.close.aria'), title: t('panel.close.aria') },
      on: {
        click: () => {
          this.drawer = null
          setLocalPanel(this.args.sessionId, null)
        },
      },
    }, el('span', { attrs: { 'aria-hidden': 'true' } }, '✕'))
    append(this.header, [toggle, templates, achievements, close])
    this.root.append(this.header)
    if (this.hint && this.drawer === null) {
      this.hintNode.textContent = t('panel.hint')
      this.root.append(this.hintNode)
    }
    if (!this.collapsed) {
      if (this.height !== null) this.body.style.height = `${String(this.height)}px`
      this.root.append(this.body)
      this.renderBody()
    }
    if (this.flash !== null) {
      this.flashNode.textContent = this.flash
      this.root.append(this.flashNode)
    }
    if (hasSpec) this.host.replaceChildren(this.root)
  }

  private chevron(): SVGElement {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('stroke', 'currentColor')
    path.setAttribute('d', this.collapsed ? 'M12 10L8.70711 6.70711C8.31658 6.31658 7.68342 6.31658 7.29289 6.70711L4 10' : 'M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6')
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('width', '14')
    svg.setAttribute('height', '14')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('aria-hidden', 'true')
    svg.append(path)
    return svg
  }

  private resizeHandle(): HTMLElement {
    const handle = el('div', {
      class: css.panelResizeHandle,
      attrs: { role: 'separator', 'aria-orientation': 'horizontal', 'aria-label': t('panel.resize.aria') },
    })
    handle.addEventListener('pointerdown', (event) => {
      event.preventDefault()
      const startHeight = this.height ?? 360
      const startY = event.clientY
      const move = (next: PointerEvent): void => {
        this.height = Math.min(PANEL_HEIGHT_MAX, Math.max(PANEL_HEIGHT_MIN, startHeight + (startY - next.clientY)))
        this.body.style.height = `${String(this.height)}px`
      }
      const up = (): void => {
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', up)
        handle.removeEventListener('pointercancel', up)
        handle.classList.remove(css.panelResizeHandleActive!)
      }
      handle.classList.add(css.panelResizeHandleActive!)
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', up)
      handle.addEventListener('pointercancel', up)
    })
    return handle
  }

  private renderBody(): void {
    clear(this.body)
    this.block?.dispose()
    this.block = undefined
    this.preview?.dispose()
    this.preview = undefined
    if (this.drawer === 'achievements') {
      const snapshot = getAchievementSnapshot()
      const spec = buildAchievementsSpec(snapshot.state, snapshot.unlocked)
      const mount = el('div', { class: tplCss.achievements, attrs: { 'data-genui-achievements': '' } })
      this.body.append(mount)
      this.block = new GenuiBlockView(mount, {
        spec, sessionId: this.args.sessionId, stateKey: panelStateKey('genui-achievements', JSON.stringify(spec)),
      })
      return
    }
    if (this.drawer === 'templates') {
      this.renderTemplates()
      return
    }
    if (this.spec === null) return
    this.block = new GenuiBlockView(this.body, {
      spec: this.spec, sessionId: this.args.sessionId,
      stateKey: panelStateKey(this.args.sessionId, JSON.stringify(this.spec)),
      exportEnabled: true,
      onAction: this.args.sendGenuiAction,
      ...this.args.openFile === undefined ? {} : { openFile: this.args.openFile },
    })
  }

  private renderTemplates(): void {
    const all = genuiTemplates()
    const items = this.category === 'all' ? [...all] : all.filter(item => item.category === this.category)
    const selected = this.selected === null ? undefined : all.find(item => item.id === this.selected)
    const wrap = el('div', { class: tplCss.wrap })
    const cats = el('div', { class: tplCss.cats, attrs: { role: 'tablist', 'aria-label': t('tpl.categories.aria') } })
    for (const category of CATEGORIES) {
      cats.append(el('button', {
        class: classes(tplCss.cat, this.category === category ? tplCss.catActive : undefined),
        attrs: { type: 'button', role: 'tab', 'aria-selected': this.category === category ? 'true' : 'false' },
        on: {
          click: () => {
            this.category = category
            this.selected = null
            this.renderBody()
          },
        },
      }, t(categoryLabelKey(category))))
    }
    const list = el('div', { class: tplCss.list })
    for (const item of items) {
      list.append(el('button', {
        class: classes(tplCss.card, this.selected === item.id ? tplCss.cardActive : undefined),
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.selected = this.selected === item.id ? null : item.id
            this.renderBody()
          },
        },
      },
      el('span', { class: tplCss.cardName }, item.name),
      el('span', { class: tplCss.cardMeta }, t(categoryLabelKey(item.category))),
      el('span', { class: tplCss.cardDesc }, item.description)))
    }
    wrap.append(cats, list)
    if (selected !== undefined) {
      const detail = el('div', { class: tplCss.detail, attrs: { 'data-genui-template-preview': '' } })
      const toolbar = el('div', { class: tplCss.toolbar },
        el('span', { class: tplCss.toolbarTitle }, selected.name),
        el('button', {
          class: tplCss.try, attrs: { type: 'button' },
          on: {
            click: () => {
              recordTemplateUse()
              this.args.insertTemplate(selected.instruction)
              this.showFlash(t('panel.flash.inserted'))
            },
          },
        }, t('tpl.try')),
        el('button', {
          class: tplCss.copy, attrs: { type: 'button' },
          on: {
            click: () => {
              void copyText(selected.instruction).then((ok) => {
                if (!ok) return
                this.copied = true
                this.renderBody()
                setTimeout(() => {
                  this.copied = false
                  if (this.drawer === 'templates') this.renderBody()
                }, 1500)
              })
            },
          },
        }, this.copied ? t('tpl.copied') : t('tpl.copy')))
      const preview = el('div', { class: tplCss.preview })
      this.preview = new GenuiBlockView(preview, {
        spec: selected.demo, sessionId: this.args.sessionId,
        stateKey: panelStateKey('genui-tpl', selected.id),
      })
      detail.append(toolbar, preview)
      wrap.append(detail)
    }
    this.body.append(wrap)
  }
}

const PanelMount = Mount.make('GenuiPanel.mount', {
  args: {
    sessionId: Schema.String,
    action: componentProps<GenuiActionHandler>(),
    insertTemplate: componentProps<(text: string) => void>(),
    openFile: Schema.optional(componentProps<(path: string, line?: number) => void>()),
  },
}, (node: HTMLElement, args: {
  readonly sessionId: string
  readonly action: GenuiActionHandler
  readonly insertTemplate: (text: string) => void
  readonly openFile?: ((path: string, line?: number) => void) | undefined
}) =>
  Effect.acquireRelease(
    Effect.sync(() => new PanelView(node, {
      sessionId: args.sessionId, sendGenuiAction: args.action, insertTemplate: args.insertTemplate,
      ...args.openFile === undefined ? {} : { openFile: args.openFile },
    })),
    view => Effect.sync(() => { view.dispose() }),
  ).pipe(Effect.as(Component.noop)))

/** Props the dock slot supplies (owner zone + this plugin's injection). */
export interface GenuiPanelProps {
  readonly sessionId: string
  readonly sendGenuiAction: GenuiActionHandler
  readonly insertTemplate: (text: string) => void
  readonly openFile?: ((path: string, line?: number) => void) | undefined
}

/** Native session panel dock. */
export const GenuiPanel = Html.component({
  name: 'GenuiPanel',
  props: componentProps<GenuiPanelProps>(),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: $ => $.model,
  view: h => h.div.attr('data-genui-panel-host', '').children(
    h.div.onMount(PanelMount({
      sessionId: h.props.sessionId,
      action: h.props.sendGenuiAction,
      insertTemplate: h.props.insertTemplate,
      ...h.props.openFile === undefined ? {} : { openFile: h.props.openFile },
    })),
  ),
})
