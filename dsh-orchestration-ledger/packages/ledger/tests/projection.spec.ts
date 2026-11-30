import { describe, expect, it } from 'vitest'
import type { SessionEvent, SessionLogOffset } from '@deepseek-ai/dsh-session'
import {
  emptyLedgerState,
  foldWaveEvent,
  foldWaveEvents,
  nextWaveId,
  orchestrationLedgerDefinition,
} from '../src/projection.ts'
import { wavesFromEvents, wavesFromState } from '../src/service.ts'
import type { OrchestrationWave, OrchestrationWaveEventData, WaveId } from '../src/types.ts'

function waveEvent(wave: OrchestrationWave): SessionEvent<'orchestration/wave'> {
  const data: OrchestrationWaveEventData = { waveId: wave.waveId, wave }
  return { seq: 1, type: 'orchestration/wave', time: Date.now(), data } as never
}

function openWave(id: string, overrides: Partial<OrchestrationWave> = {}): OrchestrationWave {
  return {
    waveId: id as WaveId,
    status: 'open',
    eventCount: 1,
    events: [{ seq: 0, kind: 'plan', at: 1, summary: 'plan' }],
    startedAt: 1,
    ...overrides,
  }
}

describe('ledger projection fold', () => {
  it('starts from an empty state', () => {
    const state = emptyLedgerState()
    expect(state.open.size).toBe(0)
    expect(state.completed.size).toBe(0)
  })

  it('folds whole-wave events into open buckets', () => {
    let state = emptyLedgerState()
    state = foldWaveEvent(state, waveEvent(openWave('wave-1')))
    state = foldWaveEvent(state, waveEvent(openWave('wave-2')))
    expect(state.open.size).toBe(2)
    expect(state.open.get('wave-1' as WaveId)?.status).toBe('open')
  })

  it('moves a wave from open to completed on its closing event', () => {
    let state = emptyLedgerState()
    state = foldWaveEvent(state, waveEvent(openWave('wave-1')))
    state = foldWaveEvent(
      state,
      waveEvent(openWave('wave-1', { status: 'completed', outcome: 'completed', completedAt: 9 })),
    )
    expect(state.open.has('wave-1' as WaveId)).toBe(false)
    expect(state.completed.get('wave-1' as WaveId)?.outcome).toBe('completed')
  })

  it('keeps the last event per wave (whole-value rule)', () => {
    let state = emptyLedgerState()
    state = foldWaveEvent(state, waveEvent(openWave('wave-1', { eventCount: 1 })))
    state = foldWaveEvent(
      state,
      waveEvent(openWave('wave-1', { eventCount: 5, events: [{ seq: 4, kind: 'note', at: 2 }] })),
    )
    expect(state.open.get('wave-1' as WaveId)?.eventCount).toBe(5)
  })

  it('ignores foreign events', () => {
    let state = emptyLedgerState()
    state = foldWaveEvent(state, { seq: 1, type: 'system/message', time: Date.now(), data: {} } as never)
    expect(state.open.size).toBe(0)
  })

  it('folds an event batch in order (suffix fold)', () => {
    const state = foldWaveEvents([
      waveEvent(openWave('wave-1')),
      waveEvent(openWave('wave-2')),
      waveEvent(openWave('wave-1', { status: 'failed', outcome: 'failed', completedAt: 3 })),
    ])
    expect(state.open.size).toBe(1)
    expect(state.completed.get('wave-1' as WaveId)?.outcome).toBe('failed')
    expect(state.open.get('wave-2' as WaveId)?.status).toBe('open')
  })

  it('round-trips through the projection definition apply', () => {
    const state = orchestrationLedgerDefinition.init({ id: 's', cwd: '/tmp', title: '', seq: 0 } as never, 0 as SessionLogOffset)
    const next = orchestrationLedgerDefinition.apply(
      state,
      waveEvent(openWave('wave-9')),
    )
    expect(next.open.get('wave-9' as WaveId)?.waveId).toBe('wave-9')
  })

  it('definition apply returns the same state for uninteresting events', () => {
    const state = emptyLedgerState()
    expect(
      orchestrationLedgerDefinition.apply(state, {
        seq: 1,
        type: 'system/message',
        time: Date.now(),
        data: {},
      } as never),
    ).toBe(state)
  })
})

describe('ledger readers', () => {
  it('wavesFromEvents reconstructs wave list from a session log', () => {
    const waves = wavesFromEvents([
      waveEvent(openWave('wave-1')),
      waveEvent(openWave('wave-2')),
      waveEvent(openWave('wave-1', { status: 'aborted', outcome: 'aborted', completedAt: 5 })),
    ])
    expect(waves).toHaveLength(2)
    expect(waves.find((wave) => wave.waveId === ('wave-1' as WaveId))?.outcome).toBe('aborted')
  })

  it('wavesFromState lists open first, then completed', () => {
    let state = emptyLedgerState()
    state = foldWaveEvent(state, waveEvent(openWave('wave-a')))
    state = foldWaveEvent(state, waveEvent(openWave('wave-b', { status: 'completed', outcome: 'completed', completedAt: 2 })))
    state = foldWaveEvent(state, waveEvent(openWave('wave-c')))
    const ordered = wavesFromState(state)
    expect(ordered.map((wave) => wave.waveId)).toEqual(['wave-a', 'wave-c', 'wave-b'])
    expect(ordered[0]?.status).toBe('open')
    expect(ordered[2]?.status).toBe('completed')
  })
})

describe('wave id minting', () => {
  it('mints unique, prefixed ids', () => {
    const first = nextWaveId(Date.now(), { value: 1 })
    const second = nextWaveId(Date.now(), { value: 2 })
    expect(first).toMatch(/^wave-[0-9a-z]+-/)
    expect(first).not.toBe(second)
  })
})
