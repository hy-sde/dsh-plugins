/**
 * Copy-on-write (CoW) slot cutting for the worktree pool — a TypeScript port
 * of the git-cow technique (gabrielkoerich/git-cow): instead of materializing
 * every file with a fresh `git worktree add` checkout, a persistent template
 * checkout is kept beside the pool slots and new slots are populated through
 * platform-native forced filesystem clone operations. Identical files share
 * disk blocks until first write; clones are true copies — writing one side
 * never touches the other — unlike hardlinks.
 *
 * The template is an ordinary detached git worktree of the same repository
 * (visible to `git worktree list`, invisible to the pool state file, so
 * list/prune/destroy never administer it). Slot population mirrors git-cow's
 * populate: `worktree add --no-checkout`, clone every template top-level
 * entry, transplant the template index, then `reset --hard <target>` so git
 * rewrites only files differing from the target commit. Every helper is
 * opportunistic: callers fall back to a plain `git worktree add` whenever a
 * probe fails or a step throws.
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFile, lstat, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { promisify } from 'node:util'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import type { GitService } from './service.ts'

const execFileP = promisify(execFile)

const WARM_STAMP_SUFFIX = '.warmed'
/** Marker written when a template build (incl. its junk purge) completed. */
const COMPLETE_SUFFIX = '.complete'
const PROBE_PREFIX = '.dsh-cow-probe-'

/* ── git plumbing ──────────────────────────────────────────────────────── */

/** Run a git command without throwing on a non-zero exit. */
async function gitMaybe(
  git: GitService,
  argv: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const run = await git.run(argv, { cwd, signal })
  return { ok: run.exitCode === 0, stdout: run.stdout, stderr: run.stderr }
}

/** Run a git command via the service, throwing on a non-zero exit. */
async function gitChecked(
  git: GitService,
  argv: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const run = await git.run(argv, { cwd, signal })
  if (run.exitCode !== 0) {
    throw new Error(`git ${argv[0] ?? ''} failed (exit ${run.exitCode}): ${run.stderr.trim()}`)
  }
  return run.stdout
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/* ── clone primitives ──────────────────────────────────────────────────── */

/**
 * Clone `src` (a file or directory) into `dstDir`, producing
 * `dstDir/basename(src)`. Platform-specific options require filesystem-level
 * cloning instead of silently materializing a full copy. The operation
 * observes cancellation before and after the recursive copy.
 * @param src - file or directory to clone.
 * @param dstDir - existing destination directory.
 * @param signal - optional caller cancellation.
 */
async function cloneInto(src: string, dstDir: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (process.platform === 'darwin') {
    await execFileP('cp', ['-cR', src, dstDir], { signal })
  } else if (process.platform === 'linux') {
    await execFileP('cp', ['-a', '--reflink=always', src, dstDir], { signal })
  } else {
    throw new Error(`filesystem cloning is unsupported on ${process.platform}`)
  }
  signal?.throwIfAborted()
}

/**
 * Test whether filesystem-level cloning works from `srcDir` into `dstDir`.
 * @param srcDir - source directory; created when missing and receives one temporary file.
 * @param dstDir - destination directory; created when missing.
 * @param signal - optional caller cancellation.
 * @returns whether a forced CoW clone completed.
 */
export async function canClone(srcDir: string, dstDir: string, signal?: AbortSignal): Promise<boolean> {
  return probeClone(srcDir, dstDir, signal)
}

/**
 * Best-effort git call for cleanup paths: `gitMaybe` propagates
 * GitCommandError (notably when the signal is already aborted), and a cleanup
 * that throws mid-way would leave the half-built artifact on disk.
 */
async function gitQuiet(git: GitService, argv: string[], cwd: string, signal?: AbortSignal): Promise<void> {
  try {
    await git.run(argv, { cwd, signal })
  } catch {
    // Swallowed deliberately: cleanup must never mask the original failure.
  }
}

async function probeClone(srcDir: string, dstDir: string, signal?: AbortSignal): Promise<boolean> {
  try {
    signal?.throwIfAborted()
    // Both sides are created on demand: callers probe before the template
    // hierarchy exists (e.g. srcDir = <poolRoot>/.template on first cut).
    await mkdir(srcDir, { recursive: true })
    await mkdir(dstDir, { recursive: true })
    const name = `${PROBE_PREFIX}${process.pid}-${randomBytes(8).toString('hex')}`
    const src = join(srcDir, name)
    // A fresh destination subdirectory keeps the probe valid even when
    // srcDir === dstDir (copying a file onto itself is invalid).
    const dst = join(dstDir, `${name}-dst`)
    try {
      await mkdir(dst)
      await writeFile(src, 'dsh worktree cow probe', { flag: 'wx', mode: 0o600 })
      await cloneInto(src, dst, signal)
      return await exists(join(dst, name))
    } finally {
      await rm(src, { force: true }).catch(() => {})
      await rm(dst, { recursive: true, force: true }).catch(() => {})
    }
  } catch {
    return false
  }
}

/* ── template lifecycle ────────────────────────────────────────────────── */

export interface RefreshTemplateOptions {
  /**
   * Gitignored directory names (relative to the repository root) to warm into
   * the template — every CoW-cut slot then starts with a clone of them (e.g.
   * dependency caches). Tracked or non-ignored names are skipped.
   */
  share?: readonly string[]
  /** Minimum ms between refreshes of warmed shared directories. */
  warmIntervalMs: number
  /** Maximum wait for another process refreshing the same template. */
  lockWaitMs: number
  signal?: AbortSignal
}

/**
 * Bring the persistent template checkout up to `target`, creating it when
 * missing. The fast path clones the primary checkout's files into a
 * `--no-checkout` worktree shell and lets `reset --hard` materialize only the
 * difference; any failure falls back to a plain template materialization.
 * @param git - git command service.
 * @param repoRoot - canonical primary checkout.
 * @param template - persistent detached template path.
 * @param target - commit-ish the template must represent.
 * @param options - warm paths, lock wait, and cancellation.
 */
export async function refreshTemplate(
  git: GitService,
  repoRoot: string,
  template: string,
  target: string,
  options: RefreshTemplateOptions,
): Promise<void> {
  const { signal } = options
  await mkdir(dirname(template), { recursive: true })
  const lockPath = join(dirname(template), `.${basename(template)}.lock`)
  await withFileLock(lockPath, async () => {
    // The caller's lock budget also bounds direct concurrent template
    // refreshes; normal acquisition already holds the pool-state lock.
    if (await exists(join(template, '.git')) && await exists(templateCompletePath(template))) {
      // Reset moves the detached template without firing the repository's
      // post-checkout hook; only the final user-visible slot runs that hook.
      await gitChecked(git, ['reset', '--hard', '-q', target], template, signal)
      // Untracked non-ignored files must not leak into every later slot.
      await gitChecked(git, ['clean', '-fdq'], template, signal)
    } else {
      await createTemplate(git, repoRoot, template, target, signal)
    }
    await warmTemplate(git, repoRoot, template, options.share ?? [], options.warmIntervalMs, signal)
  }, { waitMs: options.lockWaitMs, ...signal !== undefined ? { signal } : {} })
}

/** Create the template from scratch: CoW clone when possible, plain otherwise. */
async function createTemplate(
  git: GitService,
  repoRoot: string,
  template: string,
  target: string,
  signal?: AbortSignal,
): Promise<void> {
  // A rebuilt template loses the warmed shares of its predecessor: drop the
  // freshness stamp too, or a later cut could skip the configured refresh.
  await rm(warmStampPath(template), { force: true })
  // Drop any stale completion marker: until this rebuild finishes its junk
  // purge, the template must not be treated as refreshable.
  await rm(templateCompletePath(template), { force: true })
  await rm(template, { recursive: true, force: true })
  let built = false
  if (await canClone(repoRoot, dirname(template), signal)) {
    try {
      await gitChecked(git, ['worktree', 'add', '--no-checkout', '--detach', template, target], repoRoot, signal)
      // Clone the primary checkout's top-level entries (hidden files included;
      // -z keeps names raw regardless of core.quotePath). The recursive scan
      // rejects gitlinks ANYWHERE in the tree (embedded repositories, with or
      // without .gitmodules): cloning one would embed the whole nested
      // repository where a plain checkout leaves an empty directory, diverging
      // slot status.
      const entries = (await gitChecked(git, ['ls-tree', '-z', '-r', 'HEAD'], repoRoot, signal))
        .split('\0')
        .filter(entry => entry.length > 0)
      const names = new Set<string>()
      for (const entry of entries) {
        const tab = entry.indexOf('\t')
        if (tab < 0) continue
        const meta = entry.slice(0, tab).split(' ')
        const path = entry.slice(tab + 1)
        if (meta[1] === 'commit') throw new Error(`embedded repository at ${path}`)
        names.add(path.includes('/') ? path.slice(0, path.indexOf('/')) : path)
      }
      for (const name of names) {
        await cloneInto(join(repoRoot, name), template, signal)
      }
      await transplantIndex(git, repoRoot, template, signal)
      await gitMaybe(git, ['update-index', '-q', '--refresh'], template, signal)
      await gitChecked(git, ['reset', '--hard', '-q'], template, signal)
      // The wholesale clone carries untracked/ignored nested junk (node_modules,
      // caches) into the template; this purge is what keeps it out of every
      // slot. It must not be swallowable: failure discards the half-built
      // template and takes the plain-add fallback below.
      await gitChecked(git, ['clean', '-fdxq'], template, signal)
      built = true
    } catch {
      // A half-built template is worse than a plain one: discard and retry.
      // Cleanup is best effort — an aborted signal makes git calls throw, and
      // the filesystem removal must still happen or every later refresh keeps
      // tripping over the broken template.
      await gitQuiet(git, ['worktree', 'remove', '--force', template], repoRoot, signal)
      await rm(template, { recursive: true, force: true })
    }
  }
  if (!built) {
    // Materialize through reset so the hidden template never fires checkout
    // hooks; populateCowWorktree runs the hook once in the final slot.
    await gitChecked(git, ['worktree', 'add', '--no-checkout', '--detach', template, target], repoRoot, signal)
    await gitChecked(git, ['reset', '--hard', '-q', target], template, signal)
  }
  // Both build paths end here: mark the template complete so refreshTemplate
  // refreshes instead of rebuilding. A silent marker-write failure only costs
  // a rebuild on the next acquire (safe direction). The marker also covers a
  // hard death mid-creation: the template exists but the purge never ran.
  await writeFile(templateCompletePath(template), new Date().toISOString()).catch(() => {})
}

/**
 * Copy the source checkout's index into the target's git dir (best effort):
 * the transplant gives git valid stat cache for cloned files so the follow-up
 * reset only touches genuine differences. A missing/unreadable index merely
 * costs a content re-compare.
 */
async function transplantIndex(
  git: GitService,
  srcRoot: string,
  dstRoot: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const srcGit = (await gitChecked(git, ['rev-parse', '--absolute-git-dir'], srcRoot, signal)).trim()
    const dstGit = (await gitChecked(git, ['rev-parse', '--absolute-git-dir'], dstRoot, signal)).trim()
    await copyFile(join(srcGit, 'index'), join(dstGit, 'index'))
  } catch {
    // Best effort: git rebuilds stat information on the next refresh/reset.
  }
}

/**
 * Clone shared gitignored directories (dependency caches, build outputs) into
 * the template so every CoW-cut slot starts with them. Opportunistic: missing
 * dirs, tracked dirs, and clone failures are skipped; a freshness stamp uses
 * the configured interval to bound repeated work.
 */
function warmStampPath(template: string): string {
  return join(dirname(template), `.${basename(template)}${WARM_STAMP_SUFFIX}`)
}

function templateCompletePath(template: string): string {
  return join(dirname(template), `.${basename(template)}${COMPLETE_SUFFIX}`)
}

/**
 * Normalize and validate a configured repository-relative CoW share path.
 * @param path - configured directory path.
 * @returns a normalized platform-relative path without trailing separators.
 */
export function normalizeCowSharePath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const segments = trimmed.split(/[\\/]/)
  if (
    trimmed.length === 0
    || isAbsolute(trimmed)
    || segments.some(segment => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    throw new TypeError(`worktreeCoWShare path must be a non-empty repository-relative directory: ${JSON.stringify(path)}`)
  }
  return segments.join(sep)
}

async function isDirectoryWithoutSymlinks(root: string, name: string): Promise<boolean> {
  let current = root
  const segments = name.split(sep)
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment)
    const info = await lstat(current).catch(() => undefined)
    if (info === undefined || info.isSymbolicLink()) return false
    if (index < segments.length - 1 && !info.isDirectory()) return false
    if (index === segments.length - 1) return info.isDirectory()
  }
  return false
}

async function hasSymlinkComponent(root: string, name: string): Promise<boolean> {
  let current = root
  for (const segment of name.split(sep)) {
    current = join(current, segment)
    const info = await lstat(current).catch(() => undefined)
    if (info === undefined) return false
    if (info.isSymbolicLink() || !info.isDirectory()) return true
  }
  return false
}

async function warmTemplate(
  git: GitService,
  repoRoot: string,
  template: string,
  share: readonly string[],
  warmIntervalMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (share.length === 0) return
  const stampPath = warmStampPath(template)
  const stamp = await stat(stampPath).catch(() => undefined)
  if (stamp !== undefined && Date.now() - stamp.mtimeMs < warmIntervalMs) return
  let warmed = 0
  for (const raw of share) {
    const name = normalizeCowSharePath(raw)
    const src = join(repoRoot, name)
    // Reject a symlink in any component: cloning through one could read from
    // outside the primary checkout, while replacing the corresponding
    // template path could remove content outside the template.
    if (!(await isDirectoryWithoutSymlinks(repoRoot, name))) continue
    if (await hasSymlinkComponent(template, name)) continue
    // Only ignored dirs are template-managed: a tracked dir cloned in would
    // show up as modified in every slot. The rules that matter are the
    // TARGET COMMIT's (what the template and its slots inherit), not the
    // primary checkout's working-tree rules, so the check runs in the template.
    // The trailing slash makes directory-only patterns ('cache/') match even
    // though the dir does not exist inside the template yet.
    if (!(await gitMaybe(git, ['check-ignore', '-q', `${name}/`], template, signal)).ok) continue
    const staging = join(dirname(template), `.${basename(template)}.warm-${randomBytes(4).toString('hex')}`)
    try {
      await mkdir(staging, { recursive: true })
      await cloneInto(src, staging, signal)
      await rm(join(template, name), { recursive: true, force: true })
      // Nested share names (e.g. 'node_modules/.cache') may target a parent
      // directory the template checkout never materialized; the clone lands at
      // staging/<basename(name)> per cloneInto's contract.
      await mkdir(dirname(join(template, name)), { recursive: true })
      await rename(join(staging, basename(name)), join(template, name))
      warmed += 1
    } catch {
      // Warming is opportunistic: skip dirs that cannot be cloned or replaced.
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }
  // Stamp freshness when anything actually landed: warmed shares must not be
  // re-cloned on every acquire while a later share keeps failing (the failed
  // one simply retries after the interval). A pass that skipped everything
  // (share dirs not installed yet) still leaves no stamp, so warming retries
  // on the next acquire rather than waiting for the configured interval.
  if (warmed > 0) {
    await writeFile(stampPath, new Date().toISOString()).catch(() => {})
  }
}

/* ── slot population ───────────────────────────────────────────────────── */

/** Marks a user checkout-hook failure that plain cutting cannot repair. */
export class CowPostCheckoutError extends Error {
  override readonly name = 'CowPostCheckoutError' as const
  override readonly cause: unknown

  constructor(cause: unknown) {
    super('post-checkout hook failed during CoW slot population', { cause })
    this.cause = cause
  }
}

export interface PopulateCowOptions {
  /**
   * Named branch to check out. When the branch already exists the caller
   * passes `branchCreated: false` and the follow-up `reset --hard <target>`
   * force-moves the ref, mirroring the plain path's semantics.
   */
  branch?: string
  /** True when `branch` is newly created by this add; cleanup deletes it on failure. */
  branchCreated?: boolean
  signal?: AbortSignal
}

/**
 * Populate a fresh slot by cloning a prepared template.
 * @param git - git command service.
 * @param repoRoot - canonical primary checkout.
 * @param template - prepared detached template.
 * @param path - new slot path.
 * @param target - commit-ish the slot must represent.
 * @param options - branch ownership and cancellation.
 */
export async function populateCowWorktree(
  git: GitService,
  repoRoot: string,
  template: string,
  path: string,
  target: string,
  options: PopulateCowOptions = {},
): Promise<void> {
  const { signal, branch } = options
  let registered = false
  try {
    if (branch !== undefined && options.branchCreated !== true) {
      await gitChecked(git, ['worktree', 'add', '--no-checkout', path, branch], repoRoot, signal)
      registered = true
    } else if (branch !== undefined) {
      await gitChecked(git, ['worktree', 'add', '--no-checkout', '-b', branch, path, target], repoRoot, signal)
      registered = true
    } else {
      await gitChecked(git, ['worktree', 'add', '--no-checkout', '--detach', path, target], repoRoot, signal)
      registered = true
    }
    for (const name of await readdir(template)) {
      if (name === '.git') continue
      await cloneInto(join(template, name), path, signal)
    }
    await transplantIndex(git, template, path, signal)
    await gitMaybe(git, ['update-index', '-q', '--refresh'], path, signal)
    await gitChecked(git, ['reset', '--hard', '-q', target], path, signal)
    // `--no-checkout` plus reset does not fire post-checkout. Run it once in
    // the final slot with the same zero old commit and branch flag as a fresh
    // `git worktree add`; a failing hook aborts acquisition as the plain path
    // does, while --ignore-missing keeps repositories without the hook cheap.
    const head = (await gitChecked(git, ['rev-parse', 'HEAD'], path, signal)).trim()
    try {
      await gitChecked(
        git,
        ['hook', 'run', '--ignore-missing', 'post-checkout', '--', '0'.repeat(head.length), head, '1'],
        path,
        signal,
      )
    } catch (error: unknown) {
      // A user hook failure is independent of the clone strategy; mark it so
      // the caller does not retry the hook through the plain fallback.
      throw new CowPostCheckoutError(error)
    }
  } catch (error: unknown) {
    // Only a half-cut slot this call registered is removed — wiping the path
    // when the add itself failed (e.g. the path already exists as unmanaged
    // content) would destroy data the plain fallback must surface loudly.
    // Cleanup git calls are best effort (an aborted signal makes them throw):
    // the rm must always run or the pool wedges on this path forever.
    if (registered) {
      await gitQuiet(git, ['worktree', 'remove', '--force', path], repoRoot, signal)
      await rm(path, { recursive: true, force: true }).catch(() => {})
    }
    // Only a branch the add itself created is deleted: when the add failed
    // before registering (e.g. a foreign actor created the same name in the
    // race window) the ref is not ours and must survive. An orphan ref from an
    // exotic mid-add failure is left in place — the next acquire with the same
    // name finds and reuses it via the caller's rev-parse.
    if (registered && options.branchCreated === true && branch !== undefined) {
      await gitQuiet(git, ['branch', '-D', branch], repoRoot, signal)
    }
    throw error
  }
}
