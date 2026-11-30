# @hy-sde-org/dsh-orchestration-ledger

A durable outcome ledger for ad-hoc (non-graph) subagent waves on DeepSeek
Harness. It installs an `OrchestrationLedgerService` (`ctx.orchestrationLedger`),
a `ledger` tool, and the `orchestration:ledger` prompt section, and records
plan → execution → outcome for ordinary subagent delegation — the
multi-agent history graph mode records today, minus the graph.

## Summary

Today only graph mode records multi-agent work durably. When a parent runs an
ordinary ad-hoc wave — `subagent` fan-out with no graph, no worktree pool
tracking — the plan, the children's edges, the merge, the review verdict, and
the outcome live only in the transcript. Restart the host and the history is
gone. This package gives those waves the same durability treatment other
event consumers get:

1. **`orchestration/wave` session events** — every mutation appends one
   log-only event (declared in the `SessionEventMap` via `declare module`,
   `surfaceOp?: never`) carrying the **whole post-change wave record**, so
   state survives restarts through the same fold pattern as other event
   consumers. An in-memory projection (or a direct log fold) is the read
   path; the in-memory structures only cache wave ids for lookup.
2. **Lifecycle auto-edges** — the service observes the published
   `subagent/start` / `subagent/end` events (`ctx.on`, no inject) and records
   `start` / `report` entries (status `done` when `stopReason` is
   `completed`, `failed` otherwise) into the currently open wave of the
   child's parent session. With no open wave the edges are ignored.
3. **The `ledger` tool** — parent-authored steps (`plan` / `merge` /
   `review` / `note`) and the final verdict go through
   `action` = `begin` | `record` | `complete` | `list`.
4. **Prompt section** — `orchestration:ledger` documents the workflow:
   announce plan → begin wave → children run (auto-edges) → record
   merge/review → `complete` with the verdict → `list` to review open waves.

The structured report body (`SubagentReportContent`) has **no observer seam**
— it is inboxed as a parent user message with no callback — so report/merge/
review entries flow through the tool; the lifecycle events are the clean seam
for child edges.

## Install

```bash
pnpm add @hy-sde-org/dsh-orchestration-ledger
```

Peers (all published, resolved by npm): `@deepseek-ai/cordis` `~4.2.0-alpha.1`,
`@deepseek-ai/dsh-session` `^0.2.3-alpha.2`,
`@deepseek-ai/dsh-session-projection` `^0.2.3-alpha.2`,
`@deepseek-ai/dsh-subagent` `^0.2.3-alpha.2`,
`@deepseek-ai/dsh-system-prompt` `^0.2.3-alpha.2`,
`@deepseek-ai/dsh-tools` `^0.2.3-alpha.2`, `@deepseek-ai/schemastery`
`~3.20.0-alpha.1`.

Mount as one plain host row (see `cordis.patch.yml` in the package):

```yaml
- insert:
    - id: hy-sde-orchestration-ledger
      name: '@hy-sde-org/dsh-orchestration-ledger'
      config:
        sessionId: main
```

The row id carries the `hy-sde-` prefix to avoid clashing with any shipped
row of the same name (a duplicate loader id fails the boot). Mounting is
independent of the subagent row: a deployment without subagents simply never
sees run edges.

## Configuration knobs (all optional)

| knob | default | meaning |
|---|---|---|
| `sessionId` | `main` | Session id wave records are written to when the caller does not name one. The parent session id is the correct value in harness flows; tests and embedders may pin another existing session. |

Malformed configuration fails at LOAD, never silently falls back.

## API

```ts
import {
  OrchestrationLedgerService,
  OrchestrationLedgerError,
  wavesFromEvents,
  wavesFromState,
  orchestrationLedgerDefinition,
  foldWaveEvent,
  foldWaveEvents,
  emptyLedgerState,
  buildLedgerTool,
  buildLedgerPromptSection,
  Config,
} from '@hy-sde-org/dsh-orchestration-ledger'
```

- `OrchestrationLedgerService` — the `ctx.orchestrationLedger` service.
  - `beginWave(sessionId, { plan? })` → `waveId`; appends the initial whole-
    wave event.
  - `recordEvent(waveId, { kind, childId?, status?, summary? }, sessionId?)` —
    appends one coordination step to an open wave; throws
    `OrchestrationLedgerError` on unknown or closed waves.
  - `completeWave(waveId, { outcome, summary? }, sessionId?)` — closes an
    open wave with `outcome` = `completed` | `aborted` | `failed`; throws on
    double completion.
  - `waves(sessionId)` — all waves (open first, then closed);
    `summarize(sessionId)` adds `openCount` / `completedCount`.
  - `attachProjections(registry)` — optional; switches the read path to the
    registered projection unit (`key: 'orchestration/ledger'`, host-only key
    outside the wire `SessionProjectionMap`). Without it the service folds
    session logs directly — equivalent semantics.
- `wavesFromEvents(events)` / `wavesFromState(state)` — pure folds over a raw
  session log snapshot / a projection state.
- `buildLedgerTool(service)` / `buildLedgerPromptSection()` — the tool and
  prompt section; `installLedgerSurfaces` (used by `apply`) wires both.
- `name` / `inject` / `apply` — the Cordis plugin surface (`inject`:
  `sessions`, `tools`, `systemPrompt`; default export `{ name, inject, apply }`).

## Workflow

```
announce plan once
  → ledger begin (plan text)            → waveId
  → subagent fan-out                    → subagent/start + subagent/end
                                          edges recorded automatically
  → collect children, merge             → ledger record { kind: 'merge' }
  → review verdict                      → ledger record { kind: 'review', status }
  → ledger complete { outcome, summary }
  → ledger list                         → open waves + outcomes
```

## Known Limitations and Deferred Work

- **Report bodies are not observed.** The structured
  `SubagentReportContent` payload reaches the parent as an inboxed message
  with no callback seam; only the lifecycle edges (`start` / `report`) are
  automatic. Parent-authored steps go through the `ledger` tool.
- **The tool writes to the configured session.** `record` / `complete` name
  waves by id; waves minted in a previous process need the configured
  `sessionId` to resolve. A future revision could fold wave→session
  ownership from the log instead of caching it in memory.
- **One wave per parent at a time is the convention, not enforced.** The
  auto-edges land in the most recently opened wave of the parent session.

## License

MIT. Derived from the DeepSeek Harness codebase; see
`THIRD-PARTY-NOTICES.md` in the repository root for provenance.
