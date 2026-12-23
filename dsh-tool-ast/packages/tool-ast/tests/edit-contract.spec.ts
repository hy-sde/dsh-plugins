import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-registry-native'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import * as ToolAst from '../src/index.ts'

let ctx: Context
let dir: string
let id = 0
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ast-edit-contract-'))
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
  await ctx.plugin(ToolAst, { astEditMaxFiles: 2, astEditMaxHunkBytes: 48 })
})
afterEach(async () => {
  vi.restoreAllMocks()
  await ctx.fiber.dispose()
  await rm(dir, { recursive: true, force: true })
})
const put = (name: string, content: string) => writeFile(join(dir, name), content)
const get = (name: string) => readFile(join(dir, name), 'utf8')
async function edit(args: Record<string, unknown> = {}) {
  const result = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: ToolCallId('edit-' + ++id), name: 'ast_edit',
      arguments: JSON.stringify({ pat: 'foo($A)', rewrite: 'longName($A)', path: 'a.ts', lang: 'ts', apply: true, ...args }) }],
    agent: { session: { header: { id: 's-edit', cwd: dir } } } as never,
    signal: new AbortController().signal,
  }).then(b => b.results[0]!.result)
  return { result, text: result.content.map(x => 'text' in x ? x.text : '').join('') }
}

it('rewrites exactly the matched UTF-8 bytes after a supplementary character; retains CRLF', async () => {
  await put('a.ts', '// 🐈 中文\r\nfoo(1); foo("🚀");\r\n')
  expect((await edit()).result.isError).toBe(false)
  expect(await get('a.ts')).toBe('// 🐈 中文\r\nlongName(1); longName("🚀");\r\n')
})

it('refuses overlapping engine rewrites rather than applying ambiguous offsets', async () => {
  await put('a.ts', 'foo(foo(1));\n')
  const r = await edit()
  expect(r.result.isError).toBe(true)
  expect(r.text).toMatch(/overlap/i)
  expect(await get('a.ts')).toBe('foo(foo(1));\n')
})

it('rejects a stale matched node if another editor changed the file before the host stat', async () => {
  await put('a.ts', 'foo(1);\n')
  const stat = ctx.fs.stat.bind(ctx.fs)
  vi.spyOn(ctx.fs, 'stat').mockImplementationOnce(async (...args) => {
    await put('a.ts', 'bar(9);\n')
    return stat(...args)
  })
  const r = await edit()
  expect(r.result.error?.info?.code).toBe('AST_FILE_CHANGED')
  expect(await get('a.ts')).toBe('bar(9);\n')
})

it('shows the actual first change even after a long unchanged prefix', async () => {
  const original = '//' + 'x'.repeat(200) + '\nfoo(7);\n'
  await put('a.ts', original)
  const r = await edit({ apply: false })
  expect(r.text).toContain('before: foo(7)')
  expect(r.text).toContain('after:  longName(7)')
  expect(await get('a.ts')).toBe(original)
})

it('does not report a successful write for a no-op apply', async () => {
  await put('a.ts', 'foo(1);\n')
  const r = await edit({ rewrite: 'foo($A)' })
  expect(r.result.isError).toBe(false)
  expect(r.result.meta).toMatchObject({ applied: false })
  expect(r.text).toMatch(/unchanged/i)
})

it('reports truncated preview and refuses an over-limit apply before any write', async () => {
  for (const name of ['a.ts','b.ts','c.ts']) await put(name, 'foo(1);\n')
  const preview = await edit({ path: '.', apply: false })
  expect(preview.result.isError).toBe(false)
  expect(preview.text).toMatch(/1 file.*omitted|omitted.*1 file/i)
  const apply = await edit({ path: '.' })
  expect(apply.result.isError).toBe(true)
  expect(apply.text).toMatch(/3.*2/)
  for (const name of ['a.ts','b.ts','c.ts']) expect(await get(name)).toBe('foo(1);\n')
})

it('reports files already written when a later ordinary write fails', async () => {
  for (const name of ['a.ts','b.ts']) await put(name, 'foo(1);\n')
  const write = ctx.fs.writeText.bind(ctx.fs)
  let writes = 0
  vi.spyOn(ctx.fs, 'writeText').mockImplementation(async (...args) => {
    if (++writes === 2) throw new Error('simulated storage failure')
    return write(...args)
  })
  const r = await edit({ path: '.' })
  expect(r.result.isError).toBe(true)
  expect(r.text).toContain('simulated storage failure')
  const changed = (await get('a.ts')) === 'longName(1);\n' ? 'a.ts' : 'b.ts'
  expect(await get(changed)).toBe('longName(1);\n')
  expect(r.text).toContain('Already wrote')
  expect(r.text).toContain(changed)
})

it('preserves the actual UTF-8 BOM through the rc.2 filesystem', async () => {
  await put('a.ts', '\ufefffoo(1);\r\n')
  const r = await edit()
  expect(r.result.isError).toBe(false)
  expect(await get('a.ts')).toBe('\ufefflongName(1);\r\n')
})

it('does not discard unrelated edits made before the host observation', async () => {
  await put('a.ts', 'foo(1); // v1\n')
  const stat = ctx.fs.stat.bind(ctx.fs)
  vi.spyOn(ctx.fs, 'stat').mockImplementationOnce(async (...args) => {
    await put('a.ts', 'foo(1); // v2, kept\n')
    return stat(...args)
  })
  expect((await edit()).result.isError).toBe(false)
  expect(await get('a.ts')).toBe('longName(1); // v2, kept\n')
})

it('detects nested spans across the batch before starting the first write', async () => {
  await put('a.ts', 'foo(1);\n')
  await put('b.ts', 'foo(foo(2));\n')
  const write = vi.spyOn(ctx.fs, 'writeText')
  const r = await edit({ path: '.' })
  expect(r.result.isError).toBe(true)
  expect(write).not.toHaveBeenCalled()
})

it('counts only effective writes for a rewrite that leaves some matches unchanged', async () => {
  await put('a.ts', 'foo(1); foo(2);\n')
  const r = await edit({ rewrite: 'foo(1)' })
  expect(r.result.isError).toBe(false)
  expect(r.text).toContain('Applied 1 replacement across 1 file')
  expect(await get('a.ts')).toBe('foo(1); foo(1);\n')
})

it('keeps the public byte-offset conversion usable for supplementary characters', () => {
  expect(ToolAst.byteOffsetToIndex('🐈a', 4)).toBe(2)
  expect(ToolAst.byteOffsetToIndex('🐈a', 5)).toBe(3)
  expect(ToolAst.byteOffsetToIndex('🐈a', 2)).toBeUndefined()
})

it('counts and applies an exact duplicate from overlapping roots only once', async () => {
  await put('a.ts', 'foo(1);\n')
  const args = { path: '.;./a.ts' }
  expect((await edit({ ...args, apply: false })).text).toContain('Preview: 1 replacement across 1 file')
  const r = await edit(args)
  expect(r.result.isError).toBe(false)
  expect(r.text).toContain('Applied 1 replacement across 1 file')
  expect(await get('a.ts')).toBe('longName(1);\n')
})
