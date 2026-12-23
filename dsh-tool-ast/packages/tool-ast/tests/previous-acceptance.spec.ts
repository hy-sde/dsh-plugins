/** Black-box DSH rc.2 acceptance cases; neutral data, no global profiles and no model or network calls. */
import { test, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-registry-native'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import * as AST from '../src/index.ts'

const a='目录 A/one.ts', b='lib B/two.ts'
const original='// 🐳 注释\r\nconst m = "🚀"; before("你好"); before("é");\r\nexport {};\r\n'
const another='before("other");\n'
let root: string, ctx: Context, n=0
const agent=()=>({session:{header:{id:'qa-ast',cwd:root}}})
const text=(r:any)=>r.content.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('')
const hash=async(p:string)=>createHash('sha256').update(await readFile(join(root,p))).digest('hex')
const go=async(name:string,args:object)=>(await ctx.tools.execute({calls:[{type:'tool-call',id:ToolCallId('qa'+(++n)),name,arguments:JSON.stringify(args)}],signal:new AbortController().signal,agent:agent() as never})).results[0]!.result
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'independent-ast-'))
  for(const d of ['目录 A','lib B']) await mkdir(join(root,d))
  await writeFile(join(root,a),original)
  await writeFile(join(root,b),another)
  ctx=new Context()
  for(const plugin of [LlmRuntime,SessionStore,MemorySessionDataService,SessionProjectionRegistry,SystemPrompt,ToolRuntime,NativeToolExecutor,LocalSubprocessRuntime]) await ctx.plugin(plugin as any)
  await ctx.plugin(LocalFileSystem,{cwd:root})
  await ctx.plugin(FsPolicy)
  await ctx.plugin(AST,{})
})
afterEach(async()=>{await ctx?.fiber.dispose();await rm(root,{force:true,recursive:true})})
test('multi-root with spaces/Unicode, counts and captures; no writes',async()=>{
  const before=await Promise.all([hash(a),hash(b)])
  const r=await go('ast_grep',{pat:'before($M)',path:'目录 A;lib B',include:'*.ts'})
  expect(r.isError,text(r)).toBe(false);expect(text(r)).toMatch(/Found 3 matches/)
  expect(text(r)).toContain('你好');expect(text(r)).toContain('other')
  expect(await Promise.all([hash(a),hash(b)])).toEqual(before)
})
test('absolute inside same session root, preview leaves digests and mtime unchanged',async()=>{
  const before=await Promise.all([hash(a),hash(b)]),mtime=(await stat(join(root,a),{bigint:true})).mtimeNs
  const r=await go('ast_edit',{pat:'before($M)',rewrite:'after($M)',path:join(root,a)})
  expect(r.isError,text(r)).toBe(false);expect(text(r)).toMatch(/Preview: 2 replacements/)
  expect(await Promise.all([hash(a),hash(b)])).toEqual(before)
  expect((await stat(join(root,a),{bigint:true})).mtimeNs).toBe(mtime)
})
test('explicit apply preserves exact UTF-8/CRLF bytes and non-target files',async()=>{
  const other=await hash(b)
  const r=await go('ast_edit',{pat:'before($M)',rewrite:'after($M)',path:a,apply:true})
  expect(r.isError,text(r)).toBe(false)
  expect(await readFile(join(root,a))).toEqual(Buffer.from(original.replaceAll('before(','after(')))
  expect(await hash(b)).toBe(other)
})
test('valid zero-match search and edit return normally without touching files',async()=>{
  const before=await Promise.all([hash(a),hash(b)])
  const p={pat:'notHere($M)',path:a}
  const search=await go('ast_grep',p),edit=await go('ast_edit',{...p,rewrite:'found($M)',apply:true})
  expect(search.isError,text(search)).toBe(false);expect(text(search)).toMatch(/Found 0 matches/)
  expect(edit.isError,text(edit)).toBe(false);expect(text(edit)).toMatch(/0 replacement|no matches/i)
  expect(await Promise.all([hash(a),hash(b)])).toEqual(before)
})
test('preview is not a reservation: later apply re-scans current content',async()=>{
  const p={pat:'before($M)',path:b,rewrite:'after($M)'}
  const prev=await go('ast_edit',p);expect(prev.isError,text(prev)).toBe(false)
  await writeFile(join(root,b),'// another editing session\nbefore("updated");\n')
  const apply=await go('ast_edit',{...p,apply:true});expect(apply.isError,text(apply)).toBe(false)
  expect(await readFile(join(root,b),'utf8')).toBe('// another editing session\nafter("updated");\n')
})
test('nonexistent explicit target is error, not zero matches; valid neighbor unchanged',async()=>{
  const before=await hash(a)
  const result=await go('ast_edit',{pat:'before($M)',rewrite:'after($M)',path:'目录 A/missing.ts',apply:true})
  expect(result.isError).toBe(true);expect(await hash(a)).toBe(before)
})
test('contract: missing explicit edit path is rejected; no neighboring files changed',async()=>{
  const before=await Promise.all([hash(a),hash(b)])
  const r=await go('ast_edit',{pat:'before($M)',rewrite:'after($M)',apply:true})
  expect(r.isError).toBe(true);expect(text(r)).toMatch(/path/)
  expect(await Promise.all([hash(a),hash(b)])).toEqual(before)
})
test('same matching/rewrite text never rewrites bytes or mtime',async()=>{
  const old=(await stat(join(root,b),{bigint:true})).mtimeNs, before=await hash(b)
  const r=await go('ast_edit',{pat:'before($M)',rewrite:'before($M)',path:b,apply:true})
  expect(r.isError,text(r)).toBe(false);expect(await hash(b)).toBe(before);expect((await stat(join(root,b),{bigint:true})).mtimeNs).toBe(old)
})
test('Windows path spelling: ordinary rooted drive paths and spaces remain single argv tokens (not Win32 process integration)',()=>{
  const base='D:\\项目 Space', child=win32.join(base,'目录','a.ts'), other=win32.join(base,'b file.ts')
  const argv=AST.buildAstGrepArgv({pat:'before($M)',path:child+';'+other})
  expect(argv.slice(-2)).toEqual([child,other]);expect(win32.relative(base,child)).toBe('目录\\a.ts')
})
test('Windows-style UTF-8 BOM and CRLF: ordinary change preserves every unrelated byte',async()=>{
  const initial=Buffer.from('\ufeff// notes\r\nbefore("a");\r\n// tail must remain intact\r\n')
  await writeFile(join(root,b),initial)
  const result=await go('ast_edit',{pat:'before($M)',rewrite:'after($M)',path:b,apply:true})
  expect(result.isError,text(result)).toBe(false)
  expect(await readFile(join(root,b))).toEqual(Buffer.from(initial.toString().replace('before("a")','after("a")')))
})
test('concurrent editor replaced the match before version capture; keep their text and signal conflict',async()=>{
  const changed='edited("newer");\n'
  const real=LocalFileSystem.prototype.stat
  let interleaved=false
  const hook=vi.spyOn(LocalFileSystem.prototype,'stat').mockImplementation(async function(this:LocalFileSystem,t,s){
    if (!interleaved && t.displayPath.endsWith('two.ts')) { interleaved=true; await writeFile(join(root,b),changed) }
    return real.call(this,t,s)
  })
  try {
    const r=await go('ast_edit',{pat:'before($M)',rewrite:'after($M)',path:b,apply:true})
    expect(interleaved).toBe(true)
    expect(r.isError,text(r)).toBe(true);expect(r.error?.info?.code).toBe('AST_FILE_CHANGED')
    expect(await readFile(join(root,b),'utf8')).toBe(changed)
  } finally { hook.mockRestore() }
})
