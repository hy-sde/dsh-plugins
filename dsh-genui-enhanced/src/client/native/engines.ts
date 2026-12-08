/**
 * Engine-backed GenUI figures for the native renderer: declarative SVG charts,
 * function plots, ECharts, Mermaid/Pele diagrams, three.js scenes, icons, and
 * isolated SVG images.
 *
 * Each mount returns a disposer; the renderer owns every disposer and releases
 * them before replacing the tree.
 * @module @hy-sde-org/dsh-genui/client/native/engines
 */
import css from '../GenuiBlock.module.css'
import plotCss from '../PlotBlock.module.css'
import { GENUI_LIMITS } from '../genui-runtime/index.ts'
import { alignChartSeries } from '../chart-series.ts'
import { sampleExpr } from '../safe-math.ts'
import { loadGenuiAsset } from '../asset-loader.ts'
import { echartEngineFor } from '../echarts-engine.ts'
import { presetOption } from './echart-option.ts'
import { renderMermaid as renderMermaidSource } from '../mermaid-lazy.ts'
import { mountScene } from '../scene3d-lazy.ts'
import { ensureIcons, isKnownIcon, onIconsLoaded, resolveIcon } from '../icons/icon-lazy.ts'
import type { BundledIcon } from '../icons/icon-data.ts'
import type {
  GenuiChart, GenuiDiagram, GenuiEChart, GenuiIcon, GenuiPlot, GenuiScene3D, GenuiSvg,
} from '../spec.ts'
import { resolveLayout } from '../blocks/diagram/layout.ts'
import { labelGeometry, routeEdge, type Box } from '../blocks/diagram/geometry.ts'
import { edgeStroke, inkAt, nodeTreatment, resolvePalette } from '../blocks/diagram/theme.ts'
import { classes, el, inline, svg, text } from './dom.ts'

/** Releases an engine or subscription created by a mount. */
export type Disposer = () => void

const CHART_COLORS = [
  'var(--dsw-static-deepseek-400)',
  'var(--dsw-static-green-400)',
  'var(--dsw-static-amber-400)',
  'var(--dsw-static-red-400)',
  'var(--dsw-static-blue-450)',
  'var(--dsw-static-deepseek-450)',
  'var(--dsw-static-neutral-bluish-400)',
  'var(--dsw-static-deepseek-300)',
]

const chartColor = (index: number, count: number, explicit?: string, palette?: readonly string[]): string =>
  explicit ?? (palette !== undefined && palette.length > 0
    ? palette[index % palette.length] ?? CHART_COLORS[0]!
    : count > 1 ? CHART_COLORS[index % CHART_COLORS.length]! : 'var(--dsl-g-accent)')

function niceTicks(min: number, max: number, count = 4): number[] {
  const span = max - min
  if (!Number.isFinite(span) || span <= 0) return []
  const step = Math.pow(10, Math.floor(Math.log10(span / count)))
  const error = span / count / step
  const multiplier = error >= 7.5 ? 10 : error >= 3.5 ? 5 : error >= 1.5 ? 2 : 1
  const size = step * multiplier
  const ticks: number[] = []
  for (let value = Math.ceil(min / size) * size; value <= max + size * 1e-9; value += size) {
    ticks.push(Math.round(value * 1e9) / 1e9)
  }
  return ticks
}

function formatTick(value: number): string {
  if (Math.abs(value) >= 1e5 || (Math.abs(value) < 1e-3 && value !== 0)) return value.toExponential(1)
  return String(Math.round(value * 100) / 100)
}

/** Render the declarative `chart` node as inline SVG. */
export function renderChart(node: GenuiChart): HTMLElement {
  const series = node.series !== undefined && node.series.length > 0
    ? node.series
    : [{ label: '', data: node.data }]
  const aligned = alignChartSeries(series.map(entry => ({ data: entry.data.slice(0, GENUI_LIMITS.maxChartPoints) })))
  const numbers = aligned.values.flat().filter((value): value is number => value !== null)
  const kind = node.kind ?? 'bars'
  if (kind === 'donut') {
    return renderDonut(series, node.palette)
  }
  const width = 480
  const height = kind === 'bars' && node.horizontal === true ? Math.max(120, aligned.labels.length * 30 + 24) : 190
  const padLeft = kind === 'bars' && node.horizontal === true ? 92 : 42
  const padRight = 12
  const padTop = 12
  const padBottom = 26
  const plotWidth = width - padLeft - padRight
  const plotHeight = height - padTop - padBottom
  let lo = Math.min(0, ...numbers)
  let hi = Math.max(0, ...numbers)
  if (lo === hi) hi = lo + 1
  const toY = (value: number): number => padTop + (1 - (value - lo) / (hi - lo)) * plotHeight
  const root = el('div', { class: classes(css.chart, kind === 'line' || kind === 'area' ? css.lineChart : undefined) })
  const surface = svg('svg', {
    class: css.surface,
    attrs: { width: '100%', viewBox: `0 0 ${width} ${height}`, role: 'img' },
  })
  for (const tick of niceTicks(lo, hi)) {
    const y = toY(tick)
    surface.append(svg('line', { class: kind === 'line' || kind === 'area' ? css.lineGrid : css.gridline, attrs: { x1: padLeft, x2: width - padRight, y1: y, y2: y } }))
    surface.append(svg('text', { class: kind === 'line' || kind === 'area' ? css.lineTick : css.chartYTick, attrs: { x: padLeft - 6, y: y + 4, 'text-anchor': 'end' } }, formatTick(tick)))
  }
  if (kind === 'bars' && node.horizontal === true) {
    const rowHeight = plotHeight / Math.max(1, aligned.labels.length)
    aligned.labels.forEach((label, row) => {
      surface.append(svg('text', { class: css.lineLabel, attrs: { x: padLeft - 8, y: padTop + row * rowHeight + rowHeight / 2 + 4, 'text-anchor': 'end' } }, label))
      aligned.values.forEach((values, si) => {
        const value = values[row] ?? 0
        const barHeight = Math.max(2, rowHeight / Math.max(1, aligned.values.length) - 4)
        const y = padTop + row * rowHeight + si * (rowHeight / aligned.values.length) + 2
        const x0 = padLeft
        const x1 = padLeft + ((value - lo) / (hi - lo)) * plotWidth
        surface.append(svg('rect', {
          class: css.barFill,
          attrs: { x: Math.min(x0, x1), y, width: Math.max(2, Math.abs(x1 - x0)), height: barHeight, rx: 3, fill: chartColor(si, aligned.values.length, series[si]?.color, node.palette) },
        }))
      })
    })
  } else if (kind === 'bars') {
    const groupWidth = plotWidth / Math.max(1, aligned.labels.length)
    const barWidth = Math.max(3, (groupWidth * 0.7) / Math.max(1, aligned.values.length))
    aligned.labels.forEach((label, column) => {
      surface.append(svg('text', { class: css.lineLabel, attrs: { x: padLeft + column * groupWidth + groupWidth / 2, y: height - 8, 'text-anchor': 'middle' } }, label))
      const groupBase = 0
      let positive = 0
      let negative = 0
      aligned.values.forEach((values, si) => {
        const value = values[column]
        if (value === null || value === undefined) return
        if (node.stacked === true) {
          const start = value >= 0 ? positive : negative
          const end = start + value
          if (value >= 0) positive = end
          else negative = end
          const y0 = toY(start)
          const y1 = toY(end)
          surface.append(svg('rect', {
            class: css.stackSeg,
            attrs: {
              x: padLeft + column * groupWidth + groupWidth * 0.15,
              y: Math.min(y0, y1),
              width: groupWidth * 0.7,
              height: Math.max(1, Math.abs(y1 - y0)),
              fill: chartColor(si, aligned.values.length, series[si]?.color, node.palette),
            },
          }))
        } else {
          const zero = toY(groupBase)
          const y = toY(value)
          surface.append(svg('rect', {
            class: css.barFill,
            attrs: {
              x: padLeft + column * groupWidth + groupWidth * 0.15 + si * barWidth,
              y: Math.min(zero, y), width: Math.max(2, barWidth - 2), height: Math.max(1, Math.abs(zero - y)),
              rx: 3, fill: chartColor(si, aligned.values.length, series[si]?.color, node.palette),
            },
          }))
        }
      })
    })
  } else {
    const step = aligned.labels.length <= 1 ? 0 : plotWidth / (aligned.labels.length - 1)
    aligned.labels.forEach((label, index) => {
      if (aligned.labels.length > 12 && index % Math.ceil(aligned.labels.length / 12) !== 0) return
      surface.append(svg('text', { class: css.lineLabel, attrs: { x: padLeft + index * step, y: height - 8, 'text-anchor': 'middle' } }, label))
    })
    aligned.values.forEach((values, si) => {
      const points = values.map((value, index) => value === null ? undefined : [padLeft + index * step, toY(value)] as const)
      const valid = points.filter((point): point is readonly [number, number] => point !== undefined)
      if (valid.length === 0) return
      const polyline = valid.map(point => `${point[0].toFixed(1)},${point[1].toFixed(1)}`).join(' ')
      const color = chartColor(si, aligned.values.length, series[si]?.color, node.palette)
      if (kind === 'area') {
        const base = toY(0)
        surface.append(svg('polygon', {
          class: css.lineArea,
          attrs: { points: `${valid[0]![0]},${base} ${polyline} ${valid[valid.length - 1]![0]},${base}`, fill: color },
        }))
      }
      surface.append(svg('polyline', { class: css.linePath, attrs: { points: polyline, stroke: color } }))
    })
  }
  surface.append(svg('line', { class: css.lineGridAxis, attrs: { x1: padLeft, x2: width - padRight, y1: toY(0), y2: toY(0) } }))
  root.append(surface)
  if (series.length > 1) {
    const legend = el('div', { class: css.chartLegend })
    series.forEach((entry, index) => {
      legend.append(el('span', { class: css.legendItem },
        el('span', { class: css.legendSwatch, style: { background: chartColor(index, series.length, entry.color, node.palette) } }),
        entry.label))
    })
    root.append(legend)
  }
  return root
}

function renderDonut(series: Array<{ label: string; data: GenuiChart['data'] }>, palette?: string[]): HTMLElement {
  const data = series[0]?.data ?? []
  const total = data.reduce((sum, datum) => sum + (typeof datum.value === 'number' ? datum.value : 0), 0)
  const size = 148
  const stroke = 22
  const radius = (size - stroke) / 2
  const circumference = 2 * Math.PI * radius
  const root = el('div', { class: css.donut })
  const surface = svg('svg', { attrs: { width: size, height: size, viewBox: `0 0 ${size} ${size}`, role: 'img' } })
  surface.append(svg('circle', { class: css.donutTrack, attrs: { cx: size / 2, cy: size / 2, r: radius, fill: 'none', 'stroke-width': stroke } }))
  let offset = 0
  data.forEach((datum, index) => {
    const value = typeof datum.value === 'number' ? datum.value : 0
    if (value <= 0 || total <= 0) return
    const length = (value / total) * circumference
    surface.append(svg('circle', {
      class: css.donutSeg,
      attrs: {
        cx: size / 2, cy: size / 2, r: radius, fill: 'none', 'stroke-width': stroke,
        stroke: datum.color ?? chartColor(index, data.length, undefined, palette),
        'stroke-dasharray': `${length} ${circumference - length}`,
        'stroke-dashoffset': -offset, transform: `rotate(-90 ${size / 2} ${size / 2})`,
      },
    }))
    offset += length
  })
  surface.append(svg('text', { class: css.donutTotal, attrs: { x: size / 2, y: size / 2 + 6, 'text-anchor': 'middle' } }, formatTick(total)))
  surface.append(svg('text', { class: css.donutTotalLabel, attrs: { x: size / 2, y: size / 2 + 24, 'text-anchor': 'middle' } }, 'total'))
  root.append(surface)
  const legend = el('div', { class: css.chartLegend })
  data.forEach((datum, index) => {
    legend.append(el('span', { class: css.legendItem },
      el('span', { class: css.legendSwatch, style: { background: datum.color ?? chartColor(index, data.length, undefined, palette) } }),
      `${datum.label} · ${formatTick(typeof datum.value === 'number' ? datum.value : 0)}`))
  })
  root.append(legend)
  return root
}

const PLOT_COLORS = [
  'var(--dsw-static-deepseek-400)', 'var(--dsw-static-green-400)', 'var(--dsw-static-amber-400)',
  'var(--dsw-static-red-400)', 'var(--dsw-static-blue-450)', 'var(--dsw-static-deepseek-450)',
  'var(--dsw-static-neutral-bluish-400)', 'var(--dsw-static-deepseek-300)',
]

/** Render the `plot` node; `params` carries live slider values. */
export function renderPlot(
  node: GenuiPlot,
  params: Readonly<Record<string, number>>,
  onParam: (key: string, value: number) => void,
): HTMLElement {
  const width = 480
  const height = 220
  const pad = { left: 34, right: 10, top: 14, bottom: 24 }
  const plotWidth = width - pad.left - pad.right
  const plotHeight = height - pad.top - pad.bottom
  const series = node.series.slice(0, GENUI_LIMITS.maxPlotSeries)
  const xMin = node.xMin ?? -5
  const xMax = node.xMax ?? 5
  const sampled = series.map((entry, index) => {
    const values: Record<string, number> = {}
    for (const param of entry.params ?? []) values[param.name] = params[`${index}:${param.name}`] ?? param.value
    return sampleExpr(entry.expr, xMin, xMax, 240, values)
  })
  const finite = sampled.flat().filter(([, y]) => Number.isFinite(y))
  let lo = node.yMin ?? (finite.length === 0 ? -1 : Math.min(...finite.map(([, y]) => y)))
  let hi = node.yMax ?? (finite.length === 0 ? 1 : Math.max(...finite.map(([, y]) => y)))
  if (lo === hi) { lo -= 1; hi += 1 }
  if (node.yMin === undefined || node.yMax === undefined) {
    const margin = (hi - lo) * 0.08
    lo = node.yMin ?? lo - margin
    hi = node.yMax ?? hi + margin
  }
  const toX = (x: number): number => pad.left + ((x - xMin) / (xMax - xMin)) * plotWidth
  const toY = (y: number): number => pad.top + (1 - (y - lo) / (hi - lo)) * plotHeight
  const root = el('div', { class: plotCss.block })
  if (node.title !== undefined) root.append(el('div', { class: plotCss.title }, ...[]))
  const surface = svg('svg', { class: plotCss.surface, attrs: { width: '100%', viewBox: `0 0 ${width} ${height}`, role: 'img' } })
  for (const tick of niceTicks(lo, hi, 5)) {
    const y = toY(tick)
    surface.append(svg('line', { class: plotCss.gridLine, attrs: { x1: pad.left, x2: width - pad.right, y1: y, y2: y } }))
    surface.append(svg('text', { class: plotCss.tick, attrs: { x: pad.left - 6, y: y + 4, 'text-anchor': 'end' } }, formatTick(tick)))
  }
  for (const tick of niceTicks(xMin, xMax, 5)) {
    const x = toX(tick)
    surface.append(svg('line', { class: plotCss.gridLine, attrs: { x1: x, x2: x, y1: pad.top, y2: height - pad.bottom } }))
    surface.append(svg('text', { class: plotCss.tick, attrs: { x, y: height - pad.bottom + 14, 'text-anchor': 'middle' } }, formatTick(tick)))
  }
  surface.append(svg('line', { class: plotCss.axis, attrs: { x1: pad.left, x2: width - pad.right, y1: height - pad.bottom, y2: height - pad.bottom } }))
  surface.append(svg('line', { class: plotCss.axis, attrs: { x1: pad.left, x2: pad.left, y1: pad.top, y2: height - pad.bottom } }))
  sampled.forEach((points, index) => {
    const entry = series[index]!
    const color = entry.color ?? (series.length > 1 ? PLOT_COLORS[index % PLOT_COLORS.length]! : 'var(--dsl-g-accent)')
    const screen = points.filter(([, y]) => Number.isFinite(y)).map(([x, y]) => `${toX(x).toFixed(2)},${toY(y).toFixed(2)}`)
    if (screen.length === 0) return
    if ((entry.kind ?? 'line') === 'scatter') {
      for (const point of screen) {
        const [cx, cy] = point.split(',')
        surface.append(svg('circle', { class: plotCss.scatterDot, attrs: { cx, cy, r: 2.6, fill: color } }))
      }
    } else if (entry.kind === 'area') {
      const base = toY(lo)
      surface.append(svg('polygon', { class: plotCss.area, attrs: { points: `${screen[0]!.split(',')[0]},${base} ${screen.join(' ')} ${screen[screen.length - 1]!.split(',')[0]},${base}`, fill: color } }))
    } else {
      surface.append(svg('polyline', { class: plotCss.line, attrs: { points: screen.join(' '), stroke: color } }))
    }
  })
  root.append(surface)
  const sliders = series.flatMap((entry, index) => (entry.params ?? []).map(param => {
    const row = el('label', { class: plotCss.sliderRow })
    const key = `${index}:${param.name}`
    row.append(el('span', { class: plotCss.sliderName }, `${entry.label ?? entry.expr} · ${param.name}`))
    row.append(el('input', {
      class: plotCss.slider,
      attrs: { type: 'range', min: param.min ?? 0, max: param.max ?? 10, step: param.step ?? 0.1 },
      on: {
        input: event => {
          const input = event.currentTarget as HTMLInputElement
          onParam(key, Number(input.value))
        },
      },
    }))
    const value = params[key] ?? param.value
    const output = el('span', { class: plotCss.sliderValue }, String(Math.round(value * 100) / 100))
    ;(row.querySelector('input') as HTMLInputElement).value = String(value)
    row.append(output)
    return row
  }))
  if (sliders.length > 0) {
    const panel = el('div', { class: plotCss.sliders }, el('div', { class: plotCss.slidersHead }, el('span', { class: plotCss.slidersTitle }, '参数调节')))
    for (const row of sliders) panel.append(row)
    root.append(panel)
  }
  if (series.length > 1) {
    const legend = el('div', { class: plotCss.legend })
    series.forEach((entry, index) => {
      legend.append(el('span', { class: plotCss.legendItem },
        el('span', { class: plotCss.legendSwatch, style: { background: entry.color ?? PLOT_COLORS[index % PLOT_COLORS.length]! } }),
        entry.label ?? entry.expr))
    })
    root.append(legend)
  }
  return root
}

/** The ECharts instance surface the renderer owns. */
export interface NativeEChartInstance {
  setOption: (option: unknown, notMerge?: boolean) => void
  resize: () => void
  dispose: () => void
}

/** The engine surface registered by the ECharts asset bundles. */
export interface EChartAsset {
  createChart: (target: HTMLElement, option: unknown, opts?: { height?: number }) => NativeEChartInstance
}

/** Mount an ECharts figure; the returned disposer releases the instance. */
export function mountEchart(host: HTMLElement, node: GenuiEChart): Disposer {
  let disposed = false
  let instance: NativeEChartInstance | undefined
  let observer: ResizeObserver | undefined
  const engine = echartEngineFor(node) === 'echarts-full' ? 'echarts-full' : 'echarts-core'
  void loadGenuiAsset<EChartAsset>(engine).then(api => {
    if (disposed) return
    instance = api.createChart(host, node.option ?? presetOption(node, host), { height: node.height ?? 300 })
    observer = new ResizeObserver(() => { instance?.resize() })
    observer.observe(host)
  }).catch(() => {
    if (disposed) return
    host.textContent = 'ECharts 渲染失败'
  })
  return () => {
    disposed = true
    observer?.disconnect()
    instance?.dispose()
    instance = undefined
  }
}

/** Mount a Mermaid/Pele diagram; the source is shown until the SVG arrives. */
export function mountMermaid(host: HTMLElement, code: string): Disposer {
  let disposed = false
  host.textContent = code
  host.className = css.mermaidFallback!
  void renderMermaidSource(code).then(rendered => {
    if (disposed) return
    host.innerHTML = rendered
    host.className = css.mermaid!
    host.setAttribute('data-genui-mermaid', '')
  }).catch(() => {
    if (disposed) return
    host.textContent = code
    host.className = css.mermaidFallback!
  })
  return () => { disposed = true }
}

/** Mount a three.js scene; the returned disposer tears down WebGL resources. */
export function mountScene3d(host: HTMLElement, node: GenuiScene3D): Disposer {
  let disposed = false
  let release: (() => void) | undefined
  const scene = node.meshes.length > GENUI_LIMITS.maxMeshes
    ? { ...node, meshes: node.meshes.slice(0, GENUI_LIMITS.maxMeshes) }
    : node
  void mountScene(host, scene).then(dispose => {
    if (disposed) dispose()
    else release = dispose
  }).catch(() => {
    if (!disposed) host.textContent = '3D 渲染失败'
  })
  return () => {
    disposed = true
    release?.()
    release = undefined
  }
}

/** Build the `icon` node, loading the full catalogue on demand. */
export function renderIcon(node: GenuiIcon, onLoaded: () => void): HTMLElement {
  const sizes = [16, 20, 24, 32] as const
  const size = node.size === undefined
    ? 20
    : sizes.reduce((best, current) => (Math.abs(current - node.size!) < Math.abs(best - node.size!) ? current : best), 20)
  const tone = node.tone ?? 'default'
  const tile = node.tile === true
  const host = el('span', {
    class: css.iconNode,
    attrs: {
      'data-tone': tone,
      'data-tile': tile ? 'true' : 'false',
      ...(node.label !== undefined && node.label.trim() !== ''
        ? { role: 'img', 'aria-label': node.label }
        : { 'aria-hidden': 'true' }),
    },
    style: tile ? { width: `${size + 14}px`, height: `${size + 14}px` } : undefined,
  })
  const shape = resolveIcon(node.name)
  if (shape === undefined) {
    host.append(el('span', { class: css.iconDot, style: { width: `${size * 0.4}px`, height: `${size * 0.4}px` } }))
    if (isKnownIcon(node.name)) {
      let live = true
      const unsubscribe = onIconsLoaded(() => { if (live) onLoaded() })
      void ensureIcons().then(() => { if (!live) unsubscribe() })
    }
    return host
  }
  host.append(svgForIcon(shape, size))
  return host
}

function svgForIcon(icon: BundledIcon, size: number): SVGSVGElement {
  const root = svg('svg', { attrs: { ...icon.attrs, viewBox: icon.viewBox, width: size, height: size, focusable: 'false' } })
  for (const shape of icon.shapes) {
    const node = svg(shape.tag)
    for (const [name, value] of Object.entries(shape.attrs)) node.setAttribute(name, String(value))
    root.append(node)
  }
  return root
}

/** Build the isolated image source for an SVG node, or null when invalid. */
export function svgImageSource(node: GenuiSvg): string | null {
  const namespace = 'http://www.w3.org/2000/svg'
  const parse = (code: string): Element | null => {
    const doc = new DOMParser().parseFromString(code, 'image/svg+xml')
    const root = doc.documentElement
    if (doc.doctype !== null || doc.querySelector('parsererror') !== null || root.localName !== 'svg') return null
    return root
  }
  try {
    const root = parse(node.code)
    if (root === null) return null
    if (root.namespaceURI !== namespace) {
      if (root.namespaceURI !== null) return null
      const patched = node.code.replace(/<svg(?=[\s/>])/, `<svg xmlns="${namespace}"`)
      if (parse(patched)?.namespaceURI !== namespace) return null
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(patched)}`
    }
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(node.code)}`
  } catch {
    return null
  }
}

/** Positioned caption used by engine figures. */
export function figureTitle(value: string): HTMLElement {
  return el('div', { class: css.echartTitle }, text(value))
}


const DIAGRAM_FONT_SANS = "'Geist', -apple-system, 'Segoe UI', sans-serif"
const DIAGRAM_FONT_MONO = "'Geist Mono', ui-monospace, 'SF Mono', monospace"
let diagramSeq = 0

/**
 * Render the editorial `diagram` node as inline SVG.
 * @param node - the diagram spec.
 * @returns the figure element.
 */
export function renderDiagram(node: GenuiDiagram): HTMLElement {
  const uid = `genui-diagram-${++diagramSeq}`
  const palette = resolvePalette(node.variant, node.theme)
  const parents = new Map<string, string>()
  for (const edge of node.edges ?? []) if (!parents.has(edge.to)) parents.set(edge.to, edge.from)
  const layout = resolveLayout(node, id => parents.get(id))
  const byId = new Map(layout.nodes.map(entry => [entry.node.id, entry.box]))
  const nodes = layout.nodes.slice(0, GENUI_LIMITS.maxDiagramNodes)
  const edges = layout.edges.slice(0, GENUI_LIMITS.maxDiagramEdges)
  const zones = (node.zones ?? []).slice(0, GENUI_LIMITS.maxDiagramZones)
  const legendTypes = ['focal', 'backend', 'store', 'external', 'optional', 'security']
    .filter(type => nodes.some(entry => (entry.node.type ?? 'backend') === type))
  const legendColumns = Math.max(1, Math.floor((layout.width - 40) / 150))
  const legendRows = Math.max(1, Math.ceil(legendTypes.length / legendColumns))
  const legendHeight = 24 + legendRows * 22
  const canvasHeight = layout.height + legendHeight + 12
  const figure = el('figure', { class: 'genui-diagram', attrs: { 'data-genui-diagram': '' } })
  if (node.title !== undefined) {
    figure.append(el('figcaption', { style: { fontFamily: "Instrument Serif, 'Times New Roman', serif", fontSize: '20px', marginBottom: '8px', color: palette.ink } }, ...inline(node.title)))
  }
  const surface = svg('svg', {
    attrs: {
      role: 'img', viewBox: `0 0 ${layout.width} ${canvasHeight}`,
      style: `max-width:100%;height:auto;background:${palette.paper}`,
    },
  })
  const titleId = `${uid}-title`
  const descId = `${uid}-desc`
  surface.append(svg('title', { attrs: { id: titleId } }, node.title ?? node.kind))
  surface.append(svg('desc', { attrs: { id: descId } }, `${node.kind} diagram with ${nodes.length} nodes and ${edges.length} connectors`))
  const defs = svg('defs')
  for (const [suffix, color] of [['arrow', palette.muted], ['arrow-accent', palette.accent], ['arrow-link', palette.link]] as const) {
    const marker = svg('marker', { attrs: { id: `${uid}-${suffix}`, markerWidth: 8, markerHeight: 6, refX: 7, refY: 3, orient: 'auto' } })
    marker.append(svg('polygon', { attrs: { points: '0 0, 8 3, 0 6', fill: color } }))
    defs.append(marker)
  }
  const pattern = svg('pattern', { attrs: { id: `${uid}-dots`, width: 22, height: 22, patternUnits: 'userSpaceOnUse' } })
  pattern.append(svg('circle', { attrs: { cx: 1, cy: 1, r: 0.9, fill: inkAt(palette.ink, 0.1) } }))
  defs.append(pattern)
  surface.append(defs)
  surface.append(svg('rect', { attrs: { width: '100%', height: '100%', fill: palette.paper } }))
  surface.append(svg('rect', { attrs: { width: '100%', height: '100%', fill: `url(#${uid}-dots)`, opacity: 0.55 } }))
  for (const zone of zones) {
    const x = zone.x ?? 0
    const y = zone.y ?? 0
    const width = zone.w ?? 100
    const height = zone.h ?? 100
    const labelWidth = zone.label.length * 7 + 12
    surface.append(svg('rect', { attrs: { x, y, width, height, rx: 8, fill: inkAt(palette.ink, 0.02), stroke: inkAt(palette.ink, 0.1), 'stroke-width': 0.8 } }))
    surface.append(svg('rect', { attrs: { x: x + width / 2 - labelWidth / 2, y: y + 4, width: labelWidth, height: 12, rx: 2, fill: palette.paper } }))
    surface.append(svg('text', { attrs: { x: x + width / 2, y: y + 13, fill: inkAt(palette.ink, 0.4), 'font-size': 7, 'font-family': DIAGRAM_FONT_MONO, 'text-anchor': 'middle', 'letter-spacing': 1.2 } }, zone.label))
  }
  for (const entry of edges) {
    const from = byId.get(entry.fromId)
    const to = byId.get(entry.toId)
    if (from === undefined || to === undefined) continue
    const routed = routeEdge(from, to)
    const color = edgeStroke(entry.edge.kind, palette)
    surface.append(svg('path', {
      attrs: {
        d: routed.d, fill: 'none', stroke: color,
        'stroke-width': entry.edge.kind === 'accent' ? 1.4 : 1.2,
        'stroke-dasharray': entry.edge.kind === 'dashed' ? '5,4' : undefined,
        'marker-end': `url(#${uid}-${entry.edge.kind === 'accent' ? 'arrow-accent' : entry.edge.kind === 'link' ? 'arrow-link' : 'arrow'})`,
      },
    }))
    if (entry.edge.label !== undefined) {
      const label = labelGeometry(routed.a, routed.b)
      surface.append(svg('rect', { attrs: { x: label.cx - (entry.edge.label.length * 5 + 8) / 2, y: label.maskY, width: entry.edge.label.length * 5 + 8, height: 12, rx: 2, fill: palette.paper } }))
      surface.append(svg('text', { attrs: { x: label.cx, y: label.maskY + 9, fill: palette.soft, 'font-size': 8, 'font-family': DIAGRAM_FONT_MONO, 'text-anchor': 'middle', 'letter-spacing': 0.5 } }, entry.edge.label))
    }
  }
  let focalSeen = 0
  for (const entry of nodes) {
    const effectiveType = entry.node.type === 'focal' && focalSeen >= GENUI_LIMITS.maxDiagramFocal ? undefined : entry.node.type
    if (entry.node.type === 'focal') focalSeen += 1
    surface.append(diagramNodeBox(entry.box, entry.node, effectiveType, palette))
  }
  const legend = svg('g', { attrs: { transform: `translate(0, ${layout.height + 8})` } })
  legend.append(svg('line', { attrs: { x1: 40, y1: 0, x2: Math.max(120, layout.width - 40), y2: 0, stroke: inkAt(palette.ink, 0.1), 'stroke-width': 0.8 } }))
  legend.append(svg('text', { attrs: { x: 40, y: 16, fill: palette.soft, 'font-size': 8, 'font-family': DIAGRAM_FONT_MONO, 'letter-spacing': 1.6 } }, 'LEGEND'))
  legendTypes.forEach((type, index) => {
    const treatment = nodeTreatment(type, palette)
    const x = 40 + (index % legendColumns) * 150
    const y = 32 + Math.floor(index / legendColumns) * 22
    legend.append(svg('rect', { attrs: { x, y, width: 14, height: 10, rx: 2, fill: treatment.fill, stroke: treatment.stroke, 'stroke-width': 1, 'stroke-dasharray': treatment.dashed === true ? '3,2' : undefined } }))
    legend.append(svg('text', { attrs: { x: x + 20, y: y + 9, fill: palette.soft, 'font-size': 8.5, 'font-family': DIAGRAM_FONT_SANS } }, type[0]!.toUpperCase() + type.slice(1)))
  })
  surface.append(legend)
  figure.append(surface)
  return figure
}

function diagramNodeBox(
  box: Box,
  node: GenuiDiagram['nodes'][number],
  type: string | undefined,
  palette: ReturnType<typeof resolvePalette>,
): SVGGElement {
  const treatment = nodeTreatment(type, palette)
  const group = svg('g')
  group.append(svg('rect', { attrs: { x: box.x, y: box.y, width: box.w, height: box.h, rx: 6, fill: palette.paper } }))
  group.append(svg('rect', {
    attrs: {
      x: box.x, y: box.y, width: box.w, height: box.h, rx: 6,
      fill: treatment.fill, stroke: treatment.stroke, 'stroke-width': 1,
      'stroke-dasharray': treatment.dashed === true ? '5,4' : undefined,
    },
  }))
  const centerX = box.x + box.w / 2
  if (node.tag !== undefined) {
    const tagWidth = Math.min(44, Math.max(24, node.tag.length * 7 + 8))
    group.append(svg('rect', { attrs: { x: box.x + 8, y: box.y + 6, width: tagWidth, height: 12, rx: 2, fill: 'transparent', stroke: inkAt(treatment.stroke, 0.4), 'stroke-width': 0.8 } }))
    group.append(svg('text', { attrs: { x: box.x + 8 + tagWidth / 2, y: box.y + 15, fill: inkAt(treatment.stroke, 0.8), 'font-size': 7, 'font-family': DIAGRAM_FONT_MONO, 'text-anchor': 'middle', 'letter-spacing': 0.8 } }, node.tag))
  }
  const nameY = box.y + (box.h - 64) / 2 + 28
  group.append(svg('text', { attrs: { x: centerX, y: nameY, fill: palette.ink, 'font-size': 12, 'font-weight': 600, 'font-family': DIAGRAM_FONT_SANS, 'text-anchor': 'middle' } }, node.label))
  if (node.sub !== undefined) {
    group.append(svg('text', { attrs: { x: centerX, y: box.y + (box.h - 64) / 2 + 44, fill: palette.soft, 'font-size': 9, 'font-family': DIAGRAM_FONT_MONO, 'text-anchor': 'middle' } }, node.sub))
  }
  return group
}
