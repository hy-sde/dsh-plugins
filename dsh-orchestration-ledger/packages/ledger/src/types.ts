/** Outcome-ledger vocabulary shared by the service, the `ledger` tool, and tests. @module */

/**
 * Lifecycle phase of one recorded wave. A wave begins as `open`, stays open
 * while children run and the parent merges/reviews, and ends as
 * `completed`, `aborted`, or `failed` via `completeWave`.
 */
export type WaveStatus = 'open' | 'completed' | 'aborted' | 'failed'

/**
 * Reason a wave left the open state, mirroring the subagent stop-reason
 * vocabulary. `outcome` is the parent's own verdict at `completeWave` time.
 */
export type WaveOutcome = 'completed' | 'aborted' | 'failed'

/** Kinds of ad-hoc coordination steps a parent records between child runs. */
export type WaveEventKind = 'plan' | 'start' | 'report' | 'merge' | 'review' | 'note'

/**
 * Body of one `orchestration/wave` session event. The whole post-change wave
 * record rides on every event (whole-value event rule), so a projection can
 * fold any suffix of the log.
 */
export interface OrchestrationWaveEventData {
  waveId: string
  /** Complete post-change state of the wave after this event applied. */
  wave: OrchestrationWave
}

/** One ad-hoc coordination step recorded inside a wave. */
export interface OrchestrationWaveEvent {
  seq: number
  kind: WaveEventKind
  /** Subagent child this entry concerns, when the step is child-scoped. */
  childId?: string | undefined
  /** Outcome-level status for the entry, reusing the report status vocabulary. */
  status?: 'done' | 'progress' | 'needs-decision' | 'blocked' | 'failed' | undefined
  /** One-line human-readable description. */
  summary?: string | undefined
  /** When the step was recorded (epoch millis). */
  at: number
}

/** Durable record of one ad-hoc (non-graph) subagent wave. */
export interface OrchestrationWave {
  waveId: string
  status: WaveStatus
  /** Parent's final verdict, set by `completeWave`. */
  outcome?: WaveOutcome | undefined
  /** Free-form parent plan; also echoed into the ledger tool output. */
  plan?: string | undefined
  /** Monotonic per-wave counter; equals `events.length`. */
  eventCount: number
  events: OrchestrationWaveEvent[]
  /** Epoch millis of `beginWave`. */
  startedAt: number
  /** Epoch millis of `completeWave`; absent while the wave is open. */
  completedAt?: number | undefined
}

/** Wave id minted by `OrchestrationLedgerService.beginWave`. */
declare const waveIdBrand: unique symbol
export type WaveId = string & { readonly [waveIdBrand]: 'WaveId' }

/** Options for {@link OrchestrationLedgerService.beginWave}. */
export interface BeginWaveOptions {
  plan?: string | undefined
}

/** Options for {@link OrchestrationLedgerService.recordEvent}. */
export interface RecordEventOptions {
  kind: WaveEventKind
  childId?: string | undefined
  status?: OrchestrationWaveEvent['status']
  summary?: string | undefined
}

/** Options for {@link OrchestrationLedgerService.completeWave}. */
export interface CompleteWaveOptions {
  outcome: WaveOutcome
  summary?: string | undefined
}

/** Aggregates returned by the service and rendered by the `ledger` tool. */
export interface OrchestrationLedgerSummary {
  waves: OrchestrationWave[]
  openCount: number
  completedCount: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Log-only outcome-ledger event. `data.wave` always carries the complete
     * post-change wave record, so projection folds are suffix-safe.
     */
    'orchestration/wave': OrchestrationWaveEventData
  }
}
