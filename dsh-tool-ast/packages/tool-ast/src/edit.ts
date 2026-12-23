/**
 * Model-facing `ast_edit`: structural rewrite via the packaged ast-grep engine. Preview mode
 * (the default) runs the engine with `--rewrite` and returns the proposed per-file hunks without
 * touching the filesystem; `apply: true` then rewrites each matched file through `ctx.fs` —
 * read-verify, compute the new text, and atomically write with the fs observation/version guard
 * and the deployment's sandbox policy.
 * Ported from @oh-my-pi/pi-coding-agent (https://github.com/can1357/oh-my-pi). MIT License. Copyright (c) 2025 Mario Zechner, Copyright (c) 2025-2026 Can Bölük.
 * @module @hy-sde-org/dsh-tool-ast/edit
 */

import { isAbsolute, join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { utf8Prefix } from './utf8-preview.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import { FsError } from '@deepseek-ai/dsh-fs'
import { sandboxDenialMarker } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, DiffResultView, ToolRunContext, ToolResult } from '@deepseek-ai/dsh-tools'
import {
  AstError,
  buildAstGrepArgv,
  parseToolMatches,
  runAstGrep,
  splitRoots,
  toWorkspaceTarget,
} from './core.ts'
import { pattern, scope, filters, object, list, field, nullableText } from './contract.ts'
import type { EditArgs as AstEditToolArgs } from './contract.ts'

/** Default cap on per-file rewrite hunks retained inline by one `ast_edit` call. */
export const AST_EDIT_MAX_FILES = 200

/** Default cap on bytes of a single before/after hunk preview. */
export const AST_EDIT_MAX_HUNK_BYTES = 4000

/** Resolved `ast_edit` caps — plugin config after defaulting (see `Config` in index.ts). */
export interface AstEditToolCaps {
  engine: { rawOutputMaxBytes: number; graceMs: number; stderrMaxBytes: number }
  maxFiles: number
  maxHunkBytes: number
  maxMetaBytes: number
  timeoutMs: number
}

/** An edit always has an explicit path. The parser never defaults it to the workspace. */
export interface AstEditInput extends ReturnType<typeof scope> {
  pat: string
  rewrite: string
  path: string
  apply: boolean
}
export function parseAstEditArgs(args: AstEditToolArgs): AstEditInput {
  const options = scope(args, 'ast_edit')
  return { pat: args.pat, rewrite: args.rewrite, ...options, apply: args.apply ?? false }
}

/** One proposed or applied file rewrite. */
export interface AstEditFileValue {
  /** Workdir-relative display path. */
  path: string
  /** Number of replacements for this file. */
  replacements: number
  /** Previewed `before` text (first hunk, byte-capped); `null` when the file is unchanged. */
  before: string | null
  /** Previewed `after` text (first hunk, byte-capped); `null` when the file is unchanged. */
  after: string | null
  /** True when this file was actually written (apply mode only). */
  applied: boolean
}

/** Model-facing `ast_edit` result value. */
export interface AstEditResultValue {
  files: AstEditFileValue[]
  /** Number of omitted matching files when a preview hits its display cap. */
  omittedFiles?: number
  /** No-op matches included in total; the renderer never calls them writes. */
  unchangedMatches?: number
  /** Total matched hunks in the returned files. */
  total: number
  /** True when apply mode actually rewrote files. */
  applied: boolean
  /** The resolved absolute target roots this run was scoped to (echoed so the caller sees the scope). */
  targets: string[]
}

/** The sandbox policy adapter (resolves a per-execution policy and maps denial markers), mirroring tool-fs mutation tools. */
export class MutationPolicy {
  private readonly policy: SandboxPolicyService | undefined

  constructor(ctx: Context) {
    this.policy = ctx.fs.sandboxMode === undefined ? undefined : ctx.get('sandboxPolicy')
    if (ctx.fs.sandboxMode !== undefined && this.policy === undefined) {
      throw new Error('tool-ast: the mounted filesystem confines but ctx.sandboxPolicy is missing')
    }
  }

  /**
   * Resolve the per-execution sandbox policy.
   * @param exec - the tool-run context identifying the executing session.
   * @returns the resolved policy for this execution, or `undefined` when unobfuscated.
   */
  resolve(exec: ToolRunContext): SandboxExecutionPolicy | undefined {
    return this.policy?.resolve({
      ...exec.agent === undefined ? {} : { session: exec.agent.session },
    })
  }

  /**
   * Map a sandbox denial to the deployment's canonical denial marker.
   * @param error - the thrown filesystem error.
   * @param policy - the resolved policy this execution ran under.
   * @returns the mapped (or unchanged) error.
   */
  mapError(error: unknown, policy: SandboxExecutionPolicy | undefined): unknown {
    if (!(error instanceof FsError) || error.code !== 'FS_SANDBOX_DENIED' || !policy) return error
    return new FsError(sandboxDenialMarker(policy.mode), 'FS_SANDBOX_DENIED', { cause: error })
  }
}

/** Ranges are bytes into the immutable engine input, not offsets into an already edited string. */
interface RewriteHunk {
  replacement: string
  byteStart: number
  byteEnd: number
  matchStart: number
  matchEnd: number
  text: string
}

function previewHunkSide(text: string, maxBytes: number): string {
  if (text.length <= maxBytes && Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const marker = ' … (truncated)'
  const markerBytes = Buffer.byteLength(marker)
  if (maxBytes < markerBytes) return utf8Prefix(marker, maxBytes)
  return utf8Prefix(text, maxBytes - markerBytes) + marker
}

/** Reject ambiguous spans throughout an apply batch before changing the first file. */
function validateRanges(hunks: RewriteHunk[], path: string): void {
  let kept = 0
  hunks.sort((a, b) => a.byteStart - b.byteStart)
  for (const hunk of hunks) {
    const { byteStart, byteEnd, matchStart, matchEnd } = hunk
    const prev = hunks[kept - 1]
    // Overlapping input roots can make the CLI emit the exact same change twice.
    if (prev && prev.byteStart === byteStart && prev.byteEnd === byteEnd
      && prev.matchStart === matchStart && prev.matchEnd === matchEnd
      && prev.text === hunk.text && prev.replacement === hunk.replacement) continue
    if (![byteStart, byteEnd, matchStart, matchEnd].every(Number.isSafeInteger)
      || matchStart < 0 || byteStart < matchStart || byteEnd < byteStart || byteEnd > matchEnd) {
      throw new AstError(`invalid or unverifiable rewrite range for ${path}`, 'AST_FAILED')
    }
    if (prev && byteStart < prev.byteEnd) {
      throw new AstError(`overlapping rewrites in ${path}; narrow the pattern to disjoint matches`, 'AST_USAGE_ERROR')
    }
    hunks[kept++] = hunk
  }
  hunks.length = kept
}

/** Validate engine spans against the host's text and build a new file in one forward pass.
 * Preview validates identical spans but materializes only the first changed hunk. */
function planFile(source: Buffer, hunks: RewriteHunk[], path: string, apply: boolean, maxBytes: number) {
  const parts: Buffer[] = []
  let cursor = 0
  let unchanged = 0
  let before: string | null = null
  let after: string | null = null
  for (const { byteStart, byteEnd, matchStart, matchEnd, text, replacement } of hunks) {
    if (matchEnd > source.length || source.toString('utf8', matchStart, matchEnd) !== text) {
      throw new AstError(`matched text changed in ${path}; rerun the search before applying`, 'AST_FILE_CHANGED')
    }
    if (((source[byteStart] ?? 0) & 0xc0) === 0x80 || ((source[byteEnd] ?? 0) & 0xc0) === 0x80) {
      throw new AstError(`rewrite splits a UTF-8 character in ${path}`, 'AST_FAILED')
    }
    const original = byteStart === matchStart && byteEnd === matchEnd ? text : source.toString('utf8', byteStart, byteEnd)
    if (original === replacement) {
      unchanged++
      continue
    }
    if (before === null) {
      before = previewHunkSide(original, maxBytes)
      after = previewHunkSide(replacement, maxBytes)
    }
    if (apply) parts.push(source.subarray(cursor, byteStart), Buffer.from(replacement))
    cursor = byteEnd
  }
  return { before, after, unchanged, content: apply && before !== null
    ? Buffer.concat([...parts, source.subarray(cursor)]).toString('utf8') : undefined }
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])
/** rc.2 local readText validates UTF-8 and strips its leading BOM. Restore it for native byte
 * offsets and writeback only when the backend confirms the original bytes. */
async function readSource(ctx: Context, target: FsTarget, info: FsInfo, signal: AbortSignal): Promise<Buffer> {
  const text = Buffer.from(await ctx.fs.readText(target, signal))
  if (info.size === text.length) return text
  if (info.size === undefined || info.size === text.length + UTF8_BOM.length) {
    const head = await ctx.fs.readByteRange(target, { offset: 0, length: UTF8_BOM.length }, signal)
    if (UTF8_BOM.equals(head) && (info.size !== undefined || !text.subarray(0, 3).equals(UTF8_BOM))) return Buffer.concat([UTF8_BOM, text])
    if (info.size === undefined) return text
  }
  throw new AstError(`byte length changed while reading ${target.displayPath}; rerun the search`, 'AST_FILE_CHANGED')
}

/**
 * Register the `ast_edit` tool and its system-prompt guidance. Sets up the sandbox policy adapter first.
 * @param ctx - the Cordis context to register the tool and guidance on.
 * @param caps - the resolved `ast_edit` caps for this plugin instance.
 * @param policy - the sandbox policy adapter for mapping execution-time denials.
 */
export function applyAstEditTool(ctx: Context, caps: AstEditToolCaps, policy: MutationPolicy): void {
  ctx.systemPrompt.section({
    name: 'tool:ast-edit',
    order: 106,
    text:
      'Use ast_edit for STRUCTURAL rewrite: replace every node matching an AST pattern with a template that can reference captured metavars ($NAME). '
      + 'It previews by default; explicit apply: true rescans and writes immediately. Multi-file writes are not a transaction. '
      + 'Always pass an explicit path (a file or directory, several separated by ";") — the tool refuses to run without one instead of falling back to the whole session workspace. '
      + 'Rewrites are 1:1 structural substitutions: a capture cannot expand into sibling nodes unless the grammar permits it at that position.',
  })

  const tool = defineTool({
    name: 'ast_edit',
    description: 'Structurally rewrite source files by AST pattern. An explicit path is required: a missing or misspelled scope argument errors instead of silently widening to the whole session workspace. '
      + 'By default it PREVIEWS the proposed hunks without writing anything; set apply: true to write the files. '
      + 'Supports ast-grep pattern syntax: `$NAME` captures one node referenced in the rewrite as `$NAME`. Overlapping replacements are rejected. Multi-file writes are not a transaction.',
    parameters: {
      pat: pattern(),
      rewrite: { type: 'string', required: true, description: 'Replacement template. Captured metavariables from pat substitute here (e.g. `$NAME`). Empty rewrite deletes the matched node.' },
      path: { type: 'string', required: true, description: 'File or directory to rewrite (or several roots separated by ";"). Required: the tool errors when missing rather than falling back to the whole session workspace; a relative path resolves against the session workspace.' },
      ...filters('rewrite'),
      apply: { type: 'boolean', description: 'true to write the rewrites to disk; false (default) previews only.' },
    },
    timeoutMs: caps.timeoutMs,
    output: {
      schema: object({
        files: list(object({
          path: field('string'),
          replacements: field('integer'),
          before: nullableText(),
          after: nullableText(),
          applied: field('boolean'),
        })),
        omittedFiles: { type: 'integer' },
        unchangedMatches: { type: 'integer' },
        total: field('integer'),
        targets: list({ type: 'string' }),
        applied: field('boolean'),
      }),
      render: (_args, value) => [{ type: 'text', text: formatAstEditOutput(value) }],
      presentationMeta: (_args, value) => ({
        files: value.files.map(({ path, before, after }) => ({ path, before, after })),
        applied: value.applied,
        total: value.total,
      }),
    },
    async execute(args: AstEditToolArgs, exec) {
      const input = parseAstEditArgs(args)
      const run = await runAstGrep(ctx, exec, 'ast_edit', buildAstGrepArgv(input), caps.engine)
      // The resolved absolute scope this call targets: the engine ran with `workdir` as its cwd,
      // so a relative root resolves exactly as `toWorkspaceTarget` resolves match paths.
      const targets = splitRoots(input.path).map((root) => isAbsolute(root) ? root : join(run.workdir, root))
      if (run.noMatches) return { files: [], total: 0, applied: false, targets }

      const files = new Map<string, RewriteHunk[]>()
      for (const record of parseToolMatches(run.stdout, 0)) {
        if (record.rewrite === undefined || record.byteStart === undefined || record.byteEnd === undefined) {
          throw new AstError('ast-grep emitted a match without its replacement or source range', 'AST_FAILED')
        }
        const target = toWorkspaceTarget(record.file, run.workdir)
        const hunk = { ...record.rewrite, text: record.text, matchStart: record.byteStart, matchEnd: record.byteEnd }
        const group = files.get(target)
        if (group) group.push(hunk)
        else files.set(target, [hunk])
      }

      const omittedFiles = Math.max(0, files.size - caps.maxFiles)
      if (input.apply && omittedFiles > 0) {
        throw new AstError(`matched ${files.size} files, above the limit of ${caps.maxFiles}; no files written. Narrow the path or include filter.`, 'AST_USAGE_ERROR')
      }
      if (input.apply) for (const [target, hunks] of files) validateRanges(hunks, target)
      const result: AstEditFileValue[] = []
      let total = 0
      let unchangedMatches = 0
      try {
        for (const [target, hunks] of files) {
          if (result.length >= caps.maxFiles) break
          if (!input.apply) validateRanges(hunks, target)
          total += hunks.length
          const sandboxPolicy = policy.resolve(exec)
          const targetObject = await ctx.fs.resolve(target, { signal: exec.signal })
          const info = await ctx.fs.stat(targetObject, exec.signal)
          if (info === undefined) {
            throw new FsError(`cannot rewrite "${targetObject.displayPath}": not found`, 'FS_NOT_FOUND')
          }
          if (info.type !== 'file') throw new FsError(`cannot rewrite "${targetObject.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
          const source = await readSource(ctx, targetObject, info, exec.signal)
          const { before, after, unchanged, content } = planFile(source, hunks, targetObject.displayPath, input.apply, caps.maxHunkBytes)
          unchangedMatches += unchanged
          const fileValue: AstEditFileValue = {
            path: targetObject.displayPath,
            replacements: hunks.length,
            before, after,
            applied: false,
          }

          if (content !== undefined) {
            ctx.emit('fs/observed', targetObject, { kind: 'present', version: info.version }, exec)
            const intent = await ctx.waterfall('fs/edit-intent', targetObject, exec, () => undefined)
            if (intent && intent.version !== info.version) {
              throw new AstError(`file observation changed for ${targetObject.displayPath}; rerun the search`, 'AST_FILE_CHANGED')
            }
            const outcome = await ctx.fs.writeText(
              targetObject, content, { kind: 'replaceIfVersion', version: info.version }, exec.signal, sandboxPolicy,
            ).catch((error: unknown) => { throw policy.mapError(error, sandboxPolicy) })
            fileValue.applied = true
            result.push(fileValue) // A later observation or another file can still fail.
            ctx.emit('fs/observed', targetObject, { kind: 'present', version: outcome.version }, exec)
            continue
          }
          result.push(fileValue)
        }
      } catch (error: unknown) {
        const applied = result.filter(file => file.applied).map(file => file.path)
        if (!applied.length) throw error
        const reason = error instanceof Error ? error.message : String(error)
        throw new HarnessError(`${reason}. Already wrote: ${JSON.stringify(applied)}. Inspect these files before retrying.`,
          error instanceof HarnessError ? error.code : 'AST_FAILED', { cause: error })
      }

      return { files: result, total, applied: result.some(file => file.applied), targets, ...(omittedFiles ? { omittedFiles } : {}), ...(unchangedMatches ? { unchangedMatches } : {}) }
    },
    presentCall: presentAstEditCall,
    presentResult: presentAstEditResult,
  })

  ctx.tools.register(tool)
}

/**
 * Present a pending `ast_edit` call as a search-ish card carrying the intended roots.
 * @param args - the schema-validated raw tool arguments.
 * @returns the generic search call view.
 */
export function presentAstEditCall(args: AstEditToolArgs): GenericCallView {
  const roots = splitRoots(args.path).map(path => ({ path }))
  return {
    card: 'generic',
    kind: 'search',
    title: `ast_edit ${args.pat} → ${args.rewrite}${args.apply ? ' (apply)' : ' (preview)'}`,
    ...roots.length > 0 ? { locations: roots } : {},
  }
}

/**
 * Present a completed `ast_edit` result from its persisted meta as a diff card.
 * @param _args - the raw tool arguments (unused for presentation).
 * @param result - the completed tool result carrying the persisted meta.
 * @returns the diff result view, or `undefined` when the result is an error or lacks parseable meta.
 */
export function presentAstEditResult(_args: AstEditToolArgs, result: ToolResult): DiffResultView | undefined {
  if (result.isError) return undefined
  const parsed = result.meta as { files?: { path: string; before: string | null; after: string | null }[]; applied?: boolean } | undefined
  if (parsed === undefined || !Array.isArray(parsed.files)) return undefined
  const diffs = parsed.files.flatMap(({ path, before, after }) => {
    if (before === null || after === null || before === after) return []
    return [{ path, oldText: before, newText: after }]
  })
  return {
    card: 'diff',
    title: parsed.applied ? 'ast_edit applied rewrites' : 'ast_edit rewrite preview',
    diffs,
  }
}

/** Format the model-facing `ast_edit` output: a header and per-file rows with hunks in preview. */
function formatAstEditOutput(value: AstEditResultValue): string {
  const scope = value.targets.length > 0 ? ` (targets: ${value.targets.join('; ')})` : ''
  const omitted = value.omittedFiles ? `; ${value.omittedFiles} file(s) omitted. Narrow the scope before applying.` : ''
  if (value.files.length && value.files.every(file => file.before === null && file.after === null)) {
    return `Unchanged: ${value.total} matching hunk(s), no writes${scope}${omitted}`
  }
  const effective = value.total - (value.unchangedMatches ?? 0)
  const writtenFiles = value.files.filter(file => file.applied).length
  const header = (value.applied
    ? `Applied ${effective} replacement${effective === 1 ? '' : 's'} across ${writtenFiles} file${writtenFiles === 1 ? '' : 's'}`
    : `Preview: ${value.total} replacement${value.total === 1 ? '' : 's'} across ${value.files.length} file${value.files.length === 1 ? '' : 's'}`) + scope
  if (value.files.length === 0) return value.applied ? `${header}. No matches.` : `${header}. No engine matches.`
  const sections = value.files.map((file) => {
    const state = file.applied ? 'rewrote' : file.before === null ? 'leaves unchanged' : 'proposes'
    const base = ` ${file.path}: ${file.replacements} match${file.replacements === 1 ? '' : 'es'} (${state})`
    if (value.applied || file.before === null || file.after === null) return base
    return `${base}\n  before: ${file.before}\n  after:  ${file.after}`
  })
  return `${header}${omitted}\n${sections.join('\n')}`
}
