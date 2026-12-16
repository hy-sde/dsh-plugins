/**
 * The read surface the commit / review tools consult: every read (repository
 * check, changed files, status counts, numstat, diff text, branch) resolves
 * through the host `ctx.git` service, and mutation inputs — `stageHunks` raw
 * diffs, `commit` trees — stay on the same service. The facade deliberately
 * has no add/commit/apply.
 *
 * The facade is created once per tool execution, so a call's read surfaces
 * share one binding to the working directory and abort signal.
 * @module @hy-sde-org/dsh-tool-git/reads
 */

import type { Context } from '@deepseek-ai/cordis'
import type { GitService, GitStatusSummary, NumstatEntry } from '@hy-sde-org/dsh-git'

/** Range selectors shared by the read surfaces (mirrors `git` diff options). */
export interface ReadRange {
  /** True for index→HEAD when `base`/`head` are unset. */
  cached?: boolean
  /** Base revision; head omitted → base→worktree. */
  base?: string
  /** Head revision (only with `base`). */
  head?: string
}

/** The read-only git surface the commit/review tools consume. */
export interface ReadSurface {
  /** Whether `cwd` is inside a git working tree. */
  isRepo(): Promise<boolean>
  /** Changed file names (destination path for renames). */
  changedFiles(options?: ReadRange): Promise<string[]>
  /** Staged/unstaged/untracked status counts. */
  status(): Promise<GitStatusSummary>
  /** Parsed numstat entries (binary rows carry `-` counts). */
  numstat(options?: ReadRange): Promise<NumstatEntry[]>
  /** Current branch name, or undefined when detached. */
  branch(): Promise<string | undefined>
  /** Raw git-compatible unified diff text for one range. */
  diffText(options?: ReadRange): Promise<string>
}

/** Backend over `ctx.git` (TS/git-CLI). */
class GitBackendReads implements ReadSurface {
  constructor(
    private readonly git: GitService,
    private readonly cwd: string,
    private readonly signal: AbortSignal | undefined,
  ) {}

  async isRepo(): Promise<boolean> {
    return this.git.isRepo(this.cwd, this.signal)
  }

  async changedFiles(options: ReadRange = {}): Promise<string[]> {
    const all: Record<string, unknown> = { ...options }
    if (this.signal !== undefined) all.signal = this.signal
    return this.git.diff.changedFiles(
      this.cwd,
      all,
    )
  }

  async status(): Promise<GitStatusSummary> {
    return this.git.status(this.cwd, this.signal)
  }

  async numstat(options: ReadRange = {}): Promise<NumstatEntry[]> {
    const all: { cached?: boolean; signal?: AbortSignal } = { ...options }
    if (this.signal !== undefined) all.signal = this.signal
    return this.git.diff.numstat(this.cwd, all)
  }

  async branch(): Promise<string | undefined> {
    return this.git.branch(this.cwd, this.signal)
  }

  async diffText(options: ReadRange = {}): Promise<string> {
    return this.git.diffText(this.cwd, { ...options, binary: true }, this.signal)
  }
}

/**
 * Open the read facade for one tool execution.
 * @param ctx - the agent-plane plugin context (injects `git`).
 * @param cwd - working directory inside the repository under review.
 * @param signal - optional abort, forwarded to every read.
 * @returns a read facade bound to `ctx.git`, `cwd` and the abort signal.
 */
export function openReads(
  ctx: Context,
  cwd: string,
  signal: AbortSignal | undefined,
): ReadSurface {
  return new GitBackendReads(ctx.git, cwd, signal)
}
