/**
 * The `worktree` tool: a model-facing pool of isolated git worktrees with
 * durable leases (firstmate port, milestone M2 of firstmate-worktree-scope.md).
 * One tool, five actions mirroring the treehouse CLI verb surface — `acquire`
 * (cut or reuse a slot and take a lease), `release` (conditional on the exact
 * lease id; parks the slot, refuses dirty unless `force`), `list` (live pool
 * status), `prune` (dry-run removal of idle slots; `yes` executes), and
 * `destroy` (dry-run unless `yes`, with explicit `includeLeased` /
 * `includeUnlanded` overrides for the irreversible cases).
 *
 * `acquire` also auto-sweeps the pool first unless the Git service's
 * `worktrees.autoPrune` setting is false: parked slots idle past the
 * configured TTL (default 7 days) are evicted after re-probing clean+merged,
 * and their merged pool-owned cut-branches are deleted (`git branch -d`); a
 * non-empty outcome rides back on the lease as `sweep` and is rendered under
 * it.
 *
 * New slots are CoW-cut by default: on clone-capable filesystems a persistent
 * template checkout (kept under `<poolRoot>/.template/`) is cloned into the
 * slot via APFS clonefile / Linux reflink, so identical files share disk
 * blocks until first write. Git-service worktree settings control CoW,
 * template sharing, and warm intervals.
 *
 * The engine — `@hy-sde-org/dsh-git/worktree` — holds every safety invariant;
 * this module is the thin model-facing surface: argument mapping, render, and
 * typed error surfacing (`[CODE]` prefixes on `WorktreeError`).
 * @module @hy-sde-org/dsh-tool-git/worktree
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { WorktreeError } from '@hy-sde-org/dsh-git/worktree'
import type {
  WorktreeLease,
  WorktreeStatus,
  WorktreePruneResult,
  WorktreeReleaseResult,
  WorktreeDestroyResult,
  WorktreeMergePlan,
} from '@hy-sde-org/dsh-git/worktree'
import { resolveCwd } from './commit.ts'

type WorktreeAction = 'acquire' | 'release' | 'list' | 'prune' | 'destroy' | 'merge-plan'


/** Tool arguments. Only the fields relevant to the chosen action are used. */
interface WorktreeArgs {
  action: WorktreeAction
  cwd?: string
  /** acquire: cut HEAD at a new named branch (supports commit_apply --push on the branch). */
  branch?: string
  /** acquire: cut from this branch instead of the configured/inferred default. */
  base?: string
  /** acquire: lease holder label (default `dsh`). */
  holder?: string
  /** acquire: skip the origin fetch. */
  noFetch?: boolean
  /** release: the leased worktree path (from the acquire result). */
  path?: string
  /** release: the exact lease id from the acquire result. */
  leaseId?: string
  /** release: discard uncommitted changes instead of refusing. */
  force?: boolean
  /** destroy: pool-relative slot name (or `path`). */
  name?: string
  /** prune/destroy: execute instead of previewing. */
  yes?: boolean
  /** destroy: permit destroying a slot that is still leased. */
  includeLeased?: boolean
  /** destroy: permit discarding dirty/unmerged work (irreversible). */
  includeUnlanded?: boolean
  /** prune: sweep every pool under the configured root, not just this repo's. */
  all?: boolean
  /** merge-plan: the base branch to merge into (default: pool/inferred default branch). */
  target?: string
  /** merge-plan: explicit branch list (default: all pool branches not merged into the target). */
  branches?: string[]
}

export interface WorktreeToolValue {
  action: WorktreeAction
  cwd: string
  lease?: WorktreeLease
  released?: WorktreeReleaseResult
  worktrees?: WorktreeStatus[]
  prune?: WorktreePruneResult
  destroyed?: WorktreeDestroyResult
  mergePlan?: WorktreeMergePlan
  warnings: string[]
}

const ACTIONS: readonly WorktreeAction[] = ['acquire', 'release', 'list', 'prune', 'destroy', 'merge-plan']

/**
 * Register the `worktree` tool.
 * @param ctx - agent-plane context (injects `tools`, `git`).
 */
export function applyWorktreeTool(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'worktree',
    description:
      'Manage isolated per-task git worktrees in a persistent pool with durable leases (firstmate/treehouse model). '
      + '`acquire` cuts a fresh slot (`--branch` for a named-branch HEAD — the path for commit_apply --push and PRs) '
      + 'or reuses a provably-idle one, returning `path` + `leaseId`; `release` returns the slot (refuses dirty unless `force`) '
      + 'is conditional on the exact lease id; `list` shows live pool status; `prune` removes only idle slots (dry-run '
      + 'without `yes`); `destroy` removes one slot (dry-run without `yes`, refuses leased/dirty unless the explicit flag). '
      + '`merge-plan` previews merging the pool cut-branches back into a base branch (READ-ONLY: rev-list/diff/merge-tree '
      + 'probes only, it never merges) — per-lane ahead/behind + touched files + overlaps + conflicts, a conflict-minimizing '
      + 'merge order, and ready-to-paste commands the caller executes itself. '
      + 'Before choosing a slot, `acquire` auto-sweeps parked slots idle past the TTL (default 7 days) and deletes their '
      + 'merged cut-branches (disable with the Git service `worktrees.autoPrune` setting); a non-empty sweep outcome returns on the lease as `sweep`. '
      + 'On clone-capable filesystems (APFS clonefile, Linux reflink) new slots are populated by cloning a persistent template '
      + 'checkout — identical files share disk blocks until first write (the Git service `worktrees.worktreeCoW` setting defaults '
      + 'to `\'auto\'`; `\'off\'` forces plain worktree add, and `worktrees.worktreeCoWShare` warms gitignored dirs like node_modules). '
      + 'Work at `lease.path` — it is a normal git worktree of the same repository; finish with release before shipping. '
      + 'Only ever administer slots you own: prune/destroy are shared-pool administration with live-work risk, so never touch another task\'s slot.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [...ACTIONS],
        description: 'acquire | release | list | prune | destroy | merge-plan.',
      },
      cwd: { type: 'string', description: 'Working directory; defaults to the session workspace.' },
      branch: { type: 'string', description: 'acquire only: cut HEAD at a new named branch (for commit_apply --push / PR flows).' },
      base: { type: 'string', description: 'acquire only: cut from this branch instead of the configured/inferred default.' },
      holder: { type: 'string', description: 'acquire only: lease holder label (default `dsh`).' },
      noFetch: { type: 'boolean', description: 'acquire only: skip the origin fetch.' },
      path: { type: 'string', description: 'release/destroy: the worktree path from the acquire result.' },
      leaseId: { type: 'string', description: 'release only: the exact lease id from the acquire result.' },
      force: { type: 'boolean', description: 'release only: discard uncommitted changes instead of refusing (git clean -fdqx).' },
      name: { type: 'string', description: 'destroy only: pool-relative slot name (alternative to path).' },
      yes: { type: 'boolean', description: 'prune/destroy only: execute instead of dry-running.' },
      includeLeased: { type: 'boolean', description: 'destroy only: allow destroying a slot that is still leased.' },
      includeUnlanded: { type: 'boolean', description: 'destroy only: allow discarding dirty/unmerged work (irreversible).' },
      target: { type: 'string', description: 'merge-plan only: the base branch to merge into (default: pool/inferred default branch).' },
      branches: { type: 'array', description: 'merge-plan only: explicit lane branches (default: all pool branches not merged into the target).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true, enum: [...ACTIONS] },
          cwd: { type: 'string', required: true },
          lease: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              leaseId: { type: 'string', required: true },
              leaseHolder: { type: 'string', required: true },
              leasedAt: { type: 'string', required: true },
              baseBranch: { type: 'string', required: true },
              branch: { type: 'string' },
              sweep: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  evicted: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        name: { type: 'string', required: true },
                        path: { type: 'string', required: true },
                        branch: { type: 'string' },
                      },
                    },
                  },
                  /* jscpd:ignore-start -- the sweep output schema repeats the name/path/reason item shape used by prune. */
                  skipped: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        name: { type: 'string', required: true },
                        path: { type: 'string', required: true },
                        reason: { type: 'string', required: true },
                      },
                    },
                  },
                  /* jscpd:ignore-end */
                  deletedBranches: { type: 'array', required: true, items: { type: 'string' } },
                  retainedBranches: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        branch: { type: 'string', required: true },
                        reason: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
          released: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              released: { type: 'boolean', required: true },
            },
          },
          worktrees: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                path: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: ['leased', 'idle', 'damaged'] },
                leased: { type: 'boolean', required: true },
                leaseId: { type: 'string' },
                leaseHolder: { type: 'string' },
                leasedAt: { type: 'string' },
                baseBranch: { type: 'string', required: true },
                branch: { type: 'string' },
                parkedAt: { type: 'string' },
                dirty: { type: 'boolean', required: true },
                merged: { type: 'boolean', required: true },
                exists: { type: 'boolean', required: true },
              },
            },
          },
          prune: {
            type: 'object',
            additionalProperties: false,
            properties: {
              candidates: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', required: true },
                    path: { type: 'string', required: true },
                    reason: { type: 'string', required: true },
                  },
                },
              },
              /* jscpd:ignore-start -- the prune output schema repeats the name/path/reason item shape for candidates and skipped. */
              skipped: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', required: true },
                    path: { type: 'string', required: true },
                    reason: { type: 'string', required: true },
                  },
                },
              },
              /* jscpd:ignore-end */
              removed: { type: 'array', required: true, items: { type: 'string' } },
            },
          },
          destroyed: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              removed: { type: 'boolean', required: true },
            },
          },
          mergePlan: {
            type: 'object',
            additionalProperties: false,
            properties: {
              target: { type: 'string', required: true },
              lanes: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    branch: { type: 'string', required: true },
                    ahead: { type: 'integer', required: true },
                    behind: { type: 'integer', required: true },
                    files: {
                      type: 'array',
                      required: true,
                      items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          added: { type: 'integer', required: true },
                          deleted: { type: 'integer', required: true },
                          path: { type: 'string', required: true },
                        },
                      },
                    },
                    overlaps: {
                      type: 'array',
                      required: true,
                      items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          branch: { type: 'string', required: true },
                          files: { type: 'array', required: true, items: { type: 'string' } },
                        },
                      },
                    },
                    conflicts: { type: 'array', required: true, items: { type: 'string' } },
                    merged: { type: 'boolean', required: true },
                  },
                },
              },
              skipped: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    branch: { type: 'string', required: true },
                    reason: { type: 'string', required: true },
                  },
                },
              },
              order: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    branch: { type: 'string', required: true },
                    conflicts: { type: 'array', required: true, items: { type: 'string' } },
                  },
                },
              },
              commands: { type: 'array', required: true, items: { type: 'string' } },
              warnings: { type: 'array', required: true, items: { type: 'string' } },
            },
          },
          warnings: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value: WorktreeToolValue) => [{
        type: 'text',
        text: renderWorktreeValue(value),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args: WorktreeArgs, exec: ToolExecution) {
      const cwd = resolveCwd(exec, args.cwd)
      const signal = exec.signal
      const warnings: string[] = []
      try {
        switch (args.action) {
          case 'acquire': {
            const lease = await ctx.git.worktrees.acquire(cwd, {
              ...args.branch !== undefined ? { branch: args.branch } : {},
              ...args.base !== undefined ? { base: args.base } : {},
              ...args.holder !== undefined ? { holder: args.holder } : {},
              ...args.noFetch === true ? { noFetch: true } : {},
              signal,
            })
            return { action: 'acquire', cwd, lease, warnings } satisfies WorktreeToolValue
          }
          case 'release': {
            const path = args.path
            const leaseId = args.leaseId
            if (path === undefined || leaseId === undefined) {
              throw new Error('worktree release requires path and leaseId (both from the acquire result)')
            }
            const released = await ctx.git.worktrees.release(cwd, { path, leaseId }, {
              ...args.force === true ? { force: true } : {},
              signal,
            })
            return { action: 'release', cwd, released, warnings } satisfies WorktreeToolValue
          }
          case 'list': {
            const worktrees = await ctx.git.worktrees.list(cwd, { signal })
            return { action: 'list', cwd, worktrees, warnings } satisfies WorktreeToolValue
          }
          case 'prune': {
            // Re-probe unleased slots before trusting the persisted phases:
            // a slot parked earlier but dirtied externally flips to damaged
            // here and is skipped, instead of being force-removed.
            const verified = await ctx.git.worktrees.verify(cwd, { signal })
            const probed = verified.filter(entry => entry.status !== 'leased')
            const damaged = probed.filter(entry => entry.status === 'damaged').length
            if (probed.length > 0) {
              warnings.push(`worktree: re-probed ${probed.length} unleased slot(s) before prune (${damaged} damaged)`)
            }
            const prune = await ctx.git.worktrees.prune(cwd, {
              ...args.yes === true ? { yes: true } : {},
              ...args.all === true ? { all: true } : {},
              signal,
            })
            return { action: 'prune', cwd, prune, warnings } satisfies WorktreeToolValue
          }
          case 'destroy': {
            if (args.path === undefined && args.name === undefined) {
              throw new Error('worktree destroy requires path or name')
            }
            const destroyed = await ctx.git.worktrees.destroy(cwd, {
              ...args.path !== undefined ? { path: args.path } : {},
              ...args.name !== undefined ? { name: args.name } : {},
              ...args.yes === true ? { yes: true } : {},
              ...args.includeLeased === true ? { includeLeased: true } : {},
              ...args.includeUnlanded === true ? { includeUnlanded: true } : {},
              signal,
            })
            return { action: 'destroy', cwd, destroyed, warnings } satisfies WorktreeToolValue
          }
          case 'merge-plan': {
            const mergePlan = await ctx.git.worktrees.mergePlan(cwd, {
              ...args.target !== undefined ? { base: args.target } : {},
              ...args.branches !== undefined ? { branches: args.branches } : {},
              signal,
            })
            return { action: 'merge-plan', cwd, mergePlan, warnings } satisfies WorktreeToolValue
          }
        }
      } catch (error: unknown) {
        if (error instanceof WorktreeError) {
          throw new Error(`worktree ${args.action} failed [${error.code}]: ${error.message}`)
        }
        throw error
      }
    },
  }))
}

function renderWorktreeValue(value: WorktreeToolValue): string {
  switch (value.action) {
    case 'acquire': {
      const lease = value.lease
      if (lease === undefined) return 'Acquire: no result.'
      const lines = [
        'Worktree lease acquired:',
        `  path: ${lease.path}`,
        `  leaseId: ${lease.leaseId}`,
        `  holder: ${lease.leaseHolder}`,
        `  base: ${lease.baseBranch}`,
        `  head: ${lease.branch ?? 'detached'}`,
      ]
      const sweep = lease.sweep
      if (sweep !== undefined) {
        for (const item of sweep.evicted) lines.push(`auto-swept (idle past TTL): ${item.path}`)
        for (const branch of sweep.deletedBranches) lines.push(`branch deleted (merged): ${branch}`)
        for (const item of sweep.retainedBranches) lines.push(`branch retained (${item.reason ?? 'unmerged'}): ${item.branch}`)
        for (const item of sweep.skipped) lines.push(`sweep skip (${item.reason}): ${item.path}`)
      }
      if (value.warnings.length > 0) lines.push(...value.warnings.map(warning => `warning: ${warning}`))
      return lines.join('\n')
    }
    case 'release': {
      const released = value.released
      if (released === undefined) return 'Release: no result.'
      const lines = [`Released ${released.path} — parked idle for reuse.`]
      if (value.warnings.length > 0) lines.push(...value.warnings.map(warning => `warning: ${warning}`))
      return lines.join('\n')
    }
    case 'list': {
      const items = value.worktrees ?? []
      if (items.length === 0) return 'No worktrees in the pool for this repository.'
      const lines = [`Worktree pool (${items.length}):`]
      for (const item of items) {
        // Leased slots are not probed (the owner mutates them), so their
        // dirty/merged booleans carry no live meaning — only parked/damaged
        // slots reflect recorded state.
        const probed = item.status !== 'leased'
        const detail = [
          `#${item.name}`,
          item.status,
          item.path,
          item.leaseHolder !== undefined ? `holder=${item.leaseHolder}` : undefined,
          item.branch !== undefined ? `branch=${item.branch}` : 'detached',
          probed && item.dirty ? 'DIRTY' : undefined,
          probed ? (item.merged ? 'merged' : 'unmerged') : undefined,
        ].filter(part => part !== undefined).join(' ')
        lines.push(`  ${detail}`)
      }
      return lines.join('\n')
    }
    case 'prune': {
      const prune = value.prune
      if (prune === undefined) return 'Nothing to prune.'
      const lines: string[] = []
      for (const item of prune.candidates) {
        lines.push(`prunable: ${item.path}`)
      }
      for (const item of prune.skipped) {
        lines.push(`skip (${item.reason}): ${item.path}`)
      }
      for (const path of prune.removed) {
        lines.push(`removed: ${path}`)
      }
      if (lines.length === 0) lines.push('Nothing to prune.')
      if (prune.candidates.length > 0 && prune.removed.length === 0) {
        lines.push('(dry run — pass yes to remove the prunable slots)')
      }
      return lines.join('\n')
    }
    case 'destroy': {
      const destroyed = value.destroyed
      if (destroyed === undefined) return 'Destroy: no result.'
      if (destroyed.removed) return `Destroyed ${destroyed.path}.`
      return `Dry run: would destroy ${destroyed.path} (pass yes to execute).`
    }
    case 'merge-plan': {
      const plan = value.mergePlan
      if (plan === undefined) return 'Merge plan: no result.'
      const lines: string[] = [`Merge plan into ${plan.target}:`]
      for (const item of plan.skipped) {
        lines.push(`skip (${item.reason}): ${item.branch}`)
      }
      for (const lane of plan.lanes) {
        const detail = [
          `#${lane.branch}`,
          `+${lane.ahead}/-${lane.behind}`,
          `${lane.files.length} file(s)`,
          lane.conflicts.length > 0 ? `CONFLICTS: ${lane.conflicts.join(', ')}` : 'clean',
          lane.overlaps.length > 0 ? `overlaps: ${lane.overlaps.map(overlap => `${overlap.branch}(${overlap.files.length})`).join(', ')}` : undefined,
        ].filter(part => part !== undefined).join(' ')
        lines.push(`  ${detail}`)
      }
      if (plan.order.length > 0) {
        lines.push(`merge order: ${plan.order.map(item => item.branch).join(' → ')}`)
      }
      if (plan.commands.length > 0) {
        lines.push('suggested commands (the tool does NOT execute them):')
        for (const command of plan.commands) {
          lines.push(`  ${command}`)
        }
      }
      if (value.warnings.length > 0) lines.push(...value.warnings.map(warning => `warning: ${warning}`))
      return lines.join('\n')
    }
  }
}
