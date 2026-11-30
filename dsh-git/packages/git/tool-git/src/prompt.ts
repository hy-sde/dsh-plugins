/**
 * Static system-prompt section for the git tools: a compact contract card for
 * `commit`, `commit_apply`, and `review` so the model uses the split flow
 * correctly and never invents coverage the tools will reject.
 * @module @hy-sde-org/dsh-tool-git/prompt
 */

import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'

/** Plugin configuration contributed by the prompt section. */
export interface GitPromptConfig {
  /** Disable the prompt section entirely (default false). */
  enabled?: boolean
}

const SECTION_NAME = 'git:tools'
const SECTION_ORDER = 118

const TEXT = [
  'Agentic git (port of omp): `commit` analyzes the staged/working tree and returns ground truth (per-file numstat, bounded diff, lock-file hints, a suggested plan skeleton); `commit_apply` executes a `SplitCommitPlan` you author (types/scopes/summaries/dependencies) with validation — every staged file planned exactly once, lock files placed automatically, hunks validated, dependency order topological, cycles rejected before anything is written, and `push: true` pushes the current branch to `origin` recording upstream (`--set-upstream`) — which needs a named-branch HEAD (`worktree acquire --branch`), since detached HEAD is refused with guidance; `review` fans out read-only reviewer subagents over worktree/staged/commit-range diffs and returns P0–P3 findings plus a ship/reject verdict.',
  '`worktree` manages isolated per-task git worktrees with durable leases (restart-proof, treehouse model): `acquire` returns a `path` + `leaseId` (pass `branch` to cut a named-branch HEAD for `commit_apply --push`/PRs), work inside `path` like any checkout, then `release` it — dirty slots are refused unless `force`; `list` shows pool status, `prune`/`destroy` are dry-runs unless `yes` and never touch leased or dirty work automatically; `merge-plan` is a READ-ONLY preview that computes per-lane ahead/behind + touched files + overlaps + merge-tree conflicts across the pool cut-branches vs a base branch (default: configured/inferred default), orders conflict-free lanes first to minimize successive conflicts, skips already-merged lanes, and returns ready-to-paste commands it never executes itself. On clone-capable filesystems (APFS clonefile, Linux reflink) new slots are cut as CoW clones of a persistent template, so identical files share disk blocks until first write; the Git service setting `worktrees.worktreeCoWShare` warms gitignored dirs (e.g. node_modules) into every new slot, and `worktrees.worktreeCoW: \'off\'` forces plain cutting. For one task per worktree, pass the lease `path` as the `subagent` tool\'s `workspace` argument, then `release` after the child settles.',
  'Never administer a worktree slot you do not own: the pool is shared infrastructure and every task lane shares it. Only the lease holder releases or destroys its own path; do not prune, destroy, or reassign slots owned by another task \u2014 destroy/release a sibling slot is administration of shared state, not an edit outside your directory, and it destroys another worker\'s live work.',
  'Flow: `commit` → author the plan → `commit_apply` (dryRun first for exact messages). commit/commit_apply never lose changes: failures unstage rather than drop.',
].join('\n')

/**
 * Build the git-tools prompt section.
 * @param config - section configuration.
 * @returns the {@link PromptSection} to register.
 */
export function buildGitPromptSection(config: GitPromptConfig = {}): PromptSection {
  return {
    name: SECTION_NAME,
    order: SECTION_ORDER,
    text: config.enabled === false ? '' : TEXT,
  }
}
