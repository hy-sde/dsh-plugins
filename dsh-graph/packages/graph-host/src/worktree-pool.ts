/**
 * Worktree pool of the Agent Graph host assembly: adopts an existing pool slot
 * on miss and mints a new one keyed by the deterministic provision key.
 * @module
 */
import type {
  GraphOperatorWorktreePool,
  GraphOperatorWorktreeLease,
} from '@hy-sde-org/dsh-graph-executor'
import type { GraphHostWorktrees } from './types.ts'

/**
 * Process-local worktree pool. The lease id IS the provision key (the durable
 * `graph_operator_lease_<hash>` row value), so a host restart re-adopts the
 * same slot: the worktree was cut at a named branch equal to the lease key and
 * the pool state records that holder, which survives a lost state file as the
 * branch of a recovered entry.
 *
 * Terminal runs keep their worktrees (Maka contract), but teardown releases:
 * {@link release} parks a clean slot back into the git pool (reusable) and
 * drops the process-local entry, and {@link dispose} releases every lease the
 * pool handed out (best-effort: a dirty slot stays leased rather than being
 * force-cleaned).
 */
export class GraphHostWorktreePool implements GraphOperatorWorktreePool {
  private readonly leases = new Map<string, GraphOperatorWorktreeLease>()

  constructor(private readonly worktrees: GraphHostWorktrees) {}

  async acquire(leaseKey: string): Promise<GraphOperatorWorktreeLease> {
    const existing = this.leases.get(leaseKey)
    if (existing !== undefined) return existing

    const entries = await this.worktrees.list()
    const adopted = entries.find(
      entry =>
        entry.exists &&
        (entry.branch === leaseKey || entry.leaseHolder === leaseKey),
    )
    if (adopted !== undefined) {
      const lease: GraphOperatorWorktreeLease = {
        leaseId: leaseKey,
        path: adopted.path,
        repoRoot: this.worktrees.repoRoot,
      }
      this.leases.set(leaseKey, lease)
      return lease
    }

    const acquired = await this.worktrees.acquire({
      holder: leaseKey,
      branch: leaseKey,
    })
    const lease: GraphOperatorWorktreeLease = {
      leaseId: leaseKey,
      path: acquired.path,
      repoRoot: acquired.repoRoot,
    }
    this.leases.set(leaseKey, lease)
    return lease
  }

  /** Lease keys this pool handed out (teardown introspection). */
  keys(): readonly string[] {
    return [...this.leases.keys()]
  }

  async release(lease: GraphOperatorWorktreeLease): Promise<void> {
    this.leases.delete(lease.leaseId)
    const worktrees = this.worktrees
    if (worktrees.release === undefined) return
    try {
      // Method call on the receiver: the git pool release reads pool state
      // via `this`, so a detached reference would break it.
      await worktrees.release({ leaseId: lease.leaseId, path: lease.path })
    } catch {
      // Best-effort: a dirty or already-released slot stays parked/leased in
      // the git pool; the process-local entry is dropped regardless.
    }
  }

  /** Release every lease this pool handed out (teardown path). */
  async dispose(): Promise<void> {
    const leases = [...this.leases.values()]
    this.leases.clear()
    for (const lease of leases) await this.release(lease)
  }
}
