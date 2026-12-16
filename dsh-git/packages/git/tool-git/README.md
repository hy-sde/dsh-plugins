# @hy-sde-org/dsh-tool-git

Model-facing agentic git tools over the host `ctx.git` service:

- **`commit`** — analyze the current git changes and produce a
  conventional-commit split proposal (read-only; never edits the repo).
- **`commit_apply`** — execute a validated split-commit plan: hunk-aware
  staging, lock-file autoplacement, topological dependency order, cycle
  rejection before any write, atomic per-commit execution, `dryRun` preview.
  `--push` pushes the current named branch (upstream recorded) and is
  released only by a current `review --target staged` ship verdict.
- **`review`** — fan the diff out to parallel reviewer subagents, rank every
  finding P0–P3 with confidence, and aggregate a ship/reject verdict. Any
  assigned reviewer failure returns `reject`, so `ship` always represents
  complete fan-out. Under an active `review-gated` policy, staged-review calls
  are capped per repository HEAD and `ship` is terminal. A `staged` review
  records the verdict consumed by the `commit_apply --push` gate.
- **`worktree`** — `acquire` / `release` / `list` / `prune` / `destroy` /
  `merge-plan` over a persistent pool of isolated git worktrees with durable
  leases, persisted
  lifecycle phases, and automatic idle-slot sweeping. New slots use
  copy-on-write filesystem clones by default when APFS clonefile or Linux
  reflink support is available. The pool is shared infrastructure: never
  administer a slot you do not own — pruning or destroying a sibling slot
  destroys another task's live work.

Every `commit` analysis and `review` read (repository check, changed files,
status counts, numstat, diff text, branch) resolves through `ctx.git`.
Mutation inputs use the same service, so the write path is unchanged.

Plus the `git:tools` system-prompt section. Agent-plane: the package mounts
as a preset row (`inject` = tools, systemPrompt, git) and resolves the host
`git` service; it registers no service of its own.

## Worktree configuration

Pool configuration belongs to the host `@hy-sde-org/dsh-git` row under
`config.worktrees`; this tool has no pool settings. Available nested fields are
`root`, `baseBranch`, `fetchBeforeAcquire`, `lockWaitMs`, `maxSlots`,
`autoPrune`, `maxIdleMs`, `worktreeCoW`, `worktreeCoWShare`, and
`worktreeCoWWarmIntervalMs`. One host-owned configuration prevents tools and
orchestration from resolving different pools.

## Install & mount

```bash
dsh plugin --profile web add @hy-sde-org/dsh-git @hy-sde-org/dsh-tool-git
```

Copy `examples/agent-preset/` to `~/.dsh/.agent-presets/<id>/` and select it
in the Web UI preset picker. The preset row configures
`reviewProvider: spawn` and `maxReviewers: 4`.

## Development

```bash
pnpm install
pnpm run check   # tsc --noEmit
pnpm run build   # tsc -p tsconfig.build.json → dist/
pnpm run test    # vitest: commit/review/worktree/push-gate tests on real temp repos
```
