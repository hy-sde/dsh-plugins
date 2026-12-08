/**
 * React-free DOM helpers for the native GenUI renderer: element construction,
 * text, SVG, safe inline text and clipboard access.
 *
 * The renderer rebuilds the declarative tree on every data change. Elements
 * carry a `data-gpath` so focus and text selection can be restored across
 * those rebuilds.
 * @module @hy-sde-org/dsh-genui/client/native/dom
 */
import katex from 'katex'
import css from '../GenuiBlock.module.css'
import { classifyLinkTarget } from '../file-link.ts'

/** Attribute/property bag for {@link el}. `class` accepts class names. */
export interface ElProps {
  /** Class tokens; empty names are skipped. */
  class?: string | false | null | undefined
  /** Inline CSS declarations. */
  style?: Record<string, string | number | undefined> | undefined
  /** Plain attributes. */
  attrs?: Record<string, string | number | boolean | undefined> | undefined
  /** Event listeners keyed by DOM event name (`click`, `input`, …). */
  on?: Record<string, EventListener | undefined> | undefined
  /** Focus-restoration identity across rebuilds. */
  path?: string | undefined
}

/** DOM listeners are attached with this signature. */
export type Listener = EventListener

/** Create an HTML element. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElProps = {},
  ...children: ReadonlyArray<Node | string | number | false | null | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  applyProps(node, props)
  append(node, children)
  return node
}

/** Create an SVG element. */
export function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  props: ElProps = {},
  ...children: ReadonlyArray<Node | string | number | false | null | undefined>
): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  applyProps(node, props)
  append(node, children)
  return node
}

function applyProps(node: Element, props: ElProps): void {
  if (props.class !== undefined && props.class !== false && props.class !== null && props.class !== '') {
    node.setAttribute('class', props.class)
  }
  if (props.path !== undefined) node.setAttribute('data-gpath', props.path)
  if (props.attrs !== undefined) {
    for (const [name, value] of Object.entries(props.attrs)) {
      if (value === undefined || value === false) continue
      node.setAttribute(name, value === true ? '' : String(value))
    }
  }
  if (props.style !== undefined) {
    const style = (node as HTMLElement).style
    for (const [name, value] of Object.entries(props.style)) {
      if (value === undefined) continue
      style.setProperty(name, typeof value === 'number' ? `${value}px` : value)
    }
  }
  if (props.on !== undefined) {
    for (const [name, listener] of Object.entries(props.on)) {
      if (listener !== undefined) node.addEventListener(name, listener)
    }
  }
}

/** Append children, skipping holes. */
export function append(
  node: Node,
  children: ReadonlyArray<Node | string | number | false | null | undefined>,
): void {
  for (const child of children) {
    if (child === false || child === null || child === undefined) continue
    node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
}

/** Remove every child of `node`. */
export function clear(node: Node): void {
  while (node.firstChild !== null) node.removeChild(node.firstChild)
}

/** Set plain text content. */
export function text(value: string | number): Text {
  return document.createTextNode(String(value))
}

/** Join class tokens, skipping holes. */
export function classes(...tokens: ReadonlyArray<string | false | null | undefined>): string {
  return tokens.filter((token): token is string => typeof token === 'string' && token !== '').join(' ')
}

/**
 * Render safe inline markup to DOM nodes: code, strong, mark, links, newlines,
 * and KaTeX math. No HTML is parsed.
 * @param source - model-authored text.
 * @param allowLinks - external links allowed; `file` also allows file links.
 * @returns nodes in document order.
 */
export function inline(source: string, allowLinks: boolean | 'file' = true): Node[] {
  const nodes: Node[] = []
  renderInlineNodes(source, allowLinks, 0, nodes)
  return nodes
}

const INLINE = /(?<!`)`[^`\n]+`(?!`)|\\\\|\\\$|(?<![\\$])\$\$(?:\\.|[^\\])*?\$\$|\\\[(?:\\(?!\])[^]|[^\\])*?\\\]|\\\((?:\\(?!\))[^]|[^\\])*?\\\)|(?<![\\$])\$(?!\s|\$)(?:\\.|[^$\\\n])+(?<!\s)\$(?!\d|\$)|\*\*[\s\S]+?\*\*|==[\s\S]+?==|\[[^\]\n]+\]\([^)\s]+\)|\r?\n/g
const FENCE_MARKER = /`{3,}|~{3,}/g

function hasInlineMarkup(value: string): boolean {
  return typeof value === 'string' && /[`*=$\\\n\r]|\[/.test(value)
}

function renderInlineNodes(value: string, allowLinks: boolean | 'file', depth: number, out: Node[]): void {
  if (value === '' || !hasInlineMarkup(value) || depth >= 8) {
    if (value !== '') out.push(text(value))
    return
  }
  // Fenced spans are literal: no inline parsing inside them.
  let position = 0
  for (const opening of value.matchAll(FENCE_MARKER)) {
    const start = opening.index ?? 0
    if (start < position) continue
    const marker = opening[0]
    const contentStart = start + marker.length
    let closingEnd: number | undefined
    for (const candidate of value.slice(contentStart).matchAll(FENCE_MARKER)) {
      if (candidate[0][0] === marker[0] && candidate[0].length >= marker.length) {
        closingEnd = contentStart + (candidate.index ?? 0) + candidate[0].length
        break
      }
    }
    if (start > position) renderInlineNodes(value.slice(position, start), allowLinks, depth, out)
    const end = closingEnd ?? value.length
    out.push(text(value.slice(start, end)))
    position = end
    if (closingEnd === undefined) return
  }
  if (position > 0) {
    if (position < value.length) renderInlineNodes(value.slice(position), allowLinks, depth, out)
    return
  }

  let last = 0
  for (const match of value.matchAll(INLINE)) {
    const index = match.index ?? 0
    const token = match[0]
    if (index > last) out.push(text(value.slice(last, index)))
    if (token === '\n' || token === '\r\n') {
      out.push(text('\n'))
    } else if (token.startsWith('`')) {
      out.push(el('code', { class: css.inlineCode }, token.slice(1, -1)))
    } else if (token === '\\$' || token === '\\\\') {
      out.push(text(token.slice(1)))
    } else if (token.startsWith('$') || token.startsWith('\\(') || token.startsWith('\\[')) {
      const display = token.startsWith('$$') || token.startsWith('\\[')
      const width = token.startsWith('$') && !display ? 1 : 2
      out.push(math(token.slice(width, -width), display))
    } else if (token.startsWith('**') || token.startsWith('==')) {
      const strong = token.startsWith('**')
      const host = el(strong ? 'strong' : 'mark', { class: strong ? css.inlineStrong : css.inlineMark })
      const inner: Node[] = []
      renderInlineNodes(token.slice(2, -2), allowLinks, depth + 1, inner)
      append(host, inner)
      out.push(host)
    } else {
      const parts = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(token)
      if (parts === null) {
        out.push(text(token))
      } else {
        const target = classifyLinkTarget(parts[2])
        const label: Node[] = []
        renderInlineNodes(parts[1] ?? '', false, depth + 1, label)
        if (target.type === 'external' && allowLinks === true) {
          out.push(el('a', {
            class: css.inlineLink,
            attrs: { href: target.href, target: '_blank', rel: 'noreferrer noopener' },
          }, ...label))
        } else if (target.type === 'file' && allowLinks !== false) {
          // Native mode has no workspace file service; keep the label readable.
          out.push(el('span', { class: css.inlineFileLink }, ...label))
        } else {
          out.push(...label)
        }
      }
    }
    last = index + token.length
  }
  if (last < value.length) out.push(text(value.slice(last)))
}

function math(source: string, display: boolean): HTMLSpanElement {
  const host = el('span', { class: css.inlineMath })
  try {
    katex.render(source, host, {
      displayMode: display, throwOnError: false, trust: false, maxExpand: 1000, maxSize: 20,
      output: 'htmlAndMathml',
    })
  } catch {
    host.textContent = source
  }
  return host
}

/** Copy text through the Clipboard API, with an execCommand fallback. */
export async function copyText(value: string): Promise<boolean> {
  try {
    if (typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const area = el('textarea', { attrs: { readonly: '' }, style: { position: 'fixed', left: '-9999px' } })
    area.value = value
    document.body.appendChild(area)
    area.select()
    try {
      return typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    } finally {
      area.remove()
    }
  } catch {
    return false
  }
}
