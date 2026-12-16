<!-- MIRROR-NOTE:START -->
> [!NOTE]
> 📦 This plugin lives in the [**dsh-plugins**](https://github.com/hy-sde/dsh-plugins) monorepo — file issues & pull requests there.
> npm: [`@hy-sde-org/dsh-orchestration-ledger`](https://www.npmjs.com/package/@hy-sde-org/dsh-orchestration-ledger)
<!-- MIRROR-NOTE:END -->

# dsh-orchestration-ledger — durable subagent wave ledger for DeepSeek Harness

A standalone public package: **`@hy-sde-org/dsh-orchestration-ledger`** — a
durable outcome ledger for ad-hoc (non-graph) subagent waves on DeepSeek
Harness. It installs the `ctx.orchestrationLedger` service, the `ledger`
model-facing tool, and the `orchestration:ledger` prompt section, recording
plan → execution → outcome for ordinary subagent delegation without requiring
the graph runtime.

| Identity | Value |
| --- | --- |
| Package | `@hy-sde-org/dsh-orchestration-ledger` |
| Plugin id | `hy-sde-orchestration-ledger` |
| Service | `ctx.orchestrationLedger` |
| Tool | `ledger` |
| Prompt section | `orchestration:ledger` |

> **Derived from the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) codebase** (MIT, Copyright (c) 2026 DeepSeek): adapted into a standalone `@hy-sde-org` package that mounts as one ordinary host row on the published harness seams (`sessions`, `tools`, `systemPrompt`). See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Why

Graph mode records multi-agent work durably, but an ordinary ad-hoc `subagent`
fan-out keeps its plan, child edges, merge, review verdict, and final outcome
only in the transcript. A host restart loses that history. This package gives
ad-hoc waves the same durable log-only session-event treatment: every mutation
appends an `orchestration/wave` event carrying the whole post-change wave
record, subagent lifecycle events add child edges automatically, and the
`ledger` tool records parent-authored plan/merge/review/complete steps.

## Prerequisites

- Node.js 22.19 or newer with npm and pnpm on `PATH`;
- a DeepSeek Harness installation matching the peer range:
  `@deepseek-ai/cordis` `~4.2.0`, `@deepseek-ai/dsh-session`,
  `@deepseek-ai/dsh-session-projection`, `@deepseek-ai/dsh-subagent`,
  `@deepseek-ai/dsh-system-prompt`, `@deepseek-ai/dsh-tools` `^0.3.0-rc.1`,
  and `@deepseek-ai/schemastery` `~3.20.0`.

## Quick start

### Route A — published npm package (recommended)

```bash
dsh plugin --profile web add @hy-sde-org/dsh-orchestration-ledger
```

### Route B — from source (validate this checkout or hack on the plugin)

```bash
git clone git@github.com:hy-sde/dsh-plugins.git
cd dsh-plugins/dsh-orchestration-ledger/packages/ledger
pnpm install
PACKAGE_TARBALL="$(pnpm pack | tail -n 1)"
dsh plugin --profile web add "$PWD/$PACKAGE_TARBALL"
cd ../../../..
```

### Verify the composed configuration

```bash
dsh web --dump-config
```

### Run

```bash
dsh web
```

### Uninstall

```bash
dsh plugin --profile web remove @hy-sde-org/dsh-orchestration-ledger
```

## What the bundle does

The `cordis.patch.yml` row inserts one host plugin:

- id: `hy-sde-orchestration-ledger`
- package: `@hy-sde-org/dsh-orchestration-ledger`

The plugin injects `sessions`, `tools`, and `systemPrompt`, registers the
`ledger` tool and `orchestration:ledger` prompt section, and observes the
published `subagent/start` / `subagent/end` events via `ctx.on` without
requiring a subagent service of its own. A deployment with no subagent row
simply records no automatic child edges. The row does not patch or replace any
shipped subagent or graph row; `hy-sde-` avoids loader-id collisions.

## Configuration

| Option | Default | Purpose |
| --- | --- | --- |
| `sessionId` | `main` | Session id wave records are written to when the caller does not name one. Use the parent session id in harness flows. |

Malformed configuration fails at load time with an actionable error.

See [packages/ledger/README.md](packages/ledger/README.md) for the full service
and tool reference, workflow, and known limitations.

## Compatibility

Node.js 22.19 or newer; DeepSeek Harness peers `@deepseek-ai/cordis ~4.2.0`
and the `^0.3.0-rc.1` packages listed above. The service implements the
`ctx.orchestrationLedger` contract over the session event map and tools
seam.

## Development

```bash
pnpm install
pnpm -r check
pnpm -r test
pnpm -r build
bash scripts/release-public.sh --check dsh-orchestration-ledger/packages/ledger
bash scripts/release-public.sh --publish dsh-orchestration-ledger/packages/ledger
```

## License and attribution

MIT. Derived from the DeepSeek Harness codebase; see [LICENSE](LICENSE) and
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
