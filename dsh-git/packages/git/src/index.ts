/**
 * Agentic git plumbing for the DeepSeek Harness: `ctx.git`, a host-plane git
 * CLI service with configured pooled-worktree operations that the commit,
 * review, and worktree tools in `@hy-sde-org/dsh-tool-git` resolve.
 *
 * Port of omp (oh-my-pi)'s git layer — see LICENSE. One service instance lives
 * in the base bundle and serves every Session; repository selection still
 * comes from each calling agent's cwd.
 * @module @hy-sde-org/dsh-git
 */

import { Context } from '@deepseek-ai/cordis'
import { GitService } from './service.ts'
import type { Config } from './service.ts'

export * from './types.ts'
export * from './service.ts'
export * from './diff.ts'
export * from './topo-sort.ts'
export * from './lock-files.ts'
export * from './trivial.ts'
export * from './commit-message.ts'
export * as vcs from './vcs.ts'
export * from './repo-lock.ts'
export * from './worktree.ts'
export * as conventional from './conventional/index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The git service: read/write git primitives over the subprocess seam. */
    git: GitService
  }
}

export { GitCommandError } from './service.ts'

/**
 * Register `ctx.git`. One host-plane instance owns shared worktree settings
 * and serves every Session.
 * @param ctx - the host or agent-plane context (needs the `subprocess` seam).
 * @param config - service configuration, including pooled-worktree settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  new GitService(ctx, config)
}

/** Cordis plugin name for loader diagnostics. */
export const name = 'git'

export default { name, apply }
