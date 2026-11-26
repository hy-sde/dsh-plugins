# dsh-logseq-memory-sync

Host-plane plugins that surface DeepSeek Harness agent memory as user-readable
text in Logseq, and adopt human edits made in Logseq back into the memory bank.

- `packages/logseq-memory/memory-sync` — `@hy-sde-org/dsh-logseq-memory-sync`,
  a host-plane cordis plugin that mirrors each project's memory bank (entries,
  learned lessons, summary) into a dedicated Logseq DB-version graph via the
  db-worker RPC surface (`/v1/invoke`, `/v1/events`), and reconciles human
  edits back through `ctx.memory.edit` with last-write-wins on `updatedAt`.
  It never touches `db.sqlite` directly and never SIGTERMs a daemon it did
  not spawn.

Design rationale and the recon that shaped it: see the package README.
