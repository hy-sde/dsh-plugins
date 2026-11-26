# @hy-sde-org/dsh-logseq-memory-sync

Host-plane cordis plugin that surfaces DeepSeek Harness agent memory as
user-readable text in a Logseq DB-version graph, and adopts human edits made in
Logseq back into the memory bank.

## Why

Agent memory is SQLite-backed and invisible to humans. Logseq is also
SQLite-backed and very visible to humans. This plugin bridges the two without
ever touching either database's file format: it speaks Logseq's db-worker RPC
(`POST /v1/invoke`, `GET /v1/events`) and the harness memory seam
(`ctx.memory.edit`) only. The memory backend stays `local`; the stock
retain/recall/memory_edit tools keep working unchanged.

## How it works

**Projection (agent → Logseq).** On `memory/change` events (debounced per
project) the plugin reads the project's memory bank (`bank.jsonl.zstd`, or
legacy `bank.jsonl`) directly from `~/.dsh/memories` and mirrors it into a
dedicated DB-version graph as one page per project:

- three fixed sections — `Entries`, `Lessons`, `Summary` —
- one entry block per bank row with six `dsh-*` block properties
  (`dsh-id`, `dsh-importance`, `dsh-source`, `dsh-created-at`,
  `dsh-updated-at`, `dsh-active`) and an optional `context: …` child,
- lessons and the summary block carry their bank ids as properties.

Writes are idempotent upserts (`:keep-uuid?` with deterministic seeded UUIDs),
batched through `apply-outliner-ops` with ops and opts as separate args, and
bounded by `maxBlocksPerBatch`. Removals (rows deleted from the bank) are
deleted from the graph and recorded as self-deletes for 30 seconds so the
plugin does not re-adopt its own deletions.

**Reconcile (Logseq → agent).** The db-worker pushes `sync-db-changes` events
over SSE. Human edits to an entry block's text are adopted when (and only
when) they are newer than the bank row's `updated-at` and differ from the
current content — last-write-wins with a loop breaker. Deleting an entry block
in Logseq invalidates the corresponding memory through
`ctx.memory.edit('invalidate', …)` (never hard-forget). Lesson and summary
blocks are read-only on the Logseq side and never reconciled. A burst of
tombstones larger than `maxTombstoneBatch` is treated as a structural rebuild
and ignored.

**Daemon lifecycle.** The plugin adopts an already-running db-worker when its
server-list + `/healthz` match the configured graph and root, otherwise spawns
`node <daemonBundle> --root-dir … --repo … --owner-source cli`. On dispose it
shuts down only daemons it spawned itself.

## Configuration

| Key                 | Default                        | Meaning                                             |
| ------------------- | ------------------------------ | --------------------------------------------------- |
| `enabled`           | `true`                         | Master switch                                       |
| `logseqRoot`        | `/Users/hui/logseq`            | Logseq data root (holds `graphs/`)                  |
| `graphsDirName`     | `graphs`                       | Directory under `logseqRoot` holding graphs         |
| `graph`             | `dsh-memory`                   | DB-version graph name used for the projection      |
| `pagePrefix`        | `agent-memory`                 | Page namespace; page name is `<prefix>/<project>`   |
| `syncDebounceMs`    | `1500`                         | Debounce for per-project full resyncs               |
| `twoWay`            | `true`                         | Subscribe to SSE and reconcile human edits          |
| `maxBlocksPerBatch` | `200`                          | Max ops per `apply-outliner-ops` call               |
| `fullResyncOnStart` | `true`                         | Resync every tracked project when the plugin boots  |
| `maxTombstoneBatch` | `10`                           | Tombstones per reconcile; larger bursts are ignored |
| `memoryRoot`        | `~/.dsh/memories` (resolved)   | Memory bank root to mirror                          |

Optional daemon keys: `daemonBundle` (path to `db-worker-node.js`),
`daemonNodeModules` (`NODE_PATH` for the spawn), and `logseqRepo` (dsh-logseq
checkout used to scaffold the graph directory when it does not exist yet).

## Status

`GET /api/logseq-memory/status` returns the resolved configuration and, per
tracked project, its `pageName`, `lastSyncAt` timestamp, and `lastError`
(empty when the last sync succeeded).

## Safety invariants

- Never opens `db.sqlite` directly; RPC only.
- Never SIGTERMs a daemon it did not spawn.
- Memory edits are invalidation-only (no hard delete, no importance writes —
  the harness memory seam does not expose importance).
- All UUIDs are deterministic seeds (SHA-256 → v4) so re-syncs upsert in place.

## Development

```
pnpm install        # from the dsh-logseq-memory-sync repo root
pnpm build && pnpm check && pnpm test
```
