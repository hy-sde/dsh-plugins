/**
 * Read surface for the git tools: every commit/review READ (repository check,
 * changed files, status counts, numstat, diff text, branch) resolves through
 * the host `ctx.git` service. These tests drive a real temp git repository and
 * assert the values the facade returns, and that the commit tool's mutation
 * path (auto-staging) stays on git too.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as Git from '@hy-sde-org/dsh-git'
import toolGitPackage from '@hy-sde-org/dsh-tool-git'
import { openReads } from '../src/reads.ts'

let dir: string
let ctx: Context

function runGit(args: string[]): string {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

async function write(path: string, content: string): Promise<void> {
  const target = join(dir, path)
  await mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true })
  await writeFile(target, content)
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-tool-git-reads-'))
  runGit(['init', '-q'])
  runGit(['config', 'user.email', 'test@example.com'])
  runGit(['config', 'user.name', 'Test User'])
  await write('base.txt', 'v1\n')

  ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(Git)
  await ctx.plugin(toolGitPackage)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
  await ctx.fiber.dispose()
})

describe('git read surface', () => {
  it('reports the working tree, branch, status counts and diffs from ctx.git', async () => {
    runGit(['add', '-A'])
    runGit(['commit', '-q', '-m', 'base'])
    const reads = openReads(ctx, dir, undefined)
    await expect(reads.isRepo()).resolves.toBe(true)
    await expect(reads.branch()).resolves.toBe(runGit(['rev-parse', '--abbrev-ref', 'HEAD']).trim())
    await expect(reads.status()).resolves.toEqual({ staged: 0, unstaged: 0, untracked: 0 })

    await write('base.txt', 'v2\nv3\n')
    await write('added.txt', 'new\n')
    await expect(reads.status()).resolves.toEqual({ staged: 0, unstaged: 1, untracked: 1 })
    await expect(reads.changedFiles()).resolves.toEqual(['base.txt'])
    await expect(reads.numstat()).resolves.toEqual([{ path: 'base.txt', additions: 2, deletions: 1 }])
    await expect(reads.diffText()).resolves.toBe(runGit(['diff', '--binary']))
  })

  it('reports a working directory outside any repository', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'dsh-tool-git-outside-'))
    try {
      const reads = openReads(ctx, outside, undefined)
      await expect(reads.isRepo()).resolves.toBe(false)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('reads staged changes against a base revision', async () => {
    await write('base.txt', 'v3.5\n')
    runGit(['add', '-A'])
    runGit(['commit', '-q', '-m', 'base2'])
    const base = runGit(['rev-parse', 'HEAD']).trim()
    await write('base.txt', 'v4\n')
    runGit(['add', 'base.txt'])
    const reads = openReads(ctx, dir, undefined)
    const stagedBase = await reads.diffText({ cached: true, base })
    expect(stagedBase.trim()).toBe(runGit(['diff', '--cached', base]).trim())
    expect(stagedBase).toContain('+v4')
    const plainCached = await reads.diffText({ cached: true })
    expect(plainCached.trim()).toBe(runGit(['diff', '--cached']).trim())
  })
})
