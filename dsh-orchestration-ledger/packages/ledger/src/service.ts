/** OrchestrationLedgerService: begin/record/complete waves + lifecycle hooks. @module */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import type {
  BeginWaveOptions,
  CompleteWaveOptions,
  OrchestrationLedgerSummary,
  OrchestrationWave,
  RecordEventOptions,
  WaveId,
} from './types.ts'
import type { OrchestrationLedgerProjectionState } from './projection.ts'
import { orchestrationLedgerDefinition } from './projection.ts'

/** Error raised for unknown waves, double completion, and bad transitions. */
export class OrchestrationLedgerError extends Error { }

/** Where the service reads wave state from when queried. */
type WaveReader = (sessionId: SessionId) => readonly OrchestrationWave[]

/**
 * Cordis service giving ad-hoc (non-graph) subagent waves a durable outcome
 * ledger. Every mutation appends one log-only `orchestration/wave` session
 * event carrying the whole post-change wave record, so state survives
 * restarts through the same fold pattern as other event consumers; the
 * projection handle (or a direct log fold) is the read path, the in-memory
 * structures only cache wave ids for lookup.
 */
export class OrchestrationLedgerService extends Service {
  private counter = 0
  private readonly sessionId: SessionId
  private readonly memoryOnly: boolean
  private readonly waveIds = new Map<WaveId, SessionId>()
  private reader: WaveReader
  private projection: ProjectionHandle<OrchestrationLedgerProjectionState> | undefined

  constructor(ctx: Context, options: { sessionId?: string; memoryOnly?: boolean } = {}) {
    super(ctx, 'orchestrationLedger')
    this.sessionId = (options.sessionId ?? 'main') as SessionId
    this.memoryOnly = options.memoryOnly === true
    this.reader = this.memoryOnly ? () => [] : (sessionId) => {
      const session = ctx.sessions?.get(sessionId)
      if (!session) return []
      return wavesFromEvents(session.snapshotEvents())
    }
    this.installLifecycleHooks(ctx)
  }

  /**
   * Attach the durable projection unit. Optional: without it the service
   * folds session logs directly (equivalent semantics, no registry needed).
   */
  async attachProjections(
    registry: import('@deepseek-ai/dsh-session-projection').SessionProjectionRegistry,
  ): Promise<void> {
    if (this.memoryOnly) return
    if (this.projection) return
    this.projection = await registry.register(orchestrationLedgerDefinition)
    this.reader = (sessionId) => {
      const session = this.ctx.sessions?.get(sessionId)
      if (!session) return []
      return wavesFromState(this.projection!.stateOf(session))
    }
  }

  /** Opens a new wave for the session and returns its id. */
  beginWave(sessionId: SessionId, options: BeginWaveOptions = {}): WaveId {
    const now = Date.now()
    this.counter += 1
    const waveId = `wave-${now.toString(36)}-${this.counter.toString(36).padStart(4, '0')}` as WaveId
    const wave: OrchestrationWave = {
      waveId,
      status: 'open',
      eventCount: 0,
      events: [],
      startedAt: now,
      ...(options.plan === undefined ? {} : { plan: options.plan }),
    }
    this.waveIds.set(waveId, sessionId)
    this.appendWave(sessionId, wave)
    return waveId
  }

  /** Appends one coordination step to an open wave. */
  recordEvent(waveId: WaveId, options: RecordEventOptions, sessionId?: SessionId): OrchestrationWave {
    const wave = this.findWave(waveId, sessionId)
    if (!wave) throw new OrchestrationLedgerError(`orchestration-ledger: unknown wave ${waveId}`)
    if (wave.status !== 'open') {
      throw new OrchestrationLedgerError(
        `orchestration-ledger: wave ${waveId} is ${wave.status}; only open waves accept events`,
      )
    }
    const entry = {
      seq: wave.eventCount,
      kind: options.kind,
      at: Date.now(),
      ...(options.childId === undefined ? {} : { childId: options.childId }),
      ...(options.status === undefined ? {} : { status: options.status }),
      ...(options.summary === undefined ? {} : { summary: options.summary }),
    }
    const updated: OrchestrationWave = {
      ...wave,
      eventCount: wave.eventCount + 1,
      events: [...wave.events, entry],
    }
    this.appendWave(this.resolveSessionId(waveId, sessionId), updated)
    return updated
  }

  /** Closes an open wave with a final verdict. */
  completeWave(waveId: WaveId, options: CompleteWaveOptions, sessionId?: SessionId): OrchestrationWave {
    const wave = this.findWave(waveId, sessionId)
    if (!wave) throw new OrchestrationLedgerError(`orchestration-ledger: unknown wave ${waveId}`)
    if (wave.status !== 'open') {
      throw new OrchestrationLedgerError(`orchestration-ledger: wave ${waveId} is already ${wave.status}`)
    }
    const updated: OrchestrationWave = {
      ...wave,
      status: options.outcome,
      outcome: options.outcome,
      eventCount: wave.eventCount + 1,
      events: [
        ...wave.events,
        {
          seq: wave.eventCount,
          kind: 'note',
          at: Date.now(),
          ...(options.summary === undefined ? {} : { summary: options.summary }),
        },
      ],
      completedAt: Date.now(),
    }
    this.appendWave(this.resolveSessionId(waveId, sessionId), updated)
    return updated
  }

  /** All waves recorded for one session (open first, then closed). */
  waves(sessionId: SessionId): OrchestrationWave[] {
    const open: OrchestrationWave[] = []
    const closed: OrchestrationWave[] = []
    for (const wave of this.reader(sessionId)) {
      if (wave.status === 'open') open.push(wave)
      else closed.push(wave)
    }
    return [...open, ...closed]
  }

  /** Open + closed aggregates for one session. */
  summarize(sessionId: SessionId): OrchestrationLedgerSummary {
    const open: OrchestrationWave[] = []
    const closed: OrchestrationWave[] = []
    for (const wave of this.reader(sessionId)) {
      if (wave.status === 'open') open.push(wave)
      else closed.push(wave)
    }
    return { waves: [...open, ...closed], openCount: open.length, completedCount: closed.length }
  }

  /** The default session this service was configured with. */
  get defaultSessionId(): SessionId {
    return this.sessionId
  }

  private appendWave(sessionId: SessionId, wave: OrchestrationWave): void {
    if (this.memoryOnly) return
    const session = this.ctx.sessions?.get(sessionId)
    if (!session) {
      throw new OrchestrationLedgerError(
        `orchestration-ledger: unknown session ${sessionId}; pass an existing parent session id`,
      )
    }
    session.append('orchestration/wave', { waveId: wave.waveId, wave })
  }

  private installLifecycleHooks(ctx: Context): void {
    // Clean published seam: the subagent runtime announces 'subagent/start'
    // and 'subagent/end' lifecycle events for every child run. The ledger
    // records those edges automatically; the structured report body itself has
    // no observer seam (it is inboxed as a user message with no callback), so
    // report/merge/review entries flow through the `ledger` tool instead.
    ctx.on('subagent/start', (info: SubagentRunInfo) => {
      const wave = this.openWave(info.parentSessionId)
      if (!wave) return
      this.recordEvent(wave.waveId as WaveId, {
        kind: 'start',
        childId: info.id,
        summary: `subagent started (${info.provider})`,
      })
    })
    ctx.on('subagent/end', (info: SubagentRunEndInfo) => {
      const wave = this.openWave(info.parentSessionId)
      if (!wave) return
      this.recordEvent(wave.waveId as WaveId, {
        kind: 'report',
        childId: info.id,
        status: info.stopReason === 'completed' ? 'done' : 'failed',
        summary: `subagent finished (${info.stopReason})`,
      })
    })
  }

  private openWave(sessionId: SessionId): OrchestrationWave | undefined {
    const waves = this.reader(sessionId)
    for (let index = waves.length - 1; index >= 0; index -= 1) {
      const wave = waves[index]
      if (wave?.status === 'open') return wave
    }
    return undefined
  }
  private findWave(waveId: WaveId, sessionId?: SessionId): OrchestrationWave | undefined {
    if (sessionId !== undefined) return this.waves(sessionId).find((wave) => wave.waveId === waveId)
    const known = this.waveIds.get(waveId)
    return known === undefined ? undefined : this.waves(known).find((wave) => wave.waveId === waveId)
  }

  private resolveSessionId(waveId: WaveId, sessionId?: SessionId): SessionId {
    if (sessionId !== undefined) return sessionId
    const known = this.waveIds.get(waveId)
    if (known !== undefined) return known
    throw new OrchestrationLedgerError(
      `orchestration-ledger: wave ${waveId} predates this process; pass sessionId explicitly`,
    )
  }
}

/** Fold wave records out of a raw session log snapshot. */
export function wavesFromEvents(events: readonly SessionEvent[]): OrchestrationWave[] {
  const waves = new Map<WaveId, OrchestrationWave>()
  for (const event of events) {
    if (event.type === 'orchestration/wave') waves.set(event.data.waveId as WaveId, event.data.wave)
  }
  return [...waves.values()]
}

/** Flatten a projection state into the wave list (open first, then closed). */
export function wavesFromState(state: OrchestrationLedgerProjectionState): OrchestrationWave[] {
  return [...state.open.values(), ...state.completed.values()]
}
