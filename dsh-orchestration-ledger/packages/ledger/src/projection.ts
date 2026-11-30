/** Durable wave-record storage: session events + in-memory projection. @module */

import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import type {
  OrchestrationWave,
  OrchestrationWaveEventData,
  OrchestrationWaveEvent,
  WaveId,
} from './types.ts'

const waveEventSchema = z.object({
  seq: z.number().int().min(0),
  kind: z.enum(['plan', 'start', 'report', 'merge', 'review', 'note']),
  childId: z.string().optional(),
  status: z.enum(['done', 'progress', 'needs-decision', 'blocked', 'failed']).optional(),
  summary: z.string().optional(),
  at: z.number(),
}) satisfies z.ZodType<OrchestrationWaveEvent>

const waveSchema = z.object({
  waveId: z.string(),
  status: z.enum(['open', 'completed', 'aborted', 'failed']),
  outcome: z.enum(['completed', 'aborted', 'failed']).optional(),
  plan: z.string().optional(),
  eventCount: z.number().int().min(0),
  events: z.array(waveEventSchema),
  startedAt: z.number(),
  completedAt: z.number().optional(),
}) satisfies z.ZodType<OrchestrationWave>

const waveDataSchema = z.object({
  waveId: z.string(),
  wave: waveSchema,
}) satisfies z.ZodType<OrchestrationWaveEventData>

/** Host-only projection state: one fold of the `orchestration/wave` log. */
export interface OrchestrationLedgerProjectionState {
  /** Open waves, insertion order preserved. */
  open: Map<WaveId, OrchestrationWave>
  /** Completed/aborted/failed waves, completion order preserved. */
  completed: Map<WaveId, OrchestrationWave>
}

export function emptyLedgerState(): OrchestrationLedgerProjectionState {
  return { open: new Map(), completed: new Map() }
}

/**
 * Fold one `orchestration/wave` event into the projection state. The event
 * carries the whole post-change wave, so this is a single upsert per event.
 */
export function foldWaveEvent(
  state: OrchestrationLedgerProjectionState,
  event: SessionEvent<'orchestration/wave'>,
): OrchestrationLedgerProjectionState {
  if (event.type !== 'orchestration/wave') return state
  const data = waveDataSchema.parse(event.data)
  const wave = data.wave
  state.open.delete(wave.waveId as WaveId)
  state.completed.delete(wave.waveId as WaveId)
  if (wave.status === 'open') state.open.set(wave.waveId as WaveId, wave)
  else state.completed.set(wave.waveId as WaveId, wave)
  return state
}

/**
 * Projection definition for the ledger. Host-only: `orchestration/ledger` is
 * deliberately outside {@link SessionProjectionMap} so the fold stays local to
 * this plugin and never crosses the session wire format.
 */
export const orchestrationLedgerDefinition = {
  key: 'orchestration/ledger',
  stateVersion: 1,
  stateSchema: z.custom<OrchestrationLedgerProjectionState>((value) =>
    value instanceof Object && 'open' in value && 'completed' in value,
  ),
  init: (_header, _inheritedEventCount) => emptyLedgerState(),
  apply: (state, event) =>
    event.type === 'orchestration/wave' ? foldWaveEvent(state, event) : state,
} satisfies ProjectionDefinition<'orchestration/ledger', OrchestrationLedgerProjectionState>

/**
 * Pure suffix fold used directly by the service when no projection registry
 * is installed (tests, embedders): replays the wave events of one session.
 */
export function foldWaveEvents(
  events: readonly SessionEvent[],
  state: OrchestrationLedgerProjectionState = emptyLedgerState(),
): OrchestrationLedgerProjectionState {
  let current = state
  for (const event of events) {
    if (event.type === 'orchestration/wave') current = foldWaveEvent(current, event)
  }
  return current
}

/** Mint a new wave id. Monotonic per-process; the full record rides the log. */
export function nextWaveId(now: number, counter: { value: number }): WaveId {
  counter.value += 1
  const suffix = counter.value.toString(36).padStart(4, '0')
  const stamp = now.toString(36)
  return `wave-${stamp}-${suffix}` as WaveId
}

/** Normalizes a caller-supplied session id string into a branded SessionId. */
export function asSessionId(id: string): SessionId {
  return id as SessionId
}

export type { SessionSeq }
