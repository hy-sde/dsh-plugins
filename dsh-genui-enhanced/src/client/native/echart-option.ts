/**
 * React-free ECharts option builder for the native renderer.
 *
 * Presets read the same `data`/`series` shape as the declarative `chart` node;
 * a spec may also pass a full ECharts `option` through unchanged. Colours are
 * resolved from host tokens because ECharts draws to canvas.
 * @module @hy-sde-org/dsh-genui/client/native/echart-option
 */
import type { GenuiEChart } from '../spec.ts'

/** Fixed fallback hues so multi-series charts stay distinguishable off-theme. */
const SERIES_FALLBACK = [
  '#679efe', '#4ed17e', '#f5b83d', '#f2707a', '#8b7ff0', '#3fc7d4', '#b7c8fe', '#9aa3b2',
] as const

export const CHART_COLORS = [
  'var(--dsw-static-deepseek-400)',
  'var(--dsw-static-green-400)',
  'var(--dsw-static-amber-400)',
  'var(--dsw-static-red-400)',
  'var(--dsw-static-blue-450)',
  'var(--dsw-static-deepseek-450)',
  'var(--dsw-static-neutral-bluish-400)',
  'var(--dsw-static-deepseek-300)',
]

function readToken(name: string, fallback: string, host?: HTMLElement | null): string {
  for (const target of [host ?? null, document.body, document.documentElement]) {
    if (target === null) continue
    const value = getComputedStyle(target).getPropertyValue(name).trim()
    if (value !== '') return value
  }
  return fallback
}

function readFontSize(name: string, fallback: number, host?: HTMLElement | null): number {
  const parsed = Number.parseFloat(readToken(name, '', host))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function themeColors(host?: HTMLElement | null): {
  accent: string
  labelPrimary: string
  labelSecondary: string
  labelTertiary: string
  border: string
  bgLayer1: string
  fontData: number
  fontMeta: number
  fontDisplay: number
} {
  return {
    accent: readToken('--dsw-alias-state-business-primary', '#4f8ef7', host),
    labelPrimary: readToken('--dsw-alias-label-primary', '#e6e6e6', host),
    labelSecondary: readToken('--dsw-alias-label-secondary', '#a0a0a0', host),
    labelTertiary: readToken('--dsw-alias-label-tertiary', '#6b6b6b', host),
    border: readToken('--dsw-alias-border-l1', 'rgba(255,255,255,0.12)', host),
    bgLayer1: readToken('--dsw-alias-bg-layer-1', '#1a1a1e', host),
    fontData: readFontSize('--dsl-g-font-data', 12, host),
    fontMeta: readFontSize('--dsl-g-font-meta', 12.5, host),
    fontDisplay: readFontSize('--dsl-g-font-display', 28, host),
  }
}

function optItemStyleColor(color: string | undefined): Record<string, unknown> {
  return color !== undefined ? { itemStyle: { color } } : {}
}

/**
 * Build a full ECharts option from a preset and the simple data/series shape.
 * @param node - the `echart` spec node.
 * @param host - the chart container, used to resolve host theme tokens.
 * @returns an ECharts option object.
 */
export function presetOption(node: GenuiEChart, host?: HTMLElement | null): Record<string, unknown> {
  const t = themeColors(host)
  const colors = node.palette !== undefined && node.palette.length > 0
    ? [...node.palette]
    : CHART_COLORS.map((token, i) =>
      readToken(token.replace('var(', '').replace(')', ''), SERIES_FALLBACK[i % SERIES_FALLBACK.length]!, host))
  const data = node.data ?? []
  const series = node.series
  const tt = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    renderMode: 'richText',
    backgroundColor: t.bgLayer1,
    borderColor: t.border,
    textStyle: { color: t.labelPrimary },
    ...extra,
  })
  const base = {
    color: colors,
    textStyle: { color: t.labelSecondary, fontFamily: 'inherit' },
    backgroundColor: 'transparent',
    grid: { left: 48, right: 16, top: 24, bottom: 32 },
    tooltip: tt({ trigger: 'item' }),
  }
  const axis = {
    xAxis: { type: 'category', data: data.map(d => d.label), axisLine: { lineStyle: { color: t.border } }, axisLabel: { color: t.labelTertiary } },
    yAxis: { type: 'value', axisLine: { lineStyle: { color: t.border } }, axisLabel: { color: t.labelTertiary }, splitLine: { lineStyle: { color: t.border, opacity: 0.5 } } },
  }
  const legend = () => ({ bottom: 0, textStyle: { color: t.labelTertiary } })

  switch (node.preset) {
    case 'wordCloud':
      return {
        ...base,
        series: [{
          type: 'wordCloud', sizeRange: [16, 64], rotationRange: [0, 0], gridSize: 8, textStyle: { fontFamily: 'sans-serif' },
          data: data.map((d, i) => ({ name: d.label, value: d.value, textStyle: { color: colors[i % colors.length] } })),
        }],
      }
    case 'pie':
      return {
        ...base,
        tooltip: tt({ trigger: 'item', formatter: '{b}: {c} ({d}%)' }),
        legend: legend(),
        series: [{
          type: 'pie', radius: ['40%', '70%'], avoidLabelOverlap: true,
          itemStyle: { borderRadius: 6, borderColor: t.bgLayer1, borderWidth: 2 },
          label: { color: t.labelSecondary },
          data: data.map(d => ({ name: d.label, value: d.value })),
        }],
      }
    case 'scatter':
      return {
        ...base,
        tooltip: tt({ trigger: 'item' }),
        xAxis: { ...axis.xAxis, splitLine: { lineStyle: { color: t.border, opacity: 0.5 } } },
        yAxis: axis.yAxis,
        series: [{ type: 'scatter', symbolSize: 10, data: data.map(d => d.value) }],
      }
    case 'area':
      return {
        ...base,
        tooltip: tt({ trigger: 'axis' }),
        ...axis,
        series: (series ?? [{ label: '', data }]).map(s => ({
          name: s.label, type: 'line', smooth: true, areaStyle: { opacity: 0.15 },
          data: s.data.map(d => d.value), ...optItemStyleColor(s.color),
        })),
        legend: series !== undefined ? legend() : undefined,
      }
    case 'line':
      return {
        ...base,
        tooltip: tt({ trigger: 'axis' }),
        ...axis,
        series: (series ?? [{ label: '', data }]).map(s => ({
          name: s.label, type: 'line', smooth: true, showSymbol: true, symbolSize: 6,
          data: s.data.map(d => d.value), ...optItemStyleColor(s.color),
        })),
        legend: series !== undefined ? legend() : undefined,
      }
    case 'radar': {
      const entries = series ?? [{ label: '', data }]
      const max = Math.max(...entries.flatMap(e => e.data.map(d => Number(d.value) || 0)), 1)
      return {
        ...base,
        tooltip: tt({ trigger: 'item' }),
        legend: legend(),
        radar: {
          indicator: (entries[0]?.data ?? []).map(d => ({ name: d.label, max: Math.ceil(max * 1.1) })),
          splitLine: { lineStyle: { color: t.border } },
          splitArea: { show: false },
          axisLine: { lineStyle: { color: t.border } },
          axisName: { color: t.labelTertiary },
        },
        series: [{
          type: 'radar', symbolSize: 5, areaStyle: { opacity: 0.12 },
          data: entries.map(e => ({ name: e.label, value: e.data.map(d => Number(d.value) || 0), ...optItemStyleColor(e.color) })),
        }],
      }
    }
    case 'gauge':
      return {
        ...base,
        tooltip: tt({ trigger: 'item' }),
        series: data.slice(0, 4).map((d, i) => ({
          type: 'gauge', startAngle: 210, endAngle: -30, min: 0, max: Math.max(Number(d.value) || 0, 100),
          center: data.length > 1 ? [`${(i + 0.5) * (100 / Math.min(data.length, 4))}%`, '58%'] : ['50%', '58%'],
          radius: data.length > 1 ? '62%' : '82%',
          progress: { show: true, width: 12 },
          axisLine: { lineStyle: { width: 12, color: [[1, t.border]] } },
          axisTick: { show: false }, splitLine: { show: false }, axisLabel: { show: false }, pointer: { show: false },
          title: { offsetCenter: [0, '32%'], color: t.labelTertiary, fontSize: t.fontData },
          detail: { valueAnimation: true, fontSize: t.fontDisplay, offsetCenter: [0, '2%'], formatter: '{value}', color: t.labelPrimary },
          data: [{ value: Number(d.value) || 0, name: d.label }],
        })),
      }
    case 'funnel':
      return {
        ...base,
        tooltip: tt({ trigger: 'item', formatter: '{b}: {c}' }),
        legend: legend(),
        series: [{
          type: 'funnel', left: '8%', width: '84%', top: 16, bottom: 40, gap: 2,
          label: { position: 'inside', color: '#fff', formatter: '{b} {c}' },
          itemStyle: { borderWidth: 0 },
          data: data.map(d => ({ name: d.label, value: Number(d.value) || 0 })),
        }],
      }
    case 'treemap':
      return {
        ...base,
        tooltip: tt({ trigger: 'item', formatter: '{b}: {c}' }),
        series: [{
          type: 'treemap', roam: false, nodeClick: false, breadcrumb: { show: false }, upperLabel: { show: false },
          label: { color: t.labelPrimary }, itemStyle: { borderColor: t.bgLayer1, borderWidth: 2, gapWidth: 2 },
          data: data.map(d => ({ name: d.label, value: Number(d.value) || 0 })),
        }],
      }
    case 'sankey': {
      const links = node.links ?? []
      const names = data.length > 0 ? data.map(d => d.label) : [...new Set(links.flatMap(l => [l.from, l.to]))]
      return {
        ...base,
        tooltip: tt({ trigger: 'item' }),
        series: [{
          type: 'sankey', left: 8, right: 8, top: 12, bottom: 12, nodeGap: 12,
          lineStyle: { color: 'gradient', curveness: 0.5, opacity: 0.32 },
          label: { color: t.labelSecondary }, emphasis: { focus: 'adjacency' },
          data: names.map(name => ({ name })),
          links: links.map(l => ({ source: l.from, target: l.to, value: l.value ?? 1 })),
        }],
      }
    }
    case 'graph': {
      const links = node.links ?? []
      const names = data.length > 0 ? data.map(d => d.label) : [...new Set(links.flatMap(l => [l.from, l.to]))]
      const degree = new Map<string, number>()
      for (const l of links) {
        degree.set(l.from, (degree.get(l.from) ?? 0) + 1)
        degree.set(l.to, (degree.get(l.to) ?? 0) + 1)
      }
      return {
        ...base,
        tooltip: tt({ trigger: 'item' }),
        series: [{
          type: 'graph', layout: 'force', roam: true,
          label: { show: true, color: t.labelSecondary, fontSize: t.fontMeta },
          force: { repulsion: 200, edgeLength: 80 },
          lineStyle: { color: t.border, curveness: 0.1 },
          emphasis: { focus: 'adjacency' },
          data: names.map(name => ({ name, symbolSize: 16 + (degree.get(name) ?? 0) * 5 })),
          links: links.map(l => ({ source: l.from, target: l.to })),
        }],
      }
    }
    case 'heatmap': {
      const rows = series ?? [{ label: '', data }]
      const cols = (rows[0]?.data ?? []).map(d => d.label)
      const values = rows.flatMap((row, y) => row.data.map((d, x) => [x, y, Number(d.value) || 0]))
      const max = Math.max(...values.map(v => v[2] as number), 1)
      return {
        ...base,
        tooltip: tt({ trigger: 'item', position: 'top' }),
        grid: { left: 64, right: 16, top: 16, bottom: 48 },
        xAxis: { type: 'category', data: cols, splitArea: { show: false }, axisLabel: { color: t.labelTertiary }, axisLine: { lineStyle: { color: t.border } } },
        yAxis: { type: 'category', data: rows.map(r => r.label), splitArea: { show: false }, axisLabel: { color: t.labelTertiary }, axisLine: { lineStyle: { color: t.border } } },
        visualMap: { min: 0, max, calculable: true, orient: 'horizontal', left: 'center', bottom: 0, textStyle: { color: t.labelTertiary } },
        series: [{ type: 'heatmap', data: values, label: { show: values.length <= 60, color: t.labelPrimary }, itemStyle: { borderColor: t.bgLayer1, borderWidth: 2 } }],
      }
    }
    case 'bigline':
      return {
        ...base,
        tooltip: tt({ trigger: 'axis' }),
        grid: { left: 48, right: 20, top: 24, bottom: 56 },
        dataZoom: [
          { type: 'inside', start: 0, end: 45 },
          { type: 'slider', height: 16, bottom: 8, borderColor: t.border, textStyle: { color: t.labelTertiary } },
        ],
        xAxis: { ...axis.xAxis, boundaryGap: false },
        yAxis: axis.yAxis,
        series: (series ?? [{ label: '', data }]).map(s => ({
          name: s.label, type: 'line', smooth: true, showSymbol: false, areaStyle: { opacity: 0.12 },
          data: s.data.map(d => d.value), ...optItemStyleColor(s.color),
        })),
        legend: series !== undefined ? { bottom: 26, textStyle: { color: t.labelTertiary } } : undefined,
      }
    default:
      return {
        ...base,
        tooltip: tt({ trigger: 'axis', axisPointer: { type: 'shadow' } }),
        ...axis,
        series: (series ?? [{ label: '', data }]).map(s => ({
          name: s.label, type: 'bar', barMaxWidth: 40,
          itemStyle: { borderRadius: [4, 4, 2, 2], ...(s.color !== undefined ? { color: s.color } : {}) },
          data: s.data.map(d => d.value),
        })),
        legend: series !== undefined ? legend() : undefined,
      }
  }
}
