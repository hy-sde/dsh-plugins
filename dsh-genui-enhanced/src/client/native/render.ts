/**
 * Native GenUI block renderer.
 *
 * React-free port of the declarative ```dsh-ui renderer: the fence body is
 * resolved through the same guard, computed-field evaluation and durable
 * interaction store, then built as DOM. Engine figures (ECharts, Mermaid/Pele,
 * three.js, editorial diagrams, plots) mount through the plugin's lazy assets.
 *
 * State contract: answers/fields persist in localStorage under a content key;
 * presentational state (open tab, table sort, plot params) lives for the mount.
 * @module @hy-sde-org/dsh-genui/client/native/render
 */
import css from '../GenuiBlock.module.css'
import { GENUI_LIMITS } from '../genui-runtime/index.ts'
import { resolveFence } from '../../shared/fence-resolve.ts'
import { evaluateComputed, resolveComputedSpec } from '../computed.ts'
import {
  compileSubmissionRegistry, isSubmissionMemberAnswered, resolveSubmitState,
  type RadioSubmissionMember, type SubmissionRegistry,
} from '../submission-registry.ts'
import { fenceStateKey, loadBlockState, saveBlockState } from '../interaction-store.ts'
import { parseDecimalNumber } from '../safe-math.ts'
import { t } from '../i18n/runtime.ts'
import type {
  GenuiAccordion, GenuiBlocks, GenuiCallout, GenuiChart, GenuiCheckbox, GenuiCode, GenuiCopy, GenuiDiff,
  GenuiAudio, GenuiEChart, GenuiFileTree, GenuiFileTreeNode, GenuiInput, GenuiJson, GenuiList, GenuiNode,
  GenuiPlot, GenuiQuiz, GenuiRadio, GenuiSelect, GenuiSlider, GenuiSpec, GenuiSubmit, GenuiSvg, GenuiSwitch,
  GenuiTable, GenuiTabs, GenuiTextarea, GenuiVideo,
} from '../spec.ts'
import { GENUI_COMPUTED_CELL, GENUI_CHECKBOX_VALUE } from '../spec.ts'
import type { BlockInteractionState } from '../interaction-store.ts'
import { classifyLinkTarget } from '../file-link.ts'
import { analyzeGenuiPortability } from '../artifact/portability.ts'
import { createGenuiArtifact } from '../artifact/create.ts'
import { downloadGenuiArtifactHtml, downloadGenuiArtifactJson } from '../artifact/download.ts'
import { GenuiExportError } from '../artifact/types.ts'
import artifactCss from '../artifact/ArtifactExport.module.css'
import { append, classes, clear, copyText, el, inline, svg, type ElProps } from './dom.ts'
import {
  figureTitle, mountEchart, mountMermaid, mountScene3d, renderChart, renderDiagram, renderIcon, renderPlot,
  svgImageSource, type Disposer,
} from './engines.ts'

/** Action relay supplied by the fence host. */
export type GenuiActionHandler = (action: string, payload: Record<string, unknown>) => void

/** Inputs of one GenUI block mount. */
export interface GenuiBlockInput {
  readonly code?: string
  /** Pre-resolved spec (tool cards and the session panel). */
  readonly spec?: GenuiSpec | undefined
  readonly streaming?: boolean
  readonly sessionId: string
  /** Durable-state key override; content-derived when omitted. */
  readonly stateKey?: string | undefined
  /** State restored before any stored state is read (standalone artifacts). */
  readonly initialState?: BlockInteractionState | undefined
  readonly onAction?: GenuiActionHandler | undefined
  /** Host file opener for `link` nodes that point at workspace files. */
  readonly openFile?: ((path: string, line?: number) => void) | undefined
  /** Receives the durable state after every interaction (artifact export). */
  readonly onStateSnapshot?: ((state: BlockInteractionState) => void) | undefined
  /** Show the artifact export menu above the settled block (tool cards/panel). */
  readonly exportEnabled?: boolean | undefined
}

interface TableState {
  column: number | null
  direction: 1 | -1
  page: number
  collapsed: Record<string, true>
  expanded: Record<string, true>
}

interface UiState {
  tabs: Record<string, number>
  accordions: Record<string, number | null>
  fileTree: Record<string, true>
  quiz: Record<string, number | null>
  plot: Record<string, number>
  copy: Record<string, boolean>
  table: Record<string, TableState>
  triggered: Record<string, number>
}

interface DurableState {
  answers: Record<string, string>
  multiAnswers: Record<string, string[]>
  fields: Record<string, string>
  secretFields: Set<string>
  invalidNumericFields: Set<string>
  locked: boolean
  round: number
}

const CALLOUT_TONES: Record<string, string> = {
  info: css.calloutInfo!, success: css.calloutSuccess!, warning: css.calloutWarning!, error: css.calloutError!,
}

function emptyDurable(): DurableState {
  return { answers: {}, multiAnswers: {}, fields: {}, secretFields: new Set(), invalidNumericFields: new Set(), locked: false, round: 0 }
}

function fromDurable(saved: BlockInteractionState | null): DurableState {
  if (saved === null) return emptyDurable()
  return {
    answers: { ...saved.answers },
    multiAnswers: { ...saved.multiAnswers },
    fields: { ...saved.fields },
    secretFields: new Set(),
    invalidNumericFields: new Set(),
    locked: saved.locked === true,
    round: 0,
  }
}

function toDurable(state: DurableState): BlockInteractionState {
  return { answers: state.answers, multiAnswers: state.multiAnswers, fields: state.fields, locked: state.locked }
}

/** One mounted GenUI block: owns the DOM subtree, durable state and engines. */
export class GenuiBlockView {
  private input: GenuiBlockInput
  private durable = emptyDurable()
  private spec: GenuiSpec | null = null
  private registry: SubmissionRegistry = { members: new Map() }
  private readonly ui: UiState = {
    tabs: {}, accordions: {}, fileTree: {}, quiz: {}, plot: {}, copy: {}, table: {}, triggered: {},
  }
  private readonly disposers = new Set<Disposer>()
  private stateKey: string | undefined
  private sliderTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private rebuilt = false

  constructor(
    private readonly host: HTMLElement,
    input: GenuiBlockInput,
  ) {
    this.input = input
    if (input.streaming !== true) {
      this.stateKey = input.stateKey ?? fenceStateKey(input.sessionId, 'fence', input.code ?? '')
      this.durable = input.initialState === undefined
        ? fromDurable(loadBlockState(this.stateKey))
        : fromDurable(input.initialState)
    }
    this.render()
  }

  /** Apply new render inputs (streaming chunks, settled source). */
  update(input: GenuiBlockInput): void {
    const wasStreaming = this.input.streaming === true
    this.input = input
    if (input.streaming !== true && (wasStreaming || this.stateKey === undefined)) {
      const nextKey = input.stateKey ?? fenceStateKey(input.sessionId, 'fence', input.code ?? '')
      if (this.stateKey !== undefined && this.stateKey !== nextKey) {
        this.durable = fromDurable(loadBlockState(nextKey))
      }
      this.stateKey = nextKey
      this.persist()
    }
    this.render()
  }

  /** Release every engine, timer and listener this block owns. */
  dispose(): void {
    this.release()
    for (const timer of this.sliderTimers.values()) clearTimeout(timer)
    this.sliderTimers.clear()
  }

  private release(): void {
    for (const disposer of this.disposers) disposer()
    this.disposers.clear()
  }

  private persist(): void {
    if (this.stateKey === undefined) return
    const state = toDurable(this.durable)
    saveBlockState(this.stateKey, state)
    this.input.onStateSnapshot?.(state)
  }

  private rerender(): void {
    this.persist()
    this.render()
  }

  private render(): void {
    const active = document.activeElement
    const focusPath = active instanceof HTMLElement && this.host.contains(active) ? active.getAttribute('data-gpath') : null
    const selection = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
      ? [active.selectionStart, active.selectionEnd] as const
      : null
    this.release()
    clear(this.host)
    if (this.input.spec !== undefined) {
      this.spec = this.input.spec
    } else {
      const resolution = resolveFence(this.input.code ?? '', { settled: this.input.streaming !== true })
      this.spec = resolution.spec
    }
    if (this.spec === null) {
      this.renderFallback()
      return
    }
    this.registry = compileSubmissionRegistry(this.spec)
    let spec = this.spec
    if ((spec.computed?.length ?? 0) > 0) {
      const fields = Object.fromEntries(Object.entries(this.durable.fields)
        .filter(([id, value]) => !this.durable.secretFields.has(id) && !this.durable.invalidNumericFields.has(id) && value.trim() !== ''))
      spec = resolveComputedSpec(spec, evaluateComputed(spec, fields))
    }
    const root = el('div', { class: css.block, style: { gap: `${spec.gap ?? 16}px` } })
    if (spec.title !== undefined) root.append(el('div', { class: css.banner }, ...inline(spec.title)))
    spec.items.forEach((item, index) => root.append(this.renderNode(item, `items[${index}]`, 0)))
    if (this.input.exportEnabled === true && this.input.streaming !== true) this.host.append(this.artifactChrome())
    this.host.append(root)
    if (focusPath !== null) {
      const next = this.host.querySelector<HTMLElement>(`[data-gpath="${focusPath.replaceAll('"', '\\"')}"]`)
      if (next !== null) {
        next.focus()
        if (selection !== null && (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement)
          && selection[0] !== null && selection[1] !== null) {
          try { next.setSelectionRange(selection[0], selection[1]) } catch { /* non-text input */ }
        }
      }
    }
    this.rebuilt = true
  }

  private renderFallback(): void {
    if (this.input.spec === null || this.input.spec === undefined) {
      if (this.input.spec === null) return
    }
    const root = el('div', { class: css.block })
    root.append(el('pre', { class: css.copyPreview }, this.input.code ?? ''))
    if (this.input.streaming !== true) {
      root.append(el('div', { class: css.echartHint, attrs: { role: 'status' } }, t('err.fenceKeptAsCode', { diagnostic: '' })))
    }
    this.host.append(root)
  }

  /** Artifact export chrome above one settled block (tool card and panel only). */
  private artifactChrome(): HTMLElement {
    const chrome = el('div', { class: artifactCss.chrome, attrs: { 'data-genui-export': '' } })
    const report = analyzeGenuiPortability(this.spec ?? { items: [] })
    if (report.externalMedia.length > 0) {
      chrome.append(el('span', { class: artifactCss.notice }, t('artifact.externalMediaNotice')))
    }
    const menu = el('div', { class: artifactCss.menu, attrs: { role: 'menu' } })
    menu.hidden = true
    const status = el('span', { class: artifactCss.statusError, attrs: { 'aria-live': 'polite' } })
    const exportAs = async (format: 'html' | 'json'): Promise<void> => {
      menu.hidden = true
      status.textContent = ''
      try {
        const artifact = createGenuiArtifact(this.spec ?? { items: [] }, toDurable(this.durable))
        if (format === 'html') await downloadGenuiArtifactHtml(artifact)
        else downloadGenuiArtifactJson(artifact)
      } catch (error) {
        if (error instanceof GenuiExportError && error.code === 'unsupported-custom-component') {
          status.textContent = t('artifact.unsupportedCustom', { types: report.customTypes.join(', ') })
        } else {
          status.textContent = t('artifact.exportFailed')
        }
      }
    }
    const htmlItem = el('button', {
      class: artifactCss.item, attrs: { type: 'button', role: 'menuitem' },
      on: { click: () => { void exportAs('html') } },
    }, t('artifact.exportHtml'))
    htmlItem.disabled = report.customTypes.length > 0
    menu.append(htmlItem)
    if (report.customTypes.length > 0) {
      menu.append(el('span', { class: artifactCss.menuNotice }, t('artifact.unsupportedCustom', { types: report.customTypes.join(', ') })))
    }
    menu.append(el('button', {
      class: artifactCss.item, attrs: { type: 'button', role: 'menuitem' },
      on: { click: () => { void exportAs('json') } },
    }, t('artifact.exportJson')))
    const trigger = el('button', {
      class: artifactCss.trigger, attrs: { type: 'button', 'aria-label': t('artifact.export'), title: t('artifact.export'), 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
      on: {
        click: () => {
          menu.hidden = !menu.hidden
          trigger.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true')
          if (!menu.hidden) {
            const close = (event: Event): void => {
              if (event instanceof PointerEvent && event.target instanceof Node && chrome.contains(event.target)) return
              menu.hidden = true
              trigger.setAttribute('aria-expanded', 'false')
              document.removeEventListener('pointerdown', close)
              document.removeEventListener('keydown', escape)
            }
            const escape = (event: KeyboardEvent): void => {
              if (event.key !== 'Escape') return
              menu.hidden = true
              trigger.setAttribute('aria-expanded', 'false')
              document.removeEventListener('pointerdown', close)
              document.removeEventListener('keydown', escape)
            }
            document.addEventListener('pointerdown', close)
            document.addEventListener('keydown', escape)
            this.disposers.add(() => {
              document.removeEventListener('pointerdown', close)
              document.removeEventListener('keydown', escape)
            })
          }
        },
      },
    }, '⤓')
    chrome.append(status, trigger, menu)
    return chrome
  }

  private action(action: string | undefined, payload: Record<string, unknown>, continuous = false): void {
    if (action === undefined || this.input.onAction === undefined) return
    const send = (): void => {
      this.input.onAction?.(action, payload)
    }
    if (!continuous) {
      send()
      return
    }
    const key = `${action}\u0000${typeof payload.id === 'string' ? payload.id : ''}`
    const existing = this.sliderTimers.get(key)
    if (existing !== undefined) clearTimeout(existing)
    this.sliderTimers.set(key, setTimeout(() => {
      this.sliderTimers.delete(key)
      send()
    }, 300))
  }

  private toggleTrigger(path: string): void {
    this.ui.triggered[path] = Date.now()
    window.setTimeout(() => {
      delete this.ui.triggered[path]
      if (this.rebuilt) this.render()
    }, 1400)
  }

  private renderNode(node: GenuiNode, path: string, depth: number): Node {
    if (depth > GENUI_LIMITS.maxDepth) return el('span')
    switch (node.type) {
      case 'text': return this.textNode(node, path)
      case 'row': return this.rowNode(node, path, depth)
      case 'col': return this.colNode(node, path, depth)
      case 'grid': return this.gridNode(node, path, depth)
      case 'card': return this.cardNode(node, path, depth)
      case 'button': return this.buttonNode(node, path)
      case 'input': return this.inputNode(node, path)
      case 'select': return this.selectNode(node, path)
      case 'checkbox': return this.checkboxNode(node, path)
      case 'link': return this.linkNode(node, path)
      case 'image': return this.imageNode(node)
      case 'audio': return this.mediaNode(node, 'audio')
      case 'video': return this.mediaNode(node, 'video')
      case 'badge': return this.badgeNode(node)
      case 'hero': return this.heroNode(node)
      case 'stat': return this.statNode(node)
      case 'progress': return this.progressNode(node)
      case 'divider':
        return node.label !== undefined && node.label !== ''
          ? el('div', { class: css.dividerLabeled }, el('span', { class: css.dividerLabelText }, ...inline(node.label)))
          : el('hr', { class: css.divider })
      case 'list': return this.listNode(node, path, depth)
      case 'table': return this.tableNode(node, path, depth)
      case 'chart': return renderChart(this.filteredChart(node, path))
      case 'tabs': return this.tabsNode(node, path, depth)
      case 'avatar': return el('div', { class: css.avatar, style: { background: node.color ?? avatarColor(node.name) } }, node.name.slice(0, 1).toUpperCase())
      case 'spacer': return el('div', { class: css.spacer })
      case 'icon': return renderIcon(node, () => this.render())
      case 'blocks': return this.blocksNode(node)
      case 'arrow': return this.arrowNode(node)
      case 'plot': return this.plotNode(node, path)
      case 'callout': return this.calloutNode(node)
      case 'steps': return this.stepsNode(node)
      case 'keyvalue': return this.keyValueNode(node)
      case 'diff': return this.diffNode(node)
      case 'json': return this.jsonNode(node)
      case 'code': return this.codeNode(node)
      case 'radio': return this.radioNode(node, path)
      case 'submit': return this.submitNode(node, path)
      case 'switch': return this.switchNode(node, path)
      case 'slider': return this.sliderNode(node, path)
      case 'textarea': return this.textareaNode(node, path)
      case 'accordion': return this.accordionNode(node, path, depth)
      case 'copy': return this.copyNode(node, path)
      case 'mermaid': return this.mermaidNode(node)
      case 'svg': return this.svgNode(node)
      case 'scene3d': return this.sceneNode(node)
      case 'timeline': return this.timelineNode(node)
      case 'file-tree': return this.fileTreeNode(node, path)
      case 'breadcrumb': return el('nav', { class: css.breadcrumb, attrs: { 'aria-label': 'breadcrumb' } },
        ...node.items.slice(0, GENUI_LIMITS.maxBreadcrumbItems).flatMap((item, index, items) => [
          el('span', { class: css.bcItem },
            el('span', { class: classes(css.bcText, index === items.length - 1 ? css.bcCurrent : undefined) }, ...inline(item)),
            index < items.length - 1 ? el('span', { class: css.bcSep }, '/') : null),
        ]))
      case 'quiz': return this.quizNode(node, path)
      case 'diagram': return renderDiagram(node)
      case 'echart': return this.echartNode(node)
      default: return el('span')
    }
  }

  private textNode(node: Extract<GenuiNode, { type: 'text' }>, path: string): Node {
    const align = node.align ?? (node.center === true ? 'center' : undefined)
    return el('div', {
      class: classes(css.text, css[node.size ?? 'body'], align === undefined ? undefined : css[align], node.mono === true ? css.textMono : undefined),
      attrs: { 'data-tone': node.tone },
      path,
    }, ...inline(node.content))
  }

  private rowNode(node: Extract<GenuiNode, { type: 'row' }>, path: string, depth: number): Node {
    const row = el('div', { class: classes(css.row, node.wrap === true ? css.wrap : undefined) })
    node.items.forEach((item, index) => row.append(this.renderNode(item, `${path}.items[${index}]`, depth + 1)))
    if (node.spacer === true) row.append(el('div', { class: css.spacer }))
    return row
  }

  private colNode(node: Extract<GenuiNode, { type: 'col' }>, path: string, depth: number): Node {
    const col = el('div', {
      class: css.col,
      style: {
        ...(node.gap === undefined ? {} : { gap: `${node.gap}px` }),
        ...(node.width === undefined ? {} : { flex: `0 1 ${node.width}%`, width: `${node.width}%` }),
      },
    })
    node.items.forEach((item, index) => col.append(this.renderNode(item, `${path}.items[${index}]`, depth + 1)))
    return col
  }

  private gridNode(node: Extract<GenuiNode, { type: 'grid' }>, path: string, depth: number): Node {
    const grid = el('div', { class: css.grid, style: { gridTemplateColumns: `repeat(${Math.max(1, node.cols)}, minmax(0, 1fr))` } })
    node.items.forEach((item, index) => {
      const child = this.renderNode(item, `${path}.items[${index}]`, depth + 1)
      const span = typeof item === 'object' && item !== null && typeof (item as { span?: unknown }).span === 'number'
        ? Math.max(1, Math.min(12, (item as { span: number }).span))
        : 1
      grid.append(span > 1 ? el('div', { class: css.gridSpan, style: { gridColumn: `span ${span}` } }, child) : child)
    })
    return grid
  }

  private cardNode(node: Extract<GenuiNode, { type: 'card' }>, path: string, depth: number): Node {
    const toneClass = node.tone === undefined ? undefined : css[`card${node.tone[0]!.toUpperCase()}${node.tone.slice(1)}`]
    const card = el('div', {
      class: classes(css.card, toneClass, node.flat === true ? css.cardFlat : undefined),
      style: node.accent === undefined ? undefined : {
        borderColor: `color-mix(in srgb, ${node.accent} 18%, var(--dsl-g-border))`,
        '--dsl-card-accent': node.accent,
      },
    })
    if (node.eyebrow !== undefined) card.append(el('div', { class: css.cardEyebrow }, ...inline(node.eyebrow)))
    if (node.title !== undefined) card.append(el('div', { class: css.cardTitle }, ...inline(node.title)))
    node.items.forEach((item, index) => card.append(this.renderNode(item, `${path}.items[${index}]`, depth + 1)))
    return card
  }

  private buttonNode(node: Extract<GenuiNode, { type: 'button' }>, path: string): Node {
    const interactive = node.action !== undefined && this.input.onAction !== undefined
    const host = el('span', { class: css.buttonHost })
    const button = el('button', {
      class: classes(css.button, node.tone === undefined ? undefined : css[node.tone], node.full === true ? css.full : undefined, node.small === true ? css.small : undefined),
      attrs: { type: 'button', disabled: !interactive },
      path,
      on: {
        click: () => {
          if (!interactive) return
          this.action(node.action, { type: 'button', label: node.label })
          this.toggleTrigger(path)
        },
      },
    })
    if (node.icon !== undefined) button.append(el('span', { attrs: { 'aria-hidden': 'true' } }, `${node.icon} `))
    button.append(...inline(node.label, false))
    if (this.ui.triggered[path] !== undefined) button.append(el('span', { class: css.btnSent, attrs: { 'aria-hidden': 'true' } }, t('block.triggered')))
    host.append(button)
    host.append(el('span', { class: css.visuallyHidden, attrs: { role: 'status' } }, this.ui.triggered[path] === undefined ? '' : t('block.triggeredPlain')))
    return host
  }

  private fieldLabel(label: string | undefined): Node {
    return label === undefined ? el('span') : el('span', {}, ...inline(label, false))
  }

  private inputNode(node: GenuiInput, path: string): Node {
    const id = node.id
    const secret = node.inputType === 'password'
    const numeric = node.inputType === 'number'
    const restored = !secret && id !== undefined && Object.hasOwn(this.durable.fields, id) ? this.durable.fields[id] : undefined
    let value = secret ? '' : restored ?? node.value ?? ''
    if (node.inputType === 'color' && !/^#[0-9a-f]{6}$/i.test(value)) value = '#000000'
    let lastSent = value
    const field = el('label', { class: css.field })
    field.append(this.fieldLabel(node.label))
    const renderAlert = (): void => {
      const existing = field.querySelector('[data-invalid-number]')
      const invalid = numeric && value.trim() !== '' && parseDecimalNumber(value) === undefined
      if (invalid && existing === null) field.append(el('span', { attrs: { role: 'alert', 'data-invalid-number': '' } }, t('block.invalidNumber')))
      if (!invalid && existing !== null) existing.remove()
    }
    const input = el('input', {
      class: css.input,
      path,
      attrs: {
        type: node.inputType ?? 'text', placeholder: node.placeholder, min: node.min, max: node.max, step: node.step,
        value,
      },
      style: node.inputType === 'color'
        ? { width: '64px', height: '40px', padding: '4px', boxSizing: 'border-box', alignSelf: 'flex-start', cursor: 'pointer' }
        : undefined,
      on: {
        input: event => {
          value = (event.currentTarget as HTMLInputElement).value
          if (id !== undefined) {
            this.durable.fields[id] = value
            this.durable.invalidNumericFields.delete(id)
            if (numeric && value.trim() !== '' && parseDecimalNumber(value) === undefined) this.durable.invalidNumericFields.add(id)
          }
          renderAlert()
          if (!numeric) this.persist()
        },
        change: () => {
          if (!numeric && id !== undefined) this.persist()
        },
        blur: () => {
          if (value === lastSent || numeric && parseDecimalNumber(value) === undefined) return
          lastSent = value
          this.action(node.action, { type: 'input', value, ...(id === undefined ? {} : { id }) })
        },
        keydown: event => {
          const keyboard = event as KeyboardEvent
          if (keyboard.key !== 'Enter' || keyboard.isComposing || keyboard.keyCode === 229) return
          event.preventDefault()
          if (numeric && parseDecimalNumber(value) === undefined) return
          lastSent = value
          this.action(node.action, { type: 'input', value, ...(id === undefined ? {} : { id }), submit: true })
        },
      },
    })
    ;(input as HTMLInputElement).value = value
    field.append(input)
    renderAlert()
    return field
  }

  private textareaNode(node: GenuiTextarea, path: string): Node {
    const id = node.id
    const restored = id !== undefined && Object.hasOwn(this.durable.fields, id) ? this.durable.fields[id] : undefined
    let value = restored ?? node.value ?? ''
    let lastSent = value
    const field = el('label', { class: css.field })
    field.append(this.fieldLabel(node.label))
    const area = el('textarea', {
      class: css.textarea,
      path,
      attrs: { placeholder: node.placeholder, rows: node.rows ?? 4 },
      on: {
        input: event => {
          value = (event.currentTarget as HTMLTextAreaElement).value
          if (id !== undefined) this.durable.fields[id] = value
        },
        blur: () => {
          if (value === lastSent) return
          lastSent = value
          this.persist()
          this.action(node.action, { type: 'textarea', value, ...(id === undefined ? {} : { id }) })
        },
        keydown: event => {
          const keyboard = event as KeyboardEvent
          if (!(keyboard.metaKey || keyboard.ctrlKey) || keyboard.key !== 'Enter' || keyboard.isComposing) return
          event.preventDefault()
          lastSent = value
          this.persist()
          this.action(node.action, { type: 'textarea', value, ...(id === undefined ? {} : { id }), submit: true })
        },
      },
    })
    ;(area as HTMLTextAreaElement).value = value
    field.append(area)
    return field
  }

  private selectNode(node: GenuiSelect, path: string): Node {
    const id = node.id
    const options = node.options.slice(0, GENUI_LIMITS.maxOptions)
    const restored = id !== undefined && Object.hasOwn(this.durable.fields, id) ? options.indexOf(this.durable.fields[id]!) : -1
    const selected = restored >= 0 ? options[restored]
      : node.selected !== undefined && options[node.selected] !== undefined ? options[node.selected]
      : undefined
    const field = el('label', { class: css.field })
    field.append(this.fieldLabel(node.label))
    const select = el('select', {
      class: css.select,
      path,
      on: {
        change: event => {
          const value = (event.currentTarget as HTMLSelectElement).value
          if (id !== undefined) {
            this.durable.fields[id] = value
            this.persist()
          }
          this.action(node.action, { type: 'select', value, ...(id === undefined ? {} : { id }) })
          if (id !== undefined) this.render()
        },
      },
    })
    if (selected === undefined) select.append(el('option', { attrs: { value: '', hidden: '', disabled: '' } }, t('block.selectPlaceholder')))
    options.forEach(option => select.append(el('option', { attrs: { value: option } }, option)))
    ;(select as HTMLSelectElement).value = selected ?? ''
    if (selected !== undefined && id !== undefined && !Object.hasOwn(this.durable.fields, id)) this.durable.fields[id] = selected
    field.append(select)
    return field
  }

  private checkboxNode(node: GenuiCheckbox, path: string): Node {
    const group = node.group
    let checked = group === undefined
      ? node.checked === true
      : Object.hasOwn(this.durable.multiAnswers, group)
        ? this.durable.multiAnswers[group]!.includes(node[GENUI_CHECKBOX_VALUE] ?? node.label)
        : node.checked === true
    if (group !== undefined && node.checked === true && !Object.hasOwn(this.durable.multiAnswers, group)) {
      this.durable.multiAnswers[group] = [node[GENUI_CHECKBOX_VALUE] ?? node.label]
    }
    const label = el('label', { class: css.checkbox })
    const input = el('input', {
      path,
      attrs: { type: 'checkbox' },
      on: {
        change: event => {
          checked = (event.currentTarget as HTMLInputElement).checked
          if (group !== undefined) {
            const value = node[GENUI_CHECKBOX_VALUE] ?? node.label
            const current = new Set(this.durable.multiAnswers[group] ?? [])
            if (checked) current.add(value)
            else current.delete(value)
            this.durable.multiAnswers[group] = [...current]
            this.persist()
          } else {
            this.action(node.action, { type: 'checkbox', checked })
          }
        },
      },
    })
    ;(input as HTMLInputElement).checked = checked
    label.append(input, el('span', {}, ...inline(node.label, false)))
    return label
  }

  private linkNode(node: Extract<GenuiNode, { type: 'link' }>, path: string): Node {
    const target = classifyLinkTarget(node.href)
    if (target.type === 'external') {
      return el('a', { class: css.link, path, attrs: { href: target.href, target: '_blank', rel: 'noopener noreferrer' } }, ...inline(node.label, false))
    }
    if (target.type === 'file' && this.input.openFile !== undefined) {
      const open = this.input.openFile
      return el('button', {
        class: css.inlineFileLink, path,
        attrs: { type: 'button', title: target.file.path, 'aria-label': `${node.label} (${target.file.path})` },
        on: {
          click: (event) => {
            event.stopPropagation()
            if (target.file.line === undefined) open(target.file.path)
            else open(target.file.path, target.file.line)
          },
        },
      }, ...inline(node.label, false))
    }
    return el('span', { class: target.type === 'file' ? css.inlineFileLink : css.linkText, path }, ...inline(node.label, false))
  }

  private imageNode(node: Extract<GenuiNode, { type: 'image' }>): Node {
    const figure = el('figure', { class: css.media })
    if (node.alt !== undefined) figure.append(el('figcaption', { class: css.mediaLabel }, ...inline(node.alt)))
    const image = el('img', {
      class: css.mediaPlayer,
      attrs: { src: node.src, alt: node.alt ?? t('block.image'), loading: 'lazy', decoding: 'async' },
      style: { maxHeight: 'min(70vh, 720px)', objectFit: 'contain' },
      on: { error: () => image.replaceWith(el('div', { class: css.mediaError, attrs: { role: 'alert' } }, t('block.imageError'))) },
    })
    figure.append(image)
    if (node.caption !== undefined) figure.append(el('figcaption', { class: css.mediaCaption }, ...inline(node.caption)))
    return figure
  }

  private mediaNode(node: GenuiAudio | GenuiVideo, kind: 'audio' | 'video'): Node {
    const figure = el('figure', { class: css.media })
    if (node.alt !== undefined) figure.append(el('figcaption', { class: css.mediaLabel }, ...inline(node.alt)))
    const video = 'aspectRatio' in node ? node : undefined
    const attrs: Record<string, string | boolean | undefined> = {
      src: node.src, controls: '', loop: node.loop === true, 'aria-label': node.alt ?? (kind === 'audio' ? t('block.audio') : t('block.video')),
      ...(video === undefined ? {} : { poster: video.poster, muted: video.muted === true }),
    }
    const player = el(kind, {
      class: classes(css.mediaPlayer, kind === 'video' ? css.videoPlayer : undefined),
      attrs,
      on: { error: () => player.replaceWith(el('div', { class: css.mediaError, attrs: { role: 'alert' } }, kind === 'audio' ? t('block.audioError') : t('block.videoError'))) },
    })
    figure.append(player)
    if (video !== undefined && video.aspectRatio !== undefined) player.style.aspectRatio = video.aspectRatio
    return figure
  }

  private badgeNode(node: Extract<GenuiNode, { type: 'badge' }>): Node {
    return el('span', { class: classes(css.badge, node.tone === undefined ? undefined : css[node.tone]) },
      node.icon === undefined ? null : el('span', { attrs: { 'aria-hidden': 'true' } }, `${node.icon} `),
      el('span', { class: css.badgeLabel }, ...inline(node.label, false)))
  }

  private heroNode(node: Extract<GenuiNode, { type: 'hero' }>): Node {
    const tone = node.tone ?? 'accent'
    const down = node.delta !== undefined && node.delta.startsWith('-')
    const host = el('div', { class: classes(css.hero, css[`hero${tone[0]!.toUpperCase()}${tone.slice(1)}`]) })
    if (node.label !== undefined) host.append(el('span', { class: css.heroLabel }, ...inline(node.label, false)))
    const top = el('div', { class: css.heroTop })
    if (node.value !== undefined) top.append(el('span', { class: css.heroValue }, ...animatedValue(node.value, css.heroUnit)))
    if (node.delta !== undefined) top.append(el('span', { class: classes(css.statDelta, down ? css.down : css.up) }, ...inline(node.delta)))
    if (node.spark !== undefined) top.append(el('span', { class: css.heroSpark }, sparkline(node.spark)))
    host.append(top, el('span', { class: css.heroTitle }, ...inline(node.title)))
    if (node.subtitle !== undefined) host.append(el('span', { class: css.heroSubtitle }, ...inline(node.subtitle)))
    return host
  }

  private statNode(node: Extract<GenuiNode, { type: 'stat' }>): Node {
    const down = node.delta !== undefined && node.delta.startsWith('-')
    const host = el('div', { class: classes(css.stat, node.size === 'hero' ? css.statHero : undefined) })
    host.append(el('span', { class: css.statLabel }, ...inline(node.label, false)))
    host.append(el('span', { class: css.statValue }, ...animatedValue(node.value)))
    if (node.delta !== undefined) host.append(el('span', { class: classes(css.statDelta, down ? css.down : css.up) }, ...inline(node.delta)))
    if (node.spark !== undefined) host.append(el('span', { class: css.statSpark }, sparkline(node.spark)))
    return host
  }

  private progressNode(node: Extract<GenuiNode, { type: 'progress' }>): Node {
    const value = Math.max(0, Math.min(100, Number(node.value) || 0))
    if (node.variant === 'ring') {
      const radius = 34
      const size = 92
      const circumference = 2 * Math.PI * radius
      const host = el('div', {
        class: css.ring,
        attrs: { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': value, 'aria-label': node.label ?? node.valueLabel },
      })
      const drawing = svg('svg', { attrs: { width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': 'true' } })
      drawing.append(svg('circle', { class: css.ringTrack, attrs: { cx: size / 2, cy: size / 2, r: radius, fill: 'none', 'stroke-width': 9 } }))
      drawing.append(svg('circle', {
        class: css.ringFill,
        attrs: {
          cx: size / 2, cy: size / 2, r: radius, fill: 'none', 'stroke-width': 9, 'stroke-linecap': 'round',
          'stroke-dasharray': `${(value / 100) * circumference} ${circumference}`,
          transform: `rotate(-90 ${size / 2} ${size / 2})`,
        },
      }))
      drawing.append(svg('text', { class: css.ringValue, attrs: { x: size / 2, y: size / 2 + 5, 'text-anchor': 'middle' } }, `${value}%`))
      host.append(drawing)
      if (node.label !== undefined || node.valueLabel !== undefined) {
        const meta = el('div', { class: css.ringMeta })
        if (node.label !== undefined) meta.append(el('span', { class: css.ringLabel }, ...inline(node.label, false)))
        if (node.valueLabel !== undefined) meta.append(el('span', { class: css.ringSub }, ...inline(node.valueLabel)))
        host.append(meta)
      }
      return host
    }
    const host = el('div', {
      class: css.progress,
      attrs: { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': value, 'aria-label': node.label ?? node.valueLabel },
    })
    if (node.label !== undefined || node.valueLabel !== undefined) {
      host.append(el('div', { class: css.progressRow },
        el('span', {}, ...inline(node.label ?? '')),
        node.valueLabel === undefined ? null : el('span', {}, ...inline(node.valueLabel))))
    }
    const track = el('div', { class: css.track })
    track.append(el('div', { class: css.fill, style: { width: `${value}%` } }))
    if (node.target !== undefined) {
      track.append(el('span', { class: css.targetMark, style: { left: `${node.target}%` }, attrs: { title: t('block.target', { value: node.target }) } }))
    }
    host.append(track)
    return host
  }

  private listNode(node: GenuiList, path: string, depth: number): Node {
    const filter = this.boundField(node.filter)?.toLowerCase()
    const all = node.items.slice(0, GENUI_LIMITS.maxListItems).map((item, index) => ({ item, index }))
    const items = filter === undefined ? all : all.filter(({ item }) => listItemText(item).toLowerCase().includes(filter))
    const host = el('div', { class: css.list })
    items.forEach(({ item, index }, position) => {
      const row = el('div', { class: css.li })
      if (typeof item === 'object' && item !== null && 'type' in item) {
        row.append(this.renderNode(item, `${path}.items[${index}]`, depth + 1))
      } else {
        row.append(el('div', { class: css.liTitle }, ...inline(typeof item === 'string' ? item : item.title)))
        if (typeof item !== 'string' && item.desc !== undefined) row.append(el('div', { class: css.liDesc }, ...inline(item.desc)))
      }
      host.append(row)
      void position
    })
    if (filter !== undefined) host.append(el('span', { class: css.filterHint }, t('block.filterMatch', { shown: items.length, total: all.length })))
    return host
  }

  private blocksNode(node: GenuiBlocks): Node {
    const rows = node.rows.slice(0, GENUI_LIMITS.maxBlocksRows)
    const columns = node.columns === undefined ? undefined : Math.max(1, Math.min(GENUI_LIMITS.maxBlocksCells, Math.trunc(node.columns)))
    const figure = el('figure', { class: css.blocksFigure, attrs: { 'data-genui-blocks': '' } })
    if (node.title !== undefined) figure.append(el('div', { class: css.blocksTitle }, ...inline(node.title)))
    const body = el('div', { class: css.blocksRows })
    for (const row of rows) {
      const count = columns ?? Math.max(1, Math.min(GENUI_LIMITS.maxBlocksCells, row.cells.length))
      const cells = row.cells.slice(0, count)
      const ink = readableOn(row.color)
      const variant = row.variant ?? 'fill'
      const rowHost = el('div', { class: css.blocksRow })
      if (row.label !== undefined) rowHost.append(el('span', { class: css.blocksRowLabel }, ...inline(row.label)))
      const grid = el('div', { class: css.blocksCells, style: { gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` } })
      cells.forEach(cell => {
        if (cell === null) {
          grid.append(el('span', { class: css.blocksGap, attrs: { 'aria-hidden': 'true' } }))
          return
        }
        const spec = typeof cell === 'string' ? { text: cell } : cell
        const paint = spec.color !== undefined
          ? { background: spec.color, color: readableOn(spec.color) }
          : spec.tone !== undefined || variant !== 'fill'
            ? undefined
            : row.color !== undefined ? { background: row.color, color: ink } : undefined
        const wrap = el('span', { class: css.blocksCellWrap })
        wrap.append(el('span', {
          class: classes(css.blocksCell, variant === 'outline' ? css.blocksCellOutline : undefined, variant === 'plain' ? css.blocksCellPlain : undefined),
          attrs: { 'data-tone': spec.tone },
          style: paint,
        }, ...inline(spec.text)))
        if ('sub' in spec && spec.sub !== undefined) wrap.append(el('span', { class: css.blocksSub }, ...inline(spec.sub)))
        grid.append(wrap)
      })
      for (let index = cells.length; index < count; index++) grid.append(el('span', { class: css.blocksGapPad, attrs: { 'aria-hidden': 'true' } }))
      rowHost.append(grid)
      body.append(rowHost)
    }
    figure.append(body)
    if (node.caption !== undefined && node.caption.trim() !== '') figure.append(el('figcaption', { class: css.blocksCaption }, ...inline(node.caption)))
    return figure
  }

  private arrowNode(node: Extract<GenuiNode, { type: 'arrow' }>): Node {
    const down = (node.dir ?? 'down') === 'down'
    const length = node.length ?? (down ? 26 : 32)
    const host = el('div', { class: css.arrow, attrs: { 'data-dir': down ? 'down' : 'right', 'data-genui-arrow': '' } })
    const drawing = svg('svg', { attrs: { width: down ? 14 : length, height: down ? length : 14, viewBox: down ? `0 0 14 ${length}` : `0 0 ${length} 14`, 'aria-hidden': 'true', focusable: 'false' } })
    drawing.append(svg('path', {
      attrs: {
        d: down ? `M7 1 V ${length - 7} M2.5 ${length - 8} L7 ${length - 2} L11.5 ${length - 8}` : `M1 7 H ${length - 7} M${length - 8} 2.5 L${length - 2} 7 L${length - 8} 11.5`,
        fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      },
    }))
    host.append(drawing)
    if (node.label !== undefined) host.append(el('span', { class: css.arrowLabel }, ...inline(node.label)))
    return host
  }

  private plotNode(node: GenuiPlot, path: string): Node {
    const params = this.ui.plot
    return renderPlot(node, params, (key, value) => {
      this.ui.plot[key] = value
      this.render()
    })
    void path
  }

  private calloutNode(node: GenuiCallout): Node {
    const tone = node.tone ?? 'info'
    const host = el('div', { class: classes(css.callout, CALLOUT_TONES[tone] ?? css.calloutInfo), attrs: { 'data-genui-callout': '' } })
    if (node.title !== undefined) host.append(el('div', { class: css.calloutTitle }, ...inline(node.title)))
    host.append(el('div', { class: css.calloutBody }, ...inline(node.content)))
    return host
  }

  private stepsNode(node: Extract<GenuiNode, { type: 'steps' }>): Node {
    const list = node.steps.slice(0, GENUI_LIMITS.maxSteps)
    const current = node.current ?? list.length
    const host = el('ol', { class: css.steps })
    list.forEach((step, index) => {
      const done = index < current
      const active = index === current
      const item = el('li', { class: classes(css.step, done ? css.stepDone : undefined, active ? css.stepActive : undefined) })
      item.append(el('span', { class: css.stepMarker }, done ? '✓' : String(index + 1)))
      const content = el('span', { class: css.stepContent }, el('span', { class: css.stepTitle }, ...inline(step.title)))
      if (step.desc !== undefined) content.append(el('span', { class: css.stepDesc }, ...inline(step.desc)))
      item.append(content)
      host.append(item)
    })
    return host
  }

  private keyValueNode(node: Extract<GenuiNode, { type: 'keyvalue' }>): Node {
    const host = el('dl', { class: css.keyvalue })
    for (const pair of node.pairs.slice(0, GENUI_LIMITS.maxKeyValuePairs)) {
      host.append(el('div', { class: css.kvRow }, el('dt', { class: css.kvKey }, ...inline(pair.key)), el('dd', { class: css.kvValue }, ...inline(pair.value))))
    }
    return host
  }

  private codeNode(node: GenuiCode): Node {
    const host = el('div', { class: css.codeBlock })
    if (node.lang !== undefined) host.append(el('div', { class: css.codeLang }, node.lang))
    host.append(el('pre', { class: css.codeBody }, node.code.slice(0, GENUI_LIMITS.maxCode)))
    return host
  }

  private diffNode(node: GenuiDiff): Node {
    const host = el('div', { class: css.diffBlock })
    for (const file of node.diffs.slice(0, 8)) {
      host.append(el('div', { class: css.diffPath }, file.path))
      host.append(el('pre', { class: css.diffBody }, `${file.oldText ?? ''}\n→\n${file.newText}`))
    }
    return host
  }

  private jsonNode(node: GenuiJson): Node {
    if (typeof node.value !== 'object' || node.value === null) {
      return el('div', { class: css.jsonScalar }, String(node.value))
    }
    return el('pre', { class: css.copyPreview }, JSON.stringify(node.value, null, 2))
  }

  private tabKey(path: string, count: number): number {
    const active = this.ui.tabs[path] ?? 0
    return count === 0 ? 0 : Math.min(active, count - 1)
  }

  private tabsNode(node: GenuiTabs, path: string, depth: number): Node {
    const list = node.tabs.slice(0, GENUI_LIMITS.maxTabs)
    const active = this.tabKey(path, list.length)
    const host = el('div', { class: css.tabs })
    const bar = el('div', { class: css.tabBar, attrs: { role: 'tablist', 'aria-orientation': 'horizontal' } })
    list.forEach((tab, index) => {
      bar.append(el('button', {
        class: classes(css.tab, index === active ? css.tabActive : undefined),
        attrs: { type: 'button', role: 'tab', 'aria-selected': index === active, tabindex: index === active ? 0 : -1 },
        on: {
          click: () => {
            this.ui.tabs[path] = index
            this.render()
          },
        },
      }, ...inline(tab.label, false)))
    })
    host.append(bar)
    const current = list[active]
    if (current !== undefined) {
      const panel = el('div', { class: css.col, attrs: { role: 'tabpanel' } })
      current.items.forEach((item, index) => panel.append(this.renderNode(item, `${path}.tabs[${active}].items[${index}]`, depth + 1)))
      host.append(panel)
    }
    return host
  }

  private accordionNode(node: GenuiAccordion, path: string, depth: number): Node {
    const items = node.items.slice(0, GENUI_LIMITS.maxAccordionItems)
    const open = this.ui.accordions[path] === undefined ? 0 : this.ui.accordions[path]!
    const host = el('div', { class: css.accordion })
    items.forEach((item, index) => {
      const expanded = open === index
      const section = el('div', { class: css.accItem })
      const head = el('button', {
        class: css.accHead,
        attrs: { type: 'button', 'aria-expanded': expanded },
        on: {
          click: () => {
            this.ui.accordions[path] = expanded ? null : index
            this.render()
          },
        },
      })
      head.append(el('span', { class: css.accTitle }, ...inline(item.title, false)))
      head.append(el('span', { class: css.accChevron, attrs: { 'data-open': expanded, 'aria-hidden': 'true' } }, '▸'))
      section.append(head)
      if (expanded) {
        const body = el('div', { class: css.accBody })
        item.items.forEach((child, childIndex) => body.append(this.renderNode(child, `${path}.items[${index}].items[${childIndex}]`, depth + 1)))
        section.append(body)
      }
      host.append(section)
    })
    return host
  }

  private copyNode(node: GenuiCopy, path: string): Node {
    const expanded = this.ui.copy[path] === true
    const chip = (): Node => el('button', {
      class: classes(css.copyChip, this.ui.copy[`${path}:done`] === true ? css.copyChipDone : undefined),
      attrs: { type: 'button' },
      on: {
        click: () => {
          void copyText(node.text).then(ok => {
            if (!ok) return
            this.ui.copy[`${path}:done`] = true
            this.render()
            window.setTimeout(() => {
              delete this.ui.copy[`${path}:done`]
              this.render()
            }, 1500)
          })
        },
      },
    }, ...(this.ui.copy[`${path}:done`] === true
      ? [t('label.copiedShort')]
      : inline(node.label ?? t('label.copy'), false)))
    if (node.expandable !== true) return chip()
    const lines = Math.max(0, Math.min(GENUI_LIMITS.maxCopyPreviewLines, Math.trunc(node.previewLines ?? 0)))
    const bounded = Array.from(node.text).slice(0, GENUI_LIMITS.maxCopyPreview).join('')
    const preview = expanded ? bounded : lines > 0 ? firstLines(bounded, lines) : ''
    const host = el('div', { class: css.copyExpandable })
    const controls = el('div', { class: css.copyControls })
    controls.append(chip())
    controls.append(el('button', {
      class: css.copyChip,
      attrs: { type: 'button', 'aria-expanded': expanded },
      on: {
        click: () => {
          this.ui.copy[path] = !expanded
          this.render()
        },
      },
    }, expanded ? t('label.copyHideText') : t('label.copyViewText')))
    host.append(controls)
    host.append(el('pre', { class: css.copyPreview, attrs: { hidden: !(expanded || lines > 0), tabindex: 0 } }, preview))
    return host
  }

  private mermaidNode(node: Extract<GenuiNode, { type: 'mermaid' }>): Node {
    const host = el('div', { class: css.mermaidFallback })
    this.disposers.add(mountMermaid(host, node.code.slice(0, GENUI_LIMITS.maxMermaid)))
    return host
  }

  private sceneNode(node: Extract<GenuiNode, { type: 'scene3d' }>): Node {
    const host = el('div', { class: css.scene3dWrap, attrs: { 'data-genui-scene3d': '' } })
    if (node.title !== undefined) host.append(el('div', { class: css.scene3dTitle }, ...inline(node.title)))
    const canvas = el('div', { class: css.scene3dCanvas })
    host.append(canvas)
    this.disposers.add(mountScene3d(canvas, node))
    return host
  }

  private svgNode(node: GenuiSvg): Node {
    const src = svgImageSource(node)
    const host = el('div', { attrs: { 'data-genui-svg': '' } })
    if (node.title !== undefined) host.append(figureTitle(node.title))
    if (src === null) {
      host.append(el('div', { attrs: { role: 'status' } }, t('block.svgError')))
      host.append(el('pre', { style: { overflow: 'auto', maxHeight: '400px' } }, el('code', {}, node.code)))
      return host
    }
    const image = el('img', {
      attrs: { src, alt: node.title ?? t('block.svgLabel') },
      style: { display: 'block', width: '100%', height: node.height ?? 'auto', maxHeight: '800px', objectFit: 'contain' },
    })
    image.addEventListener('error', () => {
      image.replaceWith(el('div', { attrs: { role: 'status' } }, t('block.svgError')))
    })
    host.append(image)
    return host
  }

  private echartNode(node: GenuiEChart): Node {
    const host = el('div', { class: css.echartWrap, attrs: { 'data-genui-echart': '' } })
    if (node.title !== undefined) host.append(el('div', { class: css.echartTitle }, ...inline(node.title)))
    const canvas = el('div', { class: css.echartCanvas, attrs: { role: 'img', 'aria-label': node.title ?? 'ECharts chart' }, style: { height: `${node.height ?? 300}px` } })
    host.append(canvas)
    this.disposers.add(mountEchart(canvas, node))
    return host
  }

  private timelineNode(node: Extract<GenuiNode, { type: 'timeline' }>): Node {
    const items = node.items.slice(0, GENUI_LIMITS.maxTimelineItems)
    const host = el('div', { class: css.timeline })
    items.forEach((item, index) => {
      const rail = el('div', { class: css.tlRail })
      rail.append(el('span', { class: css.tlDot }))
      if (index < items.length - 1) rail.append(el('span', { class: css.tlLine }))
      const body = el('div', { class: css.tlBody })
      const head = el('div', { class: css.tlHead }, el('span', { class: css.tlTitle }, ...inline(item.title, false)))
      if (item.time !== undefined) head.append(el('span', { class: css.tlTime }, ...inline(item.time)))
      body.append(head)
      if (item.desc !== undefined) body.append(el('div', { class: css.tlDesc }, ...inline(item.desc)))
      host.append(el('div', { class: css.tlItem }, rail, body))
    })
    return host
  }

  private fileTreeNode(node: GenuiFileTree, path: string): Node {
    const host = el('div', { class: css.fileTree })
    const renderEntry = (entry: GenuiFileTreeNode, depth: number, key: string): Node => {
      if (depth > GENUI_LIMITS.maxTreeDepth) return el('span')
      const isDir = entry.type === 'dir' || (entry.children !== undefined && entry.children.length > 0)
      const folded = isDir && this.ui.fileTree[key] === true
      const wrapper = el('div')
      const row = el('div', { class: css.ftRow, style: { paddingLeft: `${depth * 14 + 4}px` } })
      for (let level = 0; level < depth; level++) {
        row.append(el('span', { class: css.ftGuide, style: { left: `${4 + level * 14 + 6}px` }, attrs: { 'aria-hidden': 'true' } }))
      }
      const nameButton = el('button', {
        class: css.ftNameBtn,
        attrs: { type: 'button', 'aria-expanded': isDir ? !folded : undefined },
        on: isDir ? {
          click: () => {
            if (folded) delete this.ui.fileTree[key]
            else this.ui.fileTree[key] = true
            this.render()
          },
        } : undefined,
      })
      nameButton.append(el('span', { class: css.ftChevron, attrs: { 'data-open': isDir ? String(!folded) : undefined, 'aria-hidden': 'true' } }, isDir ? '▸' : ''))
      nameButton.append(el('span', { class: classes(css.ftGlyph, isDir ? css.ftGlyphDir : undefined), attrs: { 'aria-hidden': 'true' } }, isDir ? '▣' : '▤'))
      nameButton.append(el('span', { class: classes(css.ftName, isDir ? css.ftDir : undefined) }, entry.name))
      row.append(nameButton)
      wrapper.append(row)
      if (isDir && !folded) {
        const children = el('div', { class: css.ftChildren })
        ;(entry.children ?? []).forEach((child, index) => children.append(renderEntry(child, depth + 1, `${key}/${index}`)))
        wrapper.append(children)
      }
      return wrapper
    }
    node.items.slice(0, GENUI_LIMITS.maxListItems).forEach((entry, index) => host.append(renderEntry(entry, 0, `${path}/${index}`)))
    return host
  }

  private quizNode(node: GenuiQuiz, path: string): Node {
    const selected = this.ui.quiz[path] === undefined ? null : this.ui.quiz[path]!
    const options = node.options.slice(0, GENUI_LIMITS.maxQuizOptions)
    const answered = selected !== null
    const chosen = selected === null ? undefined : options[selected]
    const correct = chosen?.correct === true
    const host = el('div', { class: css.quiz, attrs: { 'data-genui-quiz': '' } })
    host.append(el('div', { class: css.quizQuestion }, ...inline(node.question)))
    const optionsHost = el('div', { class: css.quizOptions })
    options.forEach((option, index) => {
      const isChosen = selected === index
      const optionClass = answered
        ? isChosen
          ? option.correct === true ? css.quizOptCorrect : css.quizOptWrong
          : option.correct === true ? css.quizOptReveal : css.quizOpt
        : css.quizOpt
      optionsHost.append(el('button', {
        class: optionClass,
        attrs: { type: 'button', disabled: answered },
        on: {
          click: () => {
            this.ui.quiz[path] = index
            this.action(node.action, { type: 'quiz', question: node.question, answer: option.label, correct: option.correct === true })
            this.render()
          },
        },
      },
      el('span', { class: css.quizMarker, attrs: { 'aria-hidden': 'true' } }, answered ? (option.correct === true ? '✓' : isChosen ? '✗' : '') : isChosen ? '●' : '○'),
      ...inline(option.label, false)))
    })
    host.append(optionsHost)
    if (answered) {
      const result = el('div', { class: css.quizResult, attrs: { 'aria-live': 'polite' } })
      const message = el('div', { class: correct ? css.quizCorrectMsg : css.quizWrongMsg }, correct ? t('block.quizCorrect') : t('block.quizWrong'))
      if (chosen?.feedback !== undefined) message.append(el('div', { class: css.quizFeedback }, ...inline(chosen.feedback)))
      result.append(message)
      if (node.explanation !== undefined) result.append(el('div', { class: css.quizExplanation }, ...inline(node.explanation)))
      result.append(el('button', { class: css.quizRetry, attrs: { type: 'button' }, on: { click: () => { this.ui.quiz[path] = null; this.render() } } }, t('block.quizRetry')))
      host.append(result)
    }
    return host
  }

  private radioNode(node: GenuiRadio, path: string): Node {
    const group = node.group
    const options = node.options.slice(0, GENUI_LIMITS.maxOptions)
    const restored = group !== undefined && this.durable.answers[group] !== undefined ? options.indexOf(this.durable.answers[group]!) : -1
    const selected = restored >= 0 ? restored : node.selected ?? null
    const locked = group !== undefined && this.durable.locked
    const host = el('div', { class: css.fieldGroup, attrs: { role: 'radiogroup', 'aria-label': node.label } })
    if (node.label !== undefined) host.append(el('span', { class: css.fieldLabel }, ...inline(node.label, false)))
    if (group !== undefined && node.selected !== undefined && options[node.selected] !== undefined && this.durable.answers[group] === undefined) {
      this.durable.answers[group] = options[node.selected]!
    }
    options.forEach((option, index) => {
      const input = el('input', {
        path: `${path}:${index}`,
        attrs: { type: 'radio', name: `genui-radio-${path}`, disabled: locked },
        on: {
          change: () => {
            if (group !== undefined) {
              this.durable.answers[group] = option
              this.persist()
            } else {
              this.action(node.action, { type: 'radio', value: option })
            }
            this.render()
          },
        },
      })
      ;(input as HTMLInputElement).checked = selected === index
      host.append(el('label', { class: css.radio }, input, el('span', {}, ...inline(option, false))))
    })
    return host
  }

  private switchNode(node: GenuiSwitch, path: string): Node {
    let on = node.checked === true
    const label = el('label', { class: css.switchRow })
    label.append(el('span', { class: css.switchLabel }, ...inline(node.label, false)))
    const button = el('button', {
      class: classes(css.switch, on ? css.switchOn : undefined),
      attrs: { type: 'button', role: 'switch', 'aria-checked': on, 'aria-label': node.label },
      path,
      on: {
        click: () => {
          on = !on
          button.className = classes(css.switch, on ? css.switchOn : undefined)
          button.setAttribute('aria-checked', String(on))
          this.action(node.action, { type: 'switch', checked: on })
        },
      },
    })
    button.append(el('span', { class: css.switchKnob }))
    label.append(button)
    return label
  }

  private sliderNode(node: GenuiSlider, path: string): Node {
    const id = node.id
    const restored = id !== undefined && Object.hasOwn(this.durable.fields, id) ? Number(this.durable.fields[id]) : NaN
    let value = Number.isFinite(restored) ? restored : node.value ?? node.min ?? 0
    const label = el('label', { class: css.sliderRow })
    if (node.label !== undefined) label.append(el('span', { class: css.fieldLabel }, ...inline(node.label, false)))
    const input = el('input', {
      class: css.sliderInput,
      path,
      attrs: { type: 'range', min: node.min, max: node.max, step: node.step ?? 1, 'aria-label': node.label, value },
      on: {
        input: event => {
          value = Number((event.currentTarget as HTMLInputElement).value)
          output.textContent = String(value)
          if (id !== undefined) this.durable.fields[id] = String(value)
          this.persist()
          this.action(node.action, { type: 'slider', value, ...(id === undefined ? {} : { id }) }, true)
        },
      },
    })
    ;(input as HTMLInputElement).value = String(value)
    if (id !== undefined) this.durable.fields[id] = String(value)
    const output = el('span', { class: css.sliderValue }, String(value))
    label.append(input, output)
    return label
  }

  private submitNode(node: GenuiSubmit, path: string): Node {
    const state = {
      answers: this.durable.answers,
      multiAnswers: this.durable.multiAnswers,
      fields: Object.fromEntries(Object.entries(this.durable.fields).filter(([id]) => !this.durable.invalidNumericFields.has(id))),
      secretFields: this.durable.secretFields,
    }
    const resolved = resolveSubmitState({
      registry: this.registry,
      ...(node.groups === undefined ? {} : { groups: node.groups }),
      state,
    })
    const canSend = node.action !== undefined && this.input.onAction !== undefined
    const shouldGradeLocally = resolved.localGradeEligible && (!resolved.hasOutOfScopePayload || !canSend)
    const submitted = this.durable.locked
    const collected: Record<string, string | string[]> = { ...this.durable.answers, ...this.durable.multiAnswers }
    const filled = Object.fromEntries(Object.entries(state.fields)
      .filter(([id, value]) => value.trim() !== '' && !this.durable.secretFields.has(id)))
    const ready = resolved.answered > 0 && resolved.answered >= resolved.total && (shouldGradeLocally || canSend)
    if (submitted) {
      const graded = resolved.scope.filter((member): member is RadioSubmissionMember =>
        member.kind === 'radio' && member.answer !== undefined && this.durable.answers[member.key] !== undefined)
      const score = graded.filter(member => this.durable.answers[member.key] === correctLabelOf(member)).length
      const wrap = el('div', { class: css.gradeWrap, attrs: { 'data-genui-grade': '' } })
      const scoreHost = el('div', { class: css.gradeScore },
        el('span', { class: css.gradeScoreValue }, `${score} / ${graded.length}`),
        el('span', { class: css.gradeScoreLabel }, t('block.score') + (graded.length < resolved.scope.length ? t('block.scoreUngraded', { count: resolved.scope.length - graded.length }) : '')))
      wrap.append(scoreHost)
      const list = el('div', { class: css.gradeList })
      for (const member of resolved.scope) {
        if (member.kind !== 'radio') continue
        const entry = this.durable.answers[member.key]
        if (entry === undefined) continue
        const correct = correctLabelOf(member)
        if (correct === undefined) {
          list.append(el('div', { class: css.gradeItem }, el('span', { class: css.gradeQ }, ...inline(member.label)), el('span', { class: css.gradeAns }, t('block.yourAnswer'), ...inline(entry))))
          continue
        }
        const isCorrect = entry === correct
        const item = el('div', { class: classes(css.gradeItem, isCorrect ? css.gradeItemOk : css.gradeItemNo) })
        item.append(el('span', { class: css.gradeQ }, ...inline(member.label)))
        item.append(el('span', { class: css.gradeTag }, isCorrect ? '✓' : '✗'))
        const answer = el('span', { class: css.gradeAns }, t('block.yourAnswer'), ...inline(entry))
        if (!isCorrect) answer.append(el('span', { class: css.gradeRight }, t('block.correctAnswer'), ...inline(correct)))
        item.append(answer)
        if (member.explanation !== undefined) item.append(el('span', { class: css.gradeExp }, ...inline(member.explanation)))
        list.append(item)
      }
      wrap.append(list)
      wrap.append(el('button', {
        class: classes(css.button, css.ghost, css.submit),
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.durable.answers = {}
            this.durable.multiAnswers = {}
            this.durable.fields = {}
            this.durable.locked = false
            this.durable.round += 1
            this.ui.quiz = {}
            this.action(node.resetAction, { type: 'submit-reset', groups: node.groups ?? Object.keys(this.durable.answers) })
            this.rerender()
          },
        },
      }, t('block.quizRetry')))
      return wrap
    }
    const row = el('div', { class: css.submitRow })
    row.append(el('button', {
      class: classes(css.button, css.primary, css.submit),
      attrs: { type: 'button', disabled: !ready },
      path,
      on: {
        click: () => {
          if (!ready) return
          if (shouldGradeLocally) {
            this.durable.locked = true
            this.rerender()
            return
          }
          this.action(node.action, {
            type: 'submit', answers: collected,
            ...(Object.keys(filled).length === 0 ? {} : { fields: filled }),
            total: resolved.total, answered: resolved.answered,
          })
        },
      },
    }, ...inline(node.label, false)))
    if (resolved.total > 0) row.append(el('span', { class: css.submitHint, attrs: { 'aria-live': 'polite' } }, t('block.selectedCount', { answered: resolved.answered, total: resolved.total })))
    void path
    return row
  }

  private boundField(id: string | undefined): string | undefined {
    if (id === undefined) return undefined
    const value = this.durable.fields[id]
    return value === undefined || value === '' ? undefined : value
  }

  private filteredChart(node: GenuiChart, path: string): GenuiChart {
    void path
    const filter = this.boundField(node.filter)?.toLowerCase()
    if (filter === undefined) return node
    const keep = (data: GenuiChart['data']): GenuiChart['data'] => data.filter(datum => datum.label.toLowerCase().includes(filter))
    return { ...node, data: keep(node.data), ...(node.series === undefined ? {} : { series: node.series.map(entry => ({ ...entry, data: keep(entry.data) })) }) }
  }

  private tableNode(node: GenuiTable, path: string, depth: number): Node {
    const ui = this.ui.table[path] ?? (this.ui.table[path] = { column: null, direction: 1, page: 0, collapsed: {}, expanded: {} })
    const columns = node.columns.slice(0, GENUI_LIMITS.maxTableCols)
    const types = node.types ?? []
    const filterValue = this.boundField(node.filter)?.trim().toLowerCase()
    const rows = node.rows.slice(0, GENUI_LIMITS.maxTableRows).map((row, index) => ({ row, index }))
    const filtered = filterValue === undefined || filterValue === ''
      ? rows
      : rows.filter(({ row }) => {
        const cells = node.filterColumn === undefined ? row : [row[node.filterColumn]]
        return cells.some(cell => tableCellText(cell).toLowerCase().includes(filterValue))
      })
    const sortValue = this.boundField(node.sortField)
    const boundColumn = sortValue === undefined ? -1 : columns.indexOf(sortValue)
    const sort = ui.column !== null ? ui : boundColumn >= 0 ? { ...ui, column: boundColumn, direction: 1 as const } : null
    const sorted = sort === null ? filtered : [...filtered].sort((left, right) => compareCells(left.row, right.row, sort.column!, sort.direction))
    const pageSize = Math.min(Math.max(node.pageSize ?? GENUI_LIMITS.defaultTablePageSize, 1), GENUI_LIMITS.maxTableRows)
    const pages = Math.max(1, Math.ceil(sorted.length / pageSize))
    const page = Math.min(ui.page, pages - 1)
    const visible = sorted.slice(page * pageSize, page * pageSize + pageSize)
    const wrap = el('div', { class: css.tableWrap })
    if (node.export === true) {
      const tools = el('div', { class: css.tableTools })
      for (const kind of ['md', 'csv'] as const) {
        tools.append(el('button', {
          class: css.tableTool,
          attrs: { type: 'button' },
          on: {
            click: () => {
              const text = kind === 'md' ? tableToMarkdown(columns, node.rows) : tableToCsv(node.rows)
              void copyText(text)
            },
          },
        }, kind === 'md' ? t('block.copyMarkdown') : t('block.copyCsv')))
      }
      wrap.append(tools)
    }
    const table = el('table', { class: css.table })
    const head = el('thead')
    const headRow = el('tr')
    columns.forEach((column, index) => {
      const sortedHere = sort !== null && sort.column === index
      const numeric = columnIsNumeric(node.rows, index)
      headRow.append(el('th', {
        class: numeric ? css.thNum : undefined,
        attrs: { 'aria-sort': sortedHere ? sort.direction === 1 ? 'ascending' : 'descending' : 'none' },
      }, el('button', {
        class: css.thSort,
        attrs: { type: 'button' },
        on: {
          click: () => {
            ui.column = sortedHere && ui.direction === -1 ? null : index
            if (ui.column === index) ui.direction = sortedHere && ui.direction === 1 ? -1 : 1
            ui.page = 0
            this.render()
          },
        },
      }, ...inline(column, false), sortedHere ? el('span', { class: css.thSortMark, attrs: { 'aria-hidden': 'true' } }, sort.direction === 1 ? ' ▲' : ' ▼') : null)))
    })
    head.append(headRow)
    table.append(head)
    const body = el('tbody')
    visible.forEach(({ row, index }) => {
      const tr = el('tr')
      columns.forEach((_column, columnIndex) => {
        const type = types[columnIndex]
        const value = row[columnIndex]
        const numeric = columnIsNumeric(node.rows, columnIndex)
        const cell = el('td', { class: numeric ? css.tdNum : undefined })
        if (type === 'index') cell.append(el('span', { class: css.cellIndex }, String(index + 1)))
        else if (type === 'badge') cell.append(el('span', { class: css.cellBadge }, ...inline(tableCellText(value))))
        else if (type === 'bar') {
          const parsed = parseSortableNumber(value)
          const pct = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0
          const bar = el('span', { class: css.cellBar }, el('span', { class: css.cellBarFill, style: { width: `${pct}%` } }))
          bar.append(el('span', { class: css.cellBarText }, ...inline(tableCellText(value), false)))
          cell.append(bar)
        } else if (type === 'spark') {
          const values = tableCellText(value).split(/[\s,;]+/).map(Number).filter(Number.isFinite)
          cell.append(values.length < 2 ? el('span', {}, ...inline(tableCellText(value), false)) : sparkline(values))
        } else if (type === 'ring') {
          const parsed = parseSortableNumber(value)
          const pct = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0
          const ring = el('span', { class: css.cellRing })
          const drawing = svg('svg', { attrs: { width: 28, height: 28, viewBox: '0 0 28 28', 'aria-hidden': 'true' } })
          const radius = 11
          const circumference = 2 * Math.PI * radius
          drawing.append(svg('circle', { class: css.ringTrack, attrs: { cx: 14, cy: 14, r: radius, fill: 'none', 'stroke-width': 4 } }))
          drawing.append(svg('circle', { class: css.ringFill, attrs: { cx: 14, cy: 14, r: radius, fill: 'none', 'stroke-width': 4, 'stroke-linecap': 'round', 'stroke-dasharray': `${(pct / 100) * circumference} ${circumference}`, transform: 'rotate(-90 14 14)' } }))
          ring.append(drawing, el('span', { class: css.cellRingText }, ...inline(tableCellText(value), false)))
          cell.append(ring)
        } else {
          const text = tableCellText(value)
          const tone = type === 'delta' ? (text.trim().startsWith('-') ? 'down' : 'up') : deltaTone(text)
          cell.append(tone === null
            ? el('span', {}, ...inline(text))
            : el('span', { class: classes(css.tdDelta, tone === 'up' ? css.tdDeltaUp : css.tdDeltaDown) }, ...inline(text)))
        }
        tr.append(cell)
      })
      body.append(tr)
      const details = node.details?.[index]
      if (details !== undefined && details !== null && details.length > 0) {
        const expanded = ui.expanded[String(index)] === true
        const toggle = el('button', {
          class: css.detailToggle,
          attrs: { type: 'button', 'aria-expanded': expanded },
          on: {
            click: () => {
              if (expanded) delete ui.expanded[String(index)]
              else ui.expanded[String(index)] = true
              this.render()
            },
          },
        }, expanded ? '−' : '+')
        tr.firstElementChild?.prepend(toggle)
        if (expanded) {
          const detailRow = el('tr', { class: css.detailRow })
          const detailCell = el('td', { attrs: { colspan: columns.length } })
          const content = el('div', { class: css.detailContent })
          details.forEach((child, childIndex) => content.append(this.renderNode(child, `${path}.details[${index}][${childIndex}]`, depth + 1)))
          detailCell.append(content)
          detailRow.append(detailCell)
          body.append(detailRow)
        }
      }
    })
    table.append(body)
    if (node.total === true) {
      const totals = columns.map((_column, index) => {
        if (!columnIsNumeric(node.rows, index)) return null
        let sum = 0
        for (const row of node.rows) {
          const value = parseSortableNumber(row[index])
          if (Number.isFinite(value)) sum += value
        }
        return sum
      })
      if (totals.some(value => value !== null)) {
        const footer = el('tfoot')
        const footerRow = el('tr')
        totals.forEach((total, index) => footerRow.append(el('td', { class: columnIsNumeric(node.rows, index) ? css.tdNum : undefined }, index === 0 ? t('block.total') : total === null ? '' : formatTotal(total))))
        footer.append(footerRow)
        table.append(footer)
      }
    }
    wrap.append(table)
    if (pages > 1) {
      const pager = el('div', { class: css.tablePager })
      pager.append(el('button', { class: css.tablePageBtn, attrs: { type: 'button', disabled: page === 0 }, on: { click: () => { ui.page = Math.max(0, page - 1); this.render() } } }, t('block.table.prevPage')))
      pager.append(el('span', {}, t('block.table.pageInfo', { page: page + 1, pages, count: sorted.length })))
      pager.append(el('button', { class: css.tablePageBtn, attrs: { type: 'button', disabled: page >= pages - 1 }, on: { click: () => { ui.page = Math.min(pages - 1, page + 1); this.render() } } }, t('block.table.nextPage')))
      wrap.append(pager)
    }
    return wrap
  }
}


/** Contrast-aware ink for opaque literal fills (WCAG relative luminance). */
function readableOn(color: string | undefined): string {
  const fill = (color ?? '').trim()
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(fill)
  let channels: number[]
  if (hexMatch !== null) {
    let hex = hexMatch[1]!
    if (hex.length === 3) hex = hex.split('').map(char => char + char).join('')
    channels = [0, 2, 4].map(offset => parseInt(hex.slice(offset, offset + 2), 16))
  } else {
    const style = document.createElement('span').style
    style.color = fill
    const rgb = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(style.color)
    if (rgb === null || (rgb[4] !== undefined && Number(rgb[4]) !== 1)) return 'var(--dsw-alias-label-primary)'
    channels = rgb.slice(1, 4).map(Number)
  }
  const channel = (value: number): number => {
    const normalized = value / 255
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
  }
  const luminance = 0.2126 * channel(channels[0]!) + 0.7152 * channel(channels[1]!) + 0.0722 * channel(channels[2]!)
  return luminance > 0.179 ? '#0d0d0d' : '#ffffff'
}

function avatarColor(name: string): string {
  const palette = [
    'var(--dsw-static-deepseek-400)', 'var(--dsw-static-deepseek-450)', 'var(--dsw-static-blue-450)',
    'var(--dsw-static-green-400)', 'var(--dsw-static-amber-400)', 'var(--dsw-static-red-400)',
    'var(--dsw-static-deepseek-300)', 'var(--dsw-static-neutral-bluish-400)',
  ]
  let hash = 0
  for (let index = 0; index < name.length; index++) hash = (hash * 31 + name.charCodeAt(index)) >>> 0
  return palette[hash % palette.length]!
}

function listItemText(item: GenuiList['items'][number]): string {
  if (typeof item === 'string') return item
  if ('type' in item) return ''
  return `${item.title} ${item.desc ?? ''}`
}

function tableCellText(value: unknown): string {
  if (value !== null && typeof value === 'object' && Object.hasOwn(value, GENUI_COMPUTED_CELL)) {
    return (value as { formatted: string }).formatted
  }
  return String(value ?? '')
}

function parseSortableNumber(value: unknown): number {
  if (value !== null && typeof value === 'object' && Object.hasOwn(value, GENUI_COMPUTED_CELL)) {
    return (value as { value: number }).value
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value !== 'string') return NaN
  let source = value.trim()
  if (source === '') return NaN
  source = source.replace(/^[¥$€£]/, '')
  if (source.endsWith('%')) source = source.slice(0, -1)
  let multiplier = 1
  if (source.endsWith('万')) { multiplier = 1e4; source = source.slice(0, -1) }
  else if (source.endsWith('亿')) { multiplier = 1e8; source = source.slice(0, -1) }
  else if (/[kmb]$/i.test(source)) {
    const unit = source.slice(-1).toLowerCase()
    multiplier = unit === 'k' ? 1e3 : unit === 'm' ? 1e6 : 1e9
    source = source.slice(0, -1)
  }
  source = source.replace(/[,，\s]/g, '')
  const parsed = Number(source)
  return Number.isFinite(parsed) ? parsed * multiplier : NaN
}

function columnIsNumeric(rows: GenuiTable['rows'], column: number): boolean {
  let any = false
  for (const row of rows) {
    const value = row[column]
    if (value === undefined || value === null || value === '') continue
    if (!Number.isFinite(parseSortableNumber(value))) return false
    any = true
  }
  return any
}

function compareCells(left: GenuiTable['rows'][number], right: GenuiTable['rows'][number], column: number, direction: 1 | -1): number {
  const leftNumber = parseSortableNumber(left[column])
  const rightNumber = parseSortableNumber(right[column])
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) return (leftNumber - rightNumber) * direction
  if (Number.isFinite(leftNumber) !== Number.isFinite(rightNumber)) return Number.isFinite(leftNumber) ? -direction : direction
  const leftText = tableCellText(left[column])
  const rightText = tableCellText(right[column])
  return (leftText < rightText ? -1 : leftText > rightText ? 1 : 0) * direction
}

function deltaTone(value: unknown): 'up' | 'down' | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^[+][\s]*[\d.]/.test(trimmed) && !/^[-−][\s]*[\d.]/.test(trimmed)) return null
  return trimmed.startsWith('+') ? 'up' : 'down'
}

function formatTotal(value: number): string {
  return Number.isInteger(value) ? value.toLocaleString('en-US') : String(Math.round(value * 100) / 100)
}

function tableToMarkdown(columns: string[], rows: GenuiTable['rows']): string {
  const escape = (value: unknown): string => tableCellText(value).replace(/\|/g, '\\|').replace(/\n/g, ' ')
  return [
    `| ${columns.map(escape).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map(row => `| ${columns.map((_column, index) => escape(row[index])).join(' | ')} |`),
  ].join('\n')
}

function tableToCsv(rows: GenuiTable['rows']): string {
  const cell = (value: unknown): string => {
    const text = tableCellText(value)
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  return rows.map(row => row.map(cell).join(',')).join('\n')
}

function firstLines(value: string, lines: number): string {
  let remaining = lines
  for (const match of value.matchAll(/\r\n|\r|\n/g)) {
    if (--remaining === 0) return value.slice(0, match.index)
  }
  return value
}

function correctLabelOf(member: RadioSubmissionMember): string | undefined {
  if (member.answer === undefined) return undefined
  return typeof member.answer === 'number' ? member.options[member.answer] : member.answer
}

function animatedValue(value: string, unitClass?: string): Node[] {
  const match = /^([+\-−]?[\d.,]+(?:[eE][+\-]?\d+)?)\s*(.*)$/.exec(value.trim())
  if (match === null) return inline(value)
  const number = match[1] ?? value
  const unit = match[2] ?? ''
  return [
    el('span', {}, ...inline(number)),
    ...(unit === '' ? [] : [el('span', { class: unitClass ?? css.statUnit }, ...inline(unit))]),
  ]
}

function sparkline(values: number[]): SVGSVGElement {
  const width = 96
  const height = 24
  const pad = 2
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  const step = values.length <= 1 ? 0 : (width - pad * 2) / (values.length - 1)
  const coords = values.map((value, index) => [pad + index * step, height - pad - ((value - min) / span) * (height - pad * 2)] as const)
  const points = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const last = coords[coords.length - 1]!
  const area = `M ${pad},${height - pad} L ${points.split(' ').join(' L ')} L ${last[0].toFixed(1)},${height - pad} Z`
  const root = svg('svg', { class: css.statSpark, attrs: { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' } })
  root.append(svg('path', { attrs: { d: area, fill: 'var(--dsl-g-accent)', opacity: 0.14 } }))
  root.append(svg('polyline', { attrs: { points, fill: 'none', stroke: 'var(--dsl-g-accent)', 'stroke-width': 1.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke' } }))
  root.append(svg('path', { attrs: { d: `M ${last[0].toFixed(1)} ${last[1].toFixed(1)} L ${last[0].toFixed(1)} ${last[1].toFixed(1)}`, stroke: 'var(--dsl-g-accent)', 'stroke-width': 5, 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke', fill: 'none' } }))
  return root
}

/** Build a props bag for an attribute-only container. */
export function props(classNames?: string, attrs?: ElProps['attrs']): ElProps {
  return { ...(classNames === undefined ? {} : { class: classNames }), ...(attrs === undefined ? {} : { attrs }) }
}

export { append, isSubmissionMemberAnswered }
