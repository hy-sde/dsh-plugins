/**
 * Model-facing `ast_grep`: structural code search via the packaged ast-grep engine. One read-only
 * tool whose inputs (`pat`, optional `path` roots, `include` glob filter, `lang`/`strictness`
 * overrides) build an `ast-grep run --json=stream` argv; executed through `ctx.subprocess`; matches
 * are parsed, capped, and rendered grouped by file. No state, no writes.
 * Ported from @oh-my-pi/pi-coding-agent (https://github.com/can1357/oh-my-pi). MIT License. Copyright (c) 2025 Mario Zechner, Copyright (c) 2025-2026 Can Bölük.
 * @module @hy-sde-org/dsh-tool-ast/search
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, SearchResultView, ToolResult } from '@deepseek-ai/dsh-tools'
import {
  AstError,
  AST_RAW_OUTPUT_MAX_BYTES,
  buildAstGrepArgv,
  parseToolMatches,
  runAstGrep,
  splitRoots,
  toWorkspaceTarget,
} from './core.ts'
import { pattern, scope, filters, object, list, field } from './contract.ts'
import type { SearchArgs as AstGrepToolArgs } from './contract.ts'
import { normalize } from 'node:path'
import type { AstMatchRecord } from './core.ts'
import { utf8Prefix } from './utf8-preview.ts'

// Distinct paths may visit one source twice. Never equate symlink/case aliases or records
// without exact offsets. Keep a reference, not a second serialization of every potentially large match.
function duplicateForMultiRoot(workdir: string) {
  const seen = new Map<string, AstMatchRecord[]>()
  return (record: AstMatchRecord): boolean => {
    if (record.byteStart === undefined || record.byteEnd === undefined) return false
    const path = normalize(toWorkspaceTarget(record.file, workdir))
    const key = `${path}\0${record.byteStart}:${record.byteEnd}`
    const prior = seen.get(key)
    if (!prior) {
      seen.set(key, [record])
      return false
    }
    const same = prior.some(other =>
      other.startLine === record.startLine && other.startColumn === record.startColumn
      && other.language === record.language && other.text === record.text && other.lines === record.lines
      && other.captures?.size === record.captures?.size
      && (other.captures === undefined || [...other.captures].every(([k, v]) => record.captures?.get(k) === v)))
    if (!same) prior.push(record)
    return same
  }
}

/** Default cap on flat matches retained inline by one `ast_grep` call. */
export const AST_GREP_MAX_MATCHES = 100

/** Default cap in bytes on one matched node's preview text (the cut preserves a safe bound). */
export const AST_GREP_MAX_NODE_BYTES = 2000

/** Resolved `ast_grep` caps — plugin config after defaulting (see `Config` in index.ts). */
export interface AstGrepToolCaps {
  engine: { rawOutputMaxBytes: number; graceMs: number; stderrMaxBytes: number }
  maxMatches: number
  maxNodeBytes: number
  maxMetaBytes: number
  timeoutMs: number
}

/** Checked arguments, with optional keys present even when their value is undefined. */
export interface AstGrepInput extends ReturnType<typeof scope> { pat: string }
export function parseAstGrepArgs(args: AstGrepToolArgs): AstGrepInput {
  const options = scope(args, 'ast_grep')
  return { pat: args.pat, ...options }
}

/** One rendered match with its previewed node text and captures. */
export type AstGrepMatchValue = {
  /** Workdir-relative display path. */
  path: string
  /** One-based line number of the match start. */
  lineNumber: number
  /** One-based column number of the match start. */
  columnNumber: number
  /** Previewed matched-node text (bytes capped). */
  text: string
  /** Captures (`$NAME` → matched text) in declaration order, when the pattern bound any. */
  captures?: Array<{ name: string; value: string }>
}

/** Model-facing `ast_grep` result value. */
export interface AstGrepResultValue {
  /** Retained matches after the cap. */
  matches: AstGrepMatchValue[]
  /** Total matches the engine reported before any cap. */
  total: number
  /** True when `total` exceeds the retained `matches.length`. */
  truncated: boolean
}

/** Preview one node's text to the cap, preserving UTF-8 boundaries and marking the cut. */
function previewText(text: string, maxNodeBytes: number, truncatedMarker: string): string {
  const prefix = utf8Prefix(text, maxNodeBytes)
  return prefix.length === text.length ? text : prefix + truncatedMarker
}

/**
 * Format the grouped model-facing body: per file, then `Line N:col: text` rows plus captures.
 * @param matches - the retained, capped matches to format.
 * @param truncatedMarker - marker appended to previews that were cut.
 * @returns the grouped, line-oriented match body.
 */
export function formatAstGrepMatches(matches: readonly AstGrepMatchValue[], truncatedMarker: string): string {
  const sections: string[] = []
  for (const [path, group] of Map.groupBy(matches, row => row.path)) {
    const rows = group.map((match) => {
      const captures = match.captures === undefined || match.captures.length === 0
        ? ''
        : ` — captures: ${match.captures.map(({ name, value }) => `$${name} = ${previewText(value, 200, truncatedMarker)}`).join('; ')}`
      return `Line ${match.lineNumber}:${match.columnNumber}: ${match.text}${captures}`
    })
    sections.push(`${path}\n${rows.join('\n')}`)
  }
  return sections.join('\n\n')
}

/**
 * Render a bounded `ast_grep` output: a count header, the grouped matches, and an omission footer.
 * @param retained - the matches kept after the cap, already previewed.
 * @param total - the total matches the engine reported before any cap.
 * @param truncatedMarker - marker appended to previews that were cut.
 * @returns the rendered model-facing output.
 */
export function formatAstGrepOutput(retained: AstGrepMatchValue[], total: number, truncatedMarker: string): string {
  const header = retained.length === total
    ? `Found ${total} ${total === 1 ? 'match' : 'matches'}`
    : `Found ${retained.length} of ${total} matches`
  const body = formatAstGrepMatches(retained, truncatedMarker)
  if (body.length === 0) return header
  if (!(retained.length < total)) return `${header}\n\n${body}`
  return `${header}\n\n${body}\n\n(matches beyond the first ${retained.length} are omitted; narrow the pattern or path)`
}

/** Structurally make separate files' matches a serializable meta body. */
export interface AstGrepMeta {
  /** The retained matches (already capped and previewed). */
  matches: AstGrepMatchValue[]
  /** Total matches the engine reported. */
  total: number
}

/**
 * Cap the serialized `presentationMeta` by dropping trailing files until it fits `maxBytes`.
 * @param value - the completed result value to serialize into meta.
 * @param maxBytes - the upper bound on the serialized meta size.
 * @returns a meta-sized match list (a suffix may be dropped) and the unchanged total.
 */
export function astGrepMeta(value: AstGrepResultValue, maxBytes: number): { matches: AstGrepMatchValue[]; total: number } {
  // In a JSON array, an element contributes its own UTF-8 JSON bytes plus one comma
  // after the first element. Count only the retained prefix; do not reserialize suffixes.
  const { matches, total } = value
  let used = Buffer.byteLength(JSON.stringify({ matches: [], total }), 'utf8')
  let kept = 0
  for (const match of matches) {
    used += Buffer.byteLength(JSON.stringify(match), 'utf8') + (kept === 0 ? 0 : 1)
    if (used > maxBytes) break
    kept += 1
  }
  return { matches: kept === matches.length ? matches : matches.slice(0, kept), total }
}

/**
 * Present a pending `ast_grep` call as a generic search card.
 * @param args - the schema-validated raw tool arguments.
 * @returns the generic search call view.
 */
export function presentAstGrepCall(args: AstGrepToolArgs): GenericCallView {
  return {
    card: 'generic',
    kind: 'search',
    title: `ast_grep ${args.pat}${args.path !== undefined ? ` in ${args.path}` : ''}`,
    locations: splitRoots(args.path).map(path => ({ path })),
  }
}

/**
 * Present a completed `ast_grep` result from its persisted meta as a search card.
 * @param _args - the raw tool arguments (unused for presentation).
 * @param result - the completed tool result carrying the persisted meta.
 * @returns the search result view, or `undefined` when the result is an error or lacks parseable meta.
 */
export function presentAstGrepResult(_args: AstGrepToolArgs, result: ToolResult): SearchResultView | undefined {
  if (result.isError) return undefined
  const parsed = result.meta as AstGrepMeta | undefined
  if (parsed === undefined || !Array.isArray(parsed.matches) || typeof parsed.total !== 'number') return undefined
  const byFile = Map.groupBy(parsed.matches, row => row.path)
  return {
    card: 'search',
    shape: 'matches',
    truncated: parsed.matches.length < parsed.total,
    total: parsed.total,
    files: Array.from(byFile, ([path, rows]) => ({
      path, matches: rows.map(({ lineNumber, text }) => ({ lineNumber, line: text })),
    })),
  }
}

/**
 * Register the `ast_grep` tool and its system-prompt guidance.
 * @param ctx - the Cordis context to register the tool and guidance on.
 * @param caps - the resolved `ast_grep` caps for this plugin instance.
 */
export function applyAstGrepTool(ctx: Context, caps: AstGrepToolCaps): void {
  ctx.systemPrompt.section({
    name: 'tool:ast-grep',
    order: 105,
    text:
      'Use ast_grep for STRUCTURAL code search (syntax-aware, not textual): find every function, call, class, or declaration matching a tree pattern. Patterns use metavariables like $NAME (bind one node) or $_ (wildcard); e.g. `console.log($MSG)` finds every console.log call. Prefer ast_grep over grep when the shape matters (e.g. "all calls to foo()", "every class implementing X"). A pattern that is only "kinda text-like" is often better served by grep.',
  })

  const tool = defineTool({
    name: 'ast_grep',
    description: 'Structurally search source files by AST pattern. Returns matching nodes with line numbers, grouped by file. '
      + `Returns the first ${caps.maxMatches} matches inline; a capped result reports the total. `
      + 'Supports ast-grep pattern syntax: `$NAME` captures one node, `$_` matches any single node, `$$$NAME` captures zero+ nodes. Use read on a matched file for surrounding context.',
    parameters: {
      pat: pattern(),
      path: { type: 'string', description: 'File or directory to search (or several roots separated by ";"). Defaults to the session workspace; a relative path resolves against it.' },
      ...filters('search'),
    },
    timeoutMs: caps.timeoutMs,
    output: {
      schema: object({
        matches: list(object({
          path: field('string'),
          lineNumber: field('integer'),
          columnNumber: field('integer'),
          text: field('string'),
          captures: { type: 'array', items: object({ name: field('string'), value: field('string') }) },
        })),
        total: field('integer'),
        truncated: field('boolean'),
      }),
      render: (_args, value) => [{
        type: 'text',
        text: formatAstGrepOutput(value.matches, value.total, ' (truncated)'),
      }],
      presentationMeta: (_args, value) => astGrepMeta(value, caps.maxMetaBytes),
    },
    async execute(args: AstGrepToolArgs, exec) {
      const input = parseAstGrepArgs(args)
      const run = await runAstGrep(ctx, exec, 'ast_grep', buildAstGrepArgv(input), caps.engine)
      if (run.noMatches) return { matches: [], total: 0, truncated: false }

      const retained: AstGrepMatchValue[] = []
      const duplicate = input.path?.includes(';') && splitRoots(input.path).length > 1
        ? duplicateForMultiRoot(run.workdir) : undefined
      let total = 0
      for (const record of parseToolMatches(run.stdout, duplicate ? Infinity : caps.maxMatches)) {
        if (duplicate?.(record)) continue
        total += 1
        if (retained.length >= caps.maxMatches) continue
        const text = previewText(record.text, caps.maxNodeBytes, ' (truncated)')
        retained.push({
          path: toWorkspaceTarget(record.file, run.workdir),
          lineNumber: record.startLine + 1,
          columnNumber: record.startColumn + 1,
          text,
          ...record.captures === undefined ? {} : {
            captures: [...record.captures.entries()].map(([name, value]) => ({
              name,
              value: previewText(value, 200, ' (truncated)'),
            })),
          },
        })
      }
      return { matches: retained, total, truncated: total > retained.length }
    },
    presentCall: presentAstGrepCall,
    presentResult: presentAstGrepResult,
  })
  ctx.tools.register(tool)
}

export { AstError, AST_RAW_OUTPUT_MAX_BYTES }
