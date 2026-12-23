/**
 * Integration tests: the REAL local subprocess service plus the PACKAGED `@ast-grep/cli` native
 * binary, exercised through `ctx.tools.execute()` with the real local filesystem, sandbox-policy
 * and observation-policy seams. These verify the WORLD — actual files are structurally matched
 * and rewritten, `ast_edit` apply goes through `ctx.fs` (observation/version guard), hostile
 * patterns stay inert argv, and engine failures classify into the `AST_*` vocabulary. The binary
 * ships inside the npm dependency, so the suite runs on every platform without a system ast-grep
 * install.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import ToolRuntime, { TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-registry-native'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import * as ToolAst from '../src/index.ts'

const testToolSignal = new AbortController().signal

let dir: string
let ctx: Context

let callCounter = 0
function call(name: string, args: unknown, agentObj?: object) {
  return ctx.tools.execute({
    calls: [{ type: 'tool-call' as const, id: ToolCallId(`it-${++callCounter}`), name, arguments: JSON.stringify(args)}],
    signal: testToolSignal,
    ...agentObj ? { agent: agentObj as never } : {},
  }).then(b => b.results[0]!.result)
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** The fixture workspace as a session cwd, so relative paths resolve inside `dir`. */
const agent = () => ({ session: { header: { id: 'session-ast', cwd: dir } } })

describe('ast tools over the real subprocess service + the packaged ast-grep', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-ast-int-'))
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'greet.ts'), [
      'export function greet(name: string) {',
      '  console.log(`hello ${name}`)',
      '}',
      'export function goodbye(name: string) {',
      '  console.log(`bye ${name}`)',
      '}',
      '',
    ].join('\n'))
    await writeFile(join(dir, 'src', 'main.rs'), [
      'fn main() {',
      '  println!("hi");',
      '}',
      '',
    ].join('\n'))
    await writeFile(join(dir, 'src', 'note.md'), 'nothing structural here\n')

    ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalFileSystem, { cwd: dir })
    await ctx.plugin(FsPolicy)
    await ctx.plugin(ToolAst, {})
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('ast_grep', () => {
    it('finds structural matches grouped by file with line numbers', async () => {
      const result = await call('ast_grep', { pat: 'console.log($MSG)', path: 'src' }, agent())
      expect(result.isError).toBe(false)
      expect(text(result)).toMatch(/Found 2 matches/)
      expect(text(result)).toMatch(/Line 2:3/)
      expect(text(result)).toMatch(/console\.log/)
      expect(text(result)).toMatch(/captures: \$MSG =/)
    })

    it('counts two distinct locations once when explicit roots overlap', async () => {
      for (const path of ['src', 'src;src/greet.ts', 'src;./src', 'src/greet.ts;src/greet.ts']) {
        const result = await call('ast_grep', { pat: 'console.log($MSG)', lang: 'ts', path }, agent())
        expect(result.isError).toBe(false)
        expect(text(result)).toContain('Found 2 matches')
        expect(text(result)).toContain('Line 2:3')
        expect(text(result)).toContain('Line 5:3')
      }
    })

    it('deduplicates overlapping roots by capture values, not randomized engine key order', async () => {
      const single = (a: string, reversed = false) => reversed ? { B: { text: 'beta' }, A: { text: a } } : { A: { text: a }, B: { text: 'beta' } }
      const record = (s: ReturnType<typeof single>) => JSON.stringify({
        text: 'pair(alpha,beta)', file: 'a.ts', range: { start: { line: 0, column: 0 }, byteOffset: { start: 0, end: 16 } },
        metaVariables: { single: s },
      })
      // A deterministic engine stream: same capture set in opposite orders; finally a genuinely different value.
      const stdout = [single('alpha', true), single('alpha'), single('other')].map(record).join('\n') + '\n'
      const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
      const stub = vi.spyOn(ctx.subprocess, 'spawn').mockImplementationOnce(spec => spawn({
        ...spec, argv: [process.execPath, '-e', 'process.stdout.write(' + JSON.stringify(stdout) + ')'],
      }))
      try {
        const r = await call('ast_grep', { pat: 'pair($A,$B)', path: 'a.ts;./a.ts' }, agent())
        expect(r.isError).toBe(false)
        expect(r.meta).toMatchObject({total: 2, matches: [
          { captures: [{name: 'B', value: 'beta'}, {name: 'A', value: 'alpha'}] },
          { captures: [{name: 'A', value: 'other'}, {name: 'B', value: 'beta'}] },
        ]})
      } finally { stub.mockRestore() }
    })

    it('reports the actual two multi-capture calls at overlapping physical/relative roots', async () => {
      await writeFile(join(dir, 'a.ts'), 'pair(alpha,beta);\npair(one,two);\n')
      const r = await call('ast_grep', { pat: 'pair($A,$B)', lang: 'ts', path: 'a.ts;./a.ts' }, agent())
      expect(r.isError).toBe(false)
      expect(r.meta).toMatchObject({total: 2})
    })

    it('returns zero matches (not an error) for a valid pattern that matches nothing', async () => {
      const result = await call('ast_grep', { pat: 'fn main()', path: 'src', include: '*.ts' }, agent())
      expect(result.isError).toBe(false)
      expect(text(result)).toMatch(/Found 0 matches/)
    })

    it('rejects a partial search even when another requested root matched', async () => {
      const result = await call('ast_grep', { pat: 'console.log($MSG)', path: 'src/greet.ts;missing.ts' }, agent())
      expect(result.error).toMatchObject({ info: { code: 'AST_FIND_ERROR' } })
    })

    it('does not write edits when one requested input was not scanned', async () => {
      const target = join(dir, 'src', 'greet.ts')
      const before = await readFile(target, 'utf8')
      const result = await call('ast_edit', {
        pat: 'console.log($MSG)', rewrite: 'log.debug($MSG)', path: 'src/greet.ts;missing.ts', apply: true,
      }, agent())
      expect(result.error).toMatchObject({ info: { code: 'AST_FIND_ERROR' } })
      expect(await readFile(target, 'utf8')).toBe(before)
    })

    it('rejects a missing-only root instead of treating it as a clean zero', async () => {
      const result = await call('ast_grep', { pat: 'fn($X)', path: 'missing.ts' }, agent())
      expect(result.error).toMatchObject({ info: { code: 'AST_FIND_ERROR' } })
    })

    it('retains usage classification for multi-node malformed patterns', async () => {
      const result = await call('ast_grep', { pat: 'let a = 0; let b = 1', lang: 'TypeScript', path: 'src' }, agent())
      expect(result.error).toMatchObject({ info: { code: 'AST_USAGE_ERROR' } })
    })

    it('reports a usage error for an unsupported language', async () => {
      const result = await call('ast_grep', { pat: 'x', lang: 'NoSuchLang' }, agent())
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'AST_USAGE_ERROR' } })
    })

    it('rejects a blank pattern before spawning', async () => {
      const result = await call('ast_grep', { pat: '   ' }, agent())
      expect(result.isError).toBe(true)
      expect(text(result)).toMatch(/pat must be a non-empty string/)
    })
  })

  describe('ast_edit (preview)', () => {
    it('previews rewrites without touching the filesystem', async () => {
      const before = await readFile(join(dir, 'src', 'greet.ts'), 'utf8')
      const result = await call('ast_edit', {
        pat: 'console.log($MSG)',
        rewrite: 'log.debug($MSG)',
        path: 'src/greet.ts',
      }, agent())
      expect(result.isError).toBe(false)
      const out = text(result)
      expect(out).toMatch(/Preview: 2 replacements across 1 file/)
      expect(out).toContain('console.log')
      expect(out).toContain('log.debug')
      // Nothing written in preview mode.
      expect(await readFile(join(dir, 'src', 'greet.ts'), 'utf8')).toBe(before)
    })

    it('deletes a node with an empty rewrite template', async () => {
      const result = await call('ast_edit', {
        pat: 'console.log($MSG)',
        rewrite: '',
        path: 'src/greet.ts',
        include: '*.ts',
      }, agent())
      expect(result.isError).toBe(false)
      const out = text(result)
      // The before image still contains the node; the after image drops it.
      // Both sides are present and the after side has no console.log to rewrite.
      expect(out).toMatch(/Preview: 2 replacements across 1 file/)
      expect(out).toContain('before:')
      expect(out).toContain('after:')
      expect(out.split('console.log').length - 1).toBeGreaterThan(out.split('log.debug').length - 1)
    })
  })

  describe('ast_edit (apply)', () => {
    it('rewrites files through ctx.fs with observation + version guard', async () => {
      const result = await call('ast_edit', {
        pat: 'console.log($MSG)',
        rewrite: 'log.debug($MSG)',
        path: 'src/greet.ts',
        apply: true,
      }, agent())
      expect(result.isError).toBe(false)
      const out = text(result)
      expect(out).toMatch(/Applied 2 replacements across 1 file/)
      expect(out).toMatch(/rewrote/)

      const rewritten = await readFile(join(dir, 'src', 'greet.ts'), 'utf8')
      expect(rewritten).not.toContain('console.log')
      expect(rewritten).toContain('log.debug(`hello ${name}`)')
      expect(rewritten).toContain('log.debug(`bye ${name}`)')
    })

    it('fails cleanly when the file does not exist', async () => {
      const result = await call('ast_edit', {
        pat: 'x',
        rewrite: 'y',
        path: 'src/missing.ts',
        apply: true,
      }, agent())
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'AST_FIND_ERROR' } })
    })

    it('errors (not silently writes) when apply fails the sandbox', async () => {
      const sandboxDir = await mkdtemp(join(tmpdir(), 'dsh-ast-sbx-'))
      try {
        await writeFile(join(sandboxDir, 'a.ts'), 'run(1,2)\n')
        const sandboxCtx = new Context()
        await sandboxCtx.plugin(LlmRuntime)
        await sandboxCtx.plugin(SessionStore)
        await sandboxCtx.plugin(MemorySessionDataService)
        await sandboxCtx.plugin(SessionProjectionRegistry)
        await sandboxCtx.plugin(SystemPrompt)
        await sandboxCtx.plugin(ToolRuntime)
        await sandboxCtx.plugin(LocalSubprocessRuntime)
        await sandboxCtx.plugin(NativeToolExecutor)
        await sandboxCtx.plugin(SandboxPolicy, { mode: 'read-only', workspaceRoot: sandboxDir })
        await sandboxCtx.plugin(SandboxedFileSystem, { cwd: sandboxDir })
        await sandboxCtx.plugin(FsPolicy)
        await sandboxCtx.plugin(ToolAst, {})
        const result = await sandboxCtx.tools.execute({
          calls: [{ type: 'tool-call' as const, id: ToolCallId(`sbx-${++callCounter}`), name: 'ast_edit', arguments: JSON.stringify({ pat: 'run($A, $B)', rewrite: 'run($B, $A)', path: 'a.ts', apply: true }) }],
          signal: testToolSignal,
          agent: { session: { header: { id: 'session-ast-sbx', cwd: sandboxDir } } } as never,
        }).then(b => b.results[0]!.result)
        expect(result.isError).toBe(true)
        expect(await readFile(join(sandboxDir, 'a.ts'), 'utf8')).toBe('run(1,2)\n')
        await sandboxCtx.fiber.dispose()
      } finally {
        await rm(sandboxDir, { recursive: true, force: true })
      }
    })
  })

  describe('ast_edit scope hardening (upstream issue #1)', () => {
    it('errors when path is missing instead of falling back to the session workspace', async () => {
      const before = await readFile(join(dir, 'src', 'greet.ts'), 'utf8')
      const result = await call('ast_edit', { pat: 'console.log($MSG)', rewrite: 'log.debug($MSG)' }, agent())
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('missing required property "path"')
      expect(await readFile(join(dir, 'src', 'greet.ts'), 'utf8')).toBe(before)
    })

    it('rejects unknown argument keys (the old array-shaped paths) loudly', async () => {
      const before = await readFile(join(dir, 'src', 'greet.ts'), 'utf8')
      const result = await call('ast_edit', {
        pat: 'console.log($MSG)',
        rewrite: 'log.debug($MSG)',
        path: 'src/greet.ts',
        paths: ['src/greet.ts'],
      }, agent())
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('unknown argument "paths"')
      expect(await readFile(join(dir, 'src', 'greet.ts'), 'utf8')).toBe(before)
    })

    it('scans a directory target and echoes the resolved absolute scope in the header', async () => {
      const result = await call('ast_edit', {
        pat: 'console.log($MSG)',
        rewrite: 'log.debug($MSG)',
        path: 'src',
        apply: true,
      }, agent())
      expect(result.isError).toBe(false)
      const out = text(result)
      expect(out).toMatch(/Applied 2 replacements across 1 file/)
      expect(out).toContain(`(targets: ${join(dir, 'src')})`)
      const rewritten = await readFile(join(dir, 'src', 'greet.ts'), 'utf8')
      expect(rewritten).toContain('log.debug(`hello ${name}`)')
    })

    it('rejects unknown argument keys for ast_grep too', async () => {
      const result = await call('ast_grep', { pat: 'console.log($MSG)', path: 'src', paths: ['src'] }, agent())
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('unknown argument "paths"')
    })
  })

  describe('abort + cancellation', () => {
    it('classifies a pre-aborted registry call without spawning', async () => {
      const controller = new AbortController()
      controller.abort()
      const result = await ctx.tools.execute({
        calls: [{ type: 'tool-call' as const, id: ToolCallId(`abort-${++callCounter}`), name: 'ast_grep', arguments: JSON.stringify({ pat: 'x($A)', path: '.' }) }],
        signal: controller.signal,
        agent: { session: { header: { id: 'session-ast', cwd: dir } } } as never,
      }).then(b => b.results[0]!.result)
      expect(result.isError).toBe(true)
      expect(result.error?.info).toMatchObject({ code: TOOL_ABORTED_BEFORE_DISPATCH })
    })
  })
})
