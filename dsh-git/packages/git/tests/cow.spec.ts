/**
 * Copy-on-write slot cutting: temp repositories exercise template clone
 * population through the real engine — template reuse/refresh, copy
 * independence, checkout-hook parity, share-dir warming, named branches,
 * dirty-repoRoot isolation, and every fallback (worktreeCoW off,
 * DSH_WORKTREE_COW=0, submodules). Clone-only cases are guarded by a canClone
 * probe so unsupported filesystems skip them.
 */

import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { GitService } from '../src/service.ts'
import { canClone } from '../src/cow.ts'
import { GitWorktrees, resolveWorktreePoolRoot } from '../src/worktree.ts'
import type { AcquireOptions, WorktreeSettings } from '../src/worktree.ts'

interface Fixture {
  dir: string
  pool: string
  git: GitService
  ctx: Context
  run: (args: string[]) => string
  runIn: (cwd: string, args: string[]) => string
  cleanup: () => Promise<void>
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean()
})

const probeDir = realpathSync(await mkdtemp(join(tmpdir(), 'dsh-cow-probe-')))
const cloneSupported = await canClone(probeDir, probeDir)
// Neutralize an ambient kill-switch for the whole file: a developer shell that
// exports DSH_WORKTREE_COW=0 would otherwise silently degrade every
// clone-gated test below to plain cutting.
const ambientCoW = process.env.DSH_WORKTREE_COW
delete process.env.DSH_WORKTREE_COW
afterAll(async () => {
  await rm(probeDir, { recursive: true, force: true })
  if (ambientCoW === undefined) delete process.env.DSH_WORKTREE_COW
  else process.env.DSH_WORKTREE_COW = ambientCoW
})

function gitRun(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (exit ${result.status}): ${result.stderr.trim()}`)
  }
  return result.stdout
}

async function makeFixture(): Promise<Fixture> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'dsh-cow-')))
  const pool = realpathSync(await mkdtemp(join(tmpdir(), 'dsh-cow-pool-')))
  gitRun(dir, ['init', '-q', '-b', 'master'])
  gitRun(dir, ['config', 'user.email', 'test@example.com'])
  gitRun(dir, ['config', 'user.name', 'Test User'])
  gitRun(dir, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(dir, 'seed.txt'), 'seed\n')
  gitRun(dir, ['add', '.'])
  gitRun(dir, ['commit', '-qm', 'init'])
  const ctx = new Context()
  await ctx.plugin(LocalSubprocessRuntime)
  const git = new GitService(ctx)
  const fixture: Fixture = {
    dir,
    pool,
    git,
    ctx,
    run: args => gitRun(dir, args),
    runIn: (cwd, args) => gitRun(cwd, args),
    cleanup: async () => {
      rmSync(dir, { recursive: true, force: true })
      rmSync(pool, { recursive: true, force: true })
      await ctx.fiber.dispose()
    },
  }
  cleanups.push(fixture.cleanup)
  return fixture
}

function templateDir(pool: string, dir: string): string {
  // The engine pools one repo at <root>/<repo>-<hash6>; the template lives
  // inside that per-repo pool, not directly under the settings root.
  return join(resolveWorktreePoolRoot({ root: pool }, dir), '.template', basename(dir))
}

async function acquireWorktree(
  git: GitService,
  cwd: string,
  settings: WorktreeSettings,
  options: AcquireOptions = {},
) {
  return await new GitWorktrees(git, settings).acquire(cwd, options)
}

function releaseWorktree(
  git: GitService,
  cwd: string,
  lease: { path: string; leaseId: string },
  options: { settings?: WorktreeSettings; force?: boolean; signal?: AbortSignal } = {},
) {
  return new GitWorktrees(git, options.settings).release(cwd, lease, {
    ...options.force !== undefined ? { force: options.force } : {},
    ...options.signal !== undefined ? { signal: options.signal } : {},
  })
}

function listWorktrees(
  git: GitService,
  cwd: string,
  options: { settings?: WorktreeSettings; signal?: AbortSignal } = {},
) {
  return new GitWorktrees(git, options.settings).list(cwd, {
    ...options.signal !== undefined ? { signal: options.signal } : {},
  })
}

function destroyWorktree(
  git: GitService,
  cwd: string,
  options: {
    name?: string
    path?: string
    yes?: boolean
    includeLeased?: boolean
    includeUnlanded?: boolean
    settings?: WorktreeSettings
    signal?: AbortSignal
  },
) {
  return new GitWorktrees(git, options.settings).destroy(cwd, {
    ...options.name !== undefined ? { name: options.name } : {},
    ...options.path !== undefined ? { path: options.path } : {},
    ...options.yes !== undefined ? { yes: options.yes } : {},
    ...options.includeLeased !== undefined ? { includeLeased: options.includeLeased } : {},
    ...options.includeUnlanded !== undefined ? { includeUnlanded: options.includeUnlanded } : {},
    ...options.signal !== undefined ? { signal: options.signal } : {},
  })
}

async function expectCleanWorktree(git: GitService, path: string): Promise<void> {
  const status = await git.run(['status', '--porcelain', '--untracked-files=all'], { cwd: path })
  expect(status.exitCode).toBe(0)
  expect(status.stdout.trim()).toBe('')
}

describe('cow slot cutting', () => {
  it.runIf(cloneSupported)('cuts independent slot files through the persistent clone template', async () => {
    const fixture = await makeFixture()
    const lease = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })

    // Forced CoW cloning produces independent files, never hardlink aliases.
    const templateFile = join(templateDir(fixture.pool, fixture.dir), 'seed.txt')
    const slotFile = join(lease.path, 'seed.txt')
    const templateStat = await stat(templateFile)
    const slotStat = await stat(slotFile)
    expect(slotStat.ino).not.toBe(templateStat.ino)
    await writeFile(slotFile, 'slot\n')
    expect(readFileText(templateFile)).toBe('seed\n')

    expect(existsSync(templateDir(fixture.pool, fixture.dir))).toBe(true)
  })

  it.runIf(cloneSupported)('reuses the persistent template and refreshes it to the new target', async () => {
    const fixture = await makeFixture()
    const first = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })
    fixture.run(['commit', '-q', '--allow-empty', '-m', 'second'])
    await writeFile(join(fixture.dir, 'second.txt'), 'second\n')
    fixture.run(['add', '.'])
    fixture.run(['commit', '-qm', 'add second'])

    const second = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })

    expect(readFileText(join(second.path, 'second.txt'))).toBe('second\n')
    // The first slot is untouched by the template refresh.
    expect(existsSync(join(first.path, 'second.txt'))).toBe(false)
    const head = fixture.runIn(templateDir(fixture.pool, fixture.dir), ['rev-parse', '--short', 'HEAD'])
    expect(head.trim()).toBe(fixture.run(['rev-parse', '--short', 'master']).trim())
    await expectCleanWorktree(fixture.git, second.path)
  })

  it.runIf(cloneSupported && process.platform !== 'win32')('runs post-checkout once per new slot, never in the hidden template', async () => {
    const fixture = await makeFixture()
    const hookLog = join(fixture.dir, '.git', 'post-checkout.log')
    const hook = join(fixture.dir, '.git', 'hooks', 'post-checkout')
    await writeFile(hook, `#!/bin/sh\nprintf '%s\\n' "$PWD" >> ${JSON.stringify(hookLog)}\n`)
    await chmod(hook, 0o755)

    const first = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })
    await writeFile(join(fixture.dir, 'second.txt'), 'second\n')
    fixture.run(['add', '.'])
    fixture.run(['commit', '-qm', 'second'])
    const second = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })

    expect(readFileText(hookLog).trim().split('\n')).toEqual([
      realpathSync(first.path),
      realpathSync(second.path),
    ])
  })

  it.runIf(cloneSupported && process.platform !== 'win32')('does not retry a failing post-checkout hook through plain cutting', async () => {
    const fixture = await makeFixture()
    const hookLog = join(fixture.dir, '.git', 'post-checkout.log')
    const hook = join(fixture.dir, '.git', 'hooks', 'post-checkout')
    await writeFile(hook, `#!/bin/sh\nprintf '%s\\n' "$PWD" >> ${JSON.stringify(hookLog)}\nexit 7\n`)
    await chmod(hook, 0o755)

    await expect(acquireWorktree(
      fixture.git,
      fixture.dir,
      { root: fixture.pool },
      { noFetch: true },
    )).rejects.toThrow(/git hook failed/)

    const calls = readFileText(hookLog).trim().split('\n')
    expect(calls).toHaveLength(1)
    expect(calls[0]).not.toBe(realpathSync(templateDir(fixture.pool, fixture.dir)))
  })

  it.runIf(cloneSupported)('warms worktreeCoWShare ignored dirs into every new slot', async () => {
    const fixture = await makeFixture()
    await writeFile(join(fixture.dir, '.gitignore'), 'cache/\nnested/\n')
    await mkdir(join(fixture.dir, 'cache'), { recursive: true })
    await writeFile(join(fixture.dir, 'cache', 'warm.txt'), 'warm\n')
    await mkdir(join(fixture.dir, 'nested', 'inner'), { recursive: true })
    await writeFile(join(fixture.dir, 'nested', 'inner', 'deep.txt'), 'deep\n')
    fixture.run(['add', '.'])
    fixture.run(['commit', '-qm', 'ignore cache'])
    const outside = join(fixture.pool, 'outside-cache')
    await mkdir(join(outside, 'cache'), { recursive: true })
    await writeFile(join(outside, 'cache', 'sentinel.txt'), 'outside\n')
    await symlink(outside, join(fixture.dir, 'linked'))

    const lease = await acquireWorktree(fixture.git, fixture.dir, {
      root: fixture.pool,
      worktreeCoWShare: ['cache', 'nested/inner', 'linked/cache'],
    }, { noFetch: true })

    expect(readFileText(join(lease.path, 'cache', 'warm.txt'))).toBe('warm\n')
    expect(readFileText(join(lease.path, 'nested', 'inner', 'deep.txt'))).toBe('deep\n')
    await expectCleanWorktree(fixture.git, lease.path)
    expect(existsSync(join(lease.path, 'linked'))).toBe(false)
    expect(readFileText(join(outside, 'cache', 'sentinel.txt'))).toBe('outside\n')
  })

  it('rejects unsafe CoW share settings before cutting a slot', async () => {
    const fixture = await makeFixture()
    await expect(acquireWorktree(fixture.git, fixture.dir, {
      root: fixture.pool,
      worktreeCoWShare: ['../outside'],
    }, { noFetch: true })).rejects.toMatchObject({ code: 'InvalidSettings' })
    await expect(acquireWorktree(fixture.git, fixture.dir, {
      root: fixture.pool,
      worktreeCoWWarmIntervalMs: -1,
    }, { noFetch: true })).rejects.toMatchObject({ code: 'InvalidSettings' })
  })

  it.runIf(cloneSupported)('cuts named branches — new and pre-existing — through the clone path', async () => {
    const fixture = await makeFixture()
    fixture.run(['branch', 'pre-existing'])

    const newBranch = await acquireWorktree(fixture.git, fixture.dir, {
      root: fixture.pool,
    }, { noFetch: true, branch: 'feat/new' })
    expect(fixture.runIn(newBranch.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feat/new')

    const existingBranch = await acquireWorktree(fixture.git, fixture.dir, {
      root: fixture.pool,
    }, { noFetch: true, branch: 'pre-existing' })
    expect(fixture.runIn(existingBranch.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('pre-existing')
    expect(fixture.runIn(existingBranch.path, ['rev-parse', 'HEAD']).trim())
      .toBe(fixture.run(['rev-parse', 'master']).trim())
    await expectCleanWorktree(fixture.git, existingBranch.path)
  })

  it.runIf(cloneSupported)('does not propagate uncommitted repoRoot changes into the template', async () => {
    const fixture = await makeFixture()
    await writeFile(join(fixture.dir, 'seed.txt'), 'DIRTY\n')

    const lease = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })

    expect(readFileText(join(lease.path, 'seed.txt'))).toBe('seed\n')
    await expectCleanWorktree(fixture.git, lease.path)
    expect(readFileText(join(fixture.dir, 'seed.txt'))).toBe('DIRTY\n')
  })

  it('falls back to plain cutting with worktreeCoW off', async () => {
    const fixture = await makeFixture()
    const lease = await acquireWorktree(fixture.git, fixture.dir, {
      root: fixture.pool,
      worktreeCoW: 'off',
    }, { noFetch: true })
    await expectCleanWorktree(fixture.git, lease.path)
    expect(existsSync(templateDir(fixture.pool, fixture.dir))).toBe(false)
  })

  it('falls back to plain cutting with DSH_WORKTREE_COW=0', async () => {
    const fixture = await makeFixture()
    process.env.DSH_WORKTREE_COW = '0'
    try {
      const lease = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })
      await expectCleanWorktree(fixture.git, lease.path)
      expect(existsSync(templateDir(fixture.pool, fixture.dir))).toBe(false)
    } finally {
      delete process.env.DSH_WORKTREE_COW
    }
  })

  it.runIf(cloneSupported)('falls back to plain cutting for submodule repositories', async () => {
    const fixture = await makeFixture()
    const sub = realpathSync(await mkdtemp(join(tmpdir(), 'dsh-cow-sub-')))
    cleanups.unshift(async () => {
      rmSync(sub, { recursive: true, force: true })
    })
    gitRun(sub, ['init', '-q', '-b', 'master'])
    gitRun(sub, ['config', 'user.email', 'test@example.com'])
    gitRun(sub, ['config', 'user.name', 'Test User'])
    await writeFile(join(sub, 'sub.txt'), 'sub\n')
    gitRun(sub, ['add', '.'])
    gitRun(sub, ['commit', '-qm', 'init'])
    fixture.run(['-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'vendor/sub'])
    fixture.run(['commit', '-qm', 'add submodule'])

    const lease = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })

    await expectCleanWorktree(fixture.git, lease.path)
    expect(existsSync(templateDir(fixture.pool, fixture.dir))).toBe(false)
  })

  it.runIf(cloneSupported)('destroy and list never administer the template', async () => {
    const fixture = await makeFixture()
    const lease = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })
    await destroyWorktree(fixture.git, fixture.dir, {
      path: lease.path,
      yes: true,
      includeLeased: true,
      settings: { root: fixture.pool },
    })

    expect(existsSync(templateDir(fixture.pool, fixture.dir))).toBe(true)
    const listed = await listWorktrees(fixture.git, fixture.dir, { settings: { root: fixture.pool } })
    expect(listed).toHaveLength(0)
  })

  it.runIf(cloneSupported)('released slots park and re-lease normally alongside the template', async () => {
    const fixture = await makeFixture()
    const lease = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })
    const released = await releaseWorktree(fixture.git, fixture.dir, {
      path: lease.path,
      leaseId: lease.leaseId,
    })
    expect(released.released).toBe(true)
    const again = await acquireWorktree(fixture.git, fixture.dir, { root: fixture.pool }, { noFetch: true })
    expect(again.path).toBe(lease.path)
    await expectCleanWorktree(fixture.git, again.path)
  })
})

function readFileText(path: string): string {
  return readFileSync(path, 'utf8')
}
