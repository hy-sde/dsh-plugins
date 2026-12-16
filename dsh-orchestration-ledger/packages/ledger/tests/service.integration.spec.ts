/**
 * Integration tests: the mounted plugin against the real Cordis harness —
 * service registration, session-event durability, restart recovery through
 * the log fold, the `ledger` tool (begin/record/complete/list through the
 * real tool runtime), the prompt section, and the subagent lifecycle
 * auto-edges.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-registry-native'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import ledgerPackage, { OrchestrationLedgerError, OrchestrationLedgerService } from '../src/index.ts'
import type { OrchestrationWave, WaveId } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function mountCore(): Promise<Context> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  return ctx
}

async function mount(config: Record<string, unknown> = {}): Promise<Context> {
  const ctx = await mountCore()
  await ctx.plugin(ledgerPackage, config)
  return ctx
}

async function runLedgerTool(
  ctx: Context,
  args: Record<string, unknown>,
): Promise<{ value?: unknown; content?: unknown; isError: boolean }> {
  const result = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call' as const,
        id: ToolCallId(`call-${Math.random().toString(36).slice(2)}`),
        name: 'ledger',
        arguments: JSON.stringify(args),
      },
    ],
    signal: new AbortController().signal,
    agent: { session: { header: { id: 'wave-parent', cwd: '/tmp' } } } as never,
  })
  return result.results[0]!.result
}

/** Fires a subagent lifecycle edge with the service's own scope as carrier. */
function emitRunEdge(
  service: OrchestrationLedgerService,
  name: 'subagent/start' | 'subagent/end',
  payload: Record<string, unknown>,
  ctx: Context,
): void {
  const emit = ctx.emit as unknown as (thisArg: object, name: string, ...args: unknown[]) => void
  emit(service as object, name, payload)
}

function completedWave(id: string, outcome: 'completed' | 'aborted' | 'failed'): OrchestrationWave {
  return {
    waveId: id as WaveId,
    status: outcome,
    outcome,
    eventCount: 2,
    events: [
      { seq: 0, kind: 'plan', at: 1, summary: 'prior process plan' },
      { seq: 1, kind: 'note', at: 2, summary: `prior process closed ${outcome}` },
    ],
    startedAt: 1,
    completedAt: 3,
  }
}

describe('OrchestrationLedgerService (mounted)', () => {
  it('begins, records, and completes a wave durably via session events', async () => {
    const ctx = await mount()
    await createLiveSession(ctx, { id: SessionId('wave-parent') })
    const service = ctx.get('orchestrationLedger') as OrchestrationLedgerService
    expect(service).toBeInstanceOf(OrchestrationLedgerService)

    const waveId = service.beginWave(SessionId('wave-parent'), { plan: 'parallel wave' })
    expect(service.waves(SessionId('wave-parent'))[0]!.plan).toBe('parallel wave')
    const recorded = service.recordEvent(waveId, { kind: 'report', status: 'done', summary: 'child ok' })
    expect(recorded.eventCount).toBe(1)
    const completed = service.completeWave(waveId, { outcome: 'completed', summary: 'merged clean' })
    expect(completed.status).toBe('completed')
    expect(completed.completedAt).toBeDefined()

    const sessionAfter = ctx.sessions.get(SessionId('wave-parent'))!
    const waveEvents = sessionAfter
      .snapshotEvents()
      .filter((event: SessionEvent) => event.type === 'orchestration/wave')
    expect(waveEvents).toHaveLength(3)
    const lastWave = (waveEvents.at(-1) as SessionEvent<'orchestration/wave'>).data.wave as OrchestrationWave
    expect(lastWave.status).toBe('completed')
    expect(lastWave.eventCount).toBe(2)
    expect(lastWave.events.map((entry) => entry.kind)).toEqual(['report', 'note'])
  })

  it('rejects record/complete on unknown or closed waves', async () => {
    const ctx = await mount()
    await createLiveSession(ctx, { id: SessionId('wave-parent') })
    const service = ctx.get('orchestrationLedger') as OrchestrationLedgerService
    expect(() => service.recordEvent('wave-nope' as WaveId, { kind: 'note', summary: 'x' })).toThrow(
      OrchestrationLedgerError,
    )
    const waveId = service.beginWave(SessionId('wave-parent'))
    service.completeWave(waveId, { outcome: 'failed' })
    expect(() => service.completeWave(waveId, { outcome: 'failed' })).toThrow(OrchestrationLedgerError)
    expect(() => service.recordEvent(waveId, { kind: 'note' })).toThrow(OrchestrationLedgerError)
  })

  it('recovers waves appended by a prior process through the log fold', async () => {
    // Mount everything except the ledger plugin, replay what a previous
    // process wrote into the session log, then mount the plugin: its fresh
    // service must fold the existing events — the restart recovery path.
    const ctx = await mountCore()
    const session = await createLiveSession(ctx, { id: SessionId('wave-parent') })
    session.append('orchestration/wave', { waveId: 'wave-old', wave: completedWave('wave-old', 'completed') })
    await ctx.plugin(ledgerPackage)
    const service = ctx.get('orchestrationLedger') as OrchestrationLedgerService
    const waves = service.waves(SessionId('wave-parent'))
    expect(waves).toHaveLength(1)
    expect(waves[0]!.waveId).toBe('wave-old')
    expect(waves[0]!.outcome).toBe('completed')
    expect(waves[0]!.eventCount).toBe(2)
  })

  it('auto-records subagent start/end edges into the open wave', async () => {
    const ctx = await mount()
    await createLiveSession(ctx, { id: SessionId('wave-parent') })
    const service = ctx.get('orchestrationLedger') as OrchestrationLedgerService
    const waveId = service.beginWave(SessionId('wave-parent'))

    emitRunEdge(service, 'subagent/start', {
      runId: 'run-1',
      provider: 'spawn',
      parentSessionId: SessionId('wave-parent'),
      id: SessionId('child-1'),
      local: false,
    }, ctx)
    emitRunEdge(service, 'subagent/end', {
      runId: 'run-1',
      provider: 'spawn',
      parentSessionId: SessionId('wave-parent'),
      id: SessionId('child-1'),
      local: false,
      stopReason: 'completed',
    }, ctx)

    const wave = service.waves(SessionId('wave-parent'))[0]!
    expect(wave.waveId).toBe(waveId)
    expect(wave.eventCount).toBe(2)
    expect(wave.events.map((entry) => entry.kind)).toEqual(['start', 'report'])
    expect(wave.events[0]!.childId).toBe('child-1')
    expect(wave.events[1]!.status).toBe('done')
  })

  it('marks the report edge failed when the run stops abnormally', async () => {
    const ctx = await mount()
    await createLiveSession(ctx, { id: SessionId('wave-parent') })
    const service = ctx.get('orchestrationLedger') as OrchestrationLedgerService
    service.beginWave(SessionId('wave-parent'))
    emitRunEdge(service, 'subagent/end', {
      runId: 'run-2',
      provider: 'spawn',
      parentSessionId: SessionId('wave-parent'),
      id: SessionId('child-2'),
      local: false,
      stopReason: 'error',
    }, ctx)
    const wave = service.waves(SessionId('wave-parent'))[0]!
    expect(wave.events[0]!.status).toBe('failed')
    expect(wave.events[0]!.summary).toContain('error')
  })

  it('ignores lifecycle edges when no wave is open', async () => {
    const ctx = await mount()
    await createLiveSession(ctx, { id: SessionId('wave-parent') })
    const service = ctx.get('orchestrationLedger') as OrchestrationLedgerService
    emitRunEdge(service, 'subagent/start', {
      runId: 'run-3',
      provider: 'spawn',
      parentSessionId: SessionId('wave-parent'),
      id: SessionId('child-3'),
      local: false,
    }, ctx)
    expect(service.waves(SessionId('wave-parent'))).toHaveLength(0)
  })
})

describe('ledger tool (mounted)', () => {
  it('begin/record/complete/list round-trip through the tool runtime', async () => {
    const ctx = await mount({ sessionId: 'wave-parent' })
    await createLiveSession(ctx, { id: SessionId('wave-parent') })

    const begin = await runLedgerTool(ctx, { action: 'begin', plan: 'tool wave' })
    expect(begin.isError).toBe(false)
    const waveId = (begin.value as { text: string }).text
    expect(waveId).toMatch(/^wave-/)

    const record = await runLedgerTool(ctx, {
      action: 'record',
      waveId,
      kind: 'review',
      status: 'needs-decision',
      summary: 'awaiting verdict',
    })
    expect(record.isError).toBe(false)

    const list = await runLedgerTool(ctx, { action: 'list' })
    expect(list.isError).toBe(false)
    const waves = (list.value as { waves: { waveId: string; status: string; eventCount: number }[] }).waves
    expect(waves).toHaveLength(1)
    expect(waves[0]!.waveId).toBe(waveId)
    expect(waves[0]!.eventCount).toBe(1)

    const complete = await runLedgerTool(ctx, { action: 'complete', waveId, outcome: 'completed', summary: 'done' })
    expect(complete.isError).toBe(false)
    const after = await runLedgerTool(ctx, { action: 'list' })
    expect((after.value as { waves: { status: string }[] }).waves[0]!.status).toBe('completed')
  })

  it('rejects malformed actions with a tool error', async () => {
    const ctx = await mount({ sessionId: 'wave-parent' })
    await createLiveSession(ctx, { id: SessionId('wave-parent') })
    const bad = await runLedgerTool(ctx, { action: 'record', waveId: 'wave-x' })
    expect(bad.isError).toBe(true)
  })
})

describe('prompt section (mounted)', () => {
  it('assembles the ledger workflow guidance', async () => {
    const ctx = await mount()
    const assembly = await ctx.systemPrompt.assemble()
    const section = assembly.sections.find((entry) => entry.name === 'orchestration:ledger')
    expect(section).toBeDefined()
    expect(section!.text).toContain('Orchestration ledger')
    expect(section!.text).toContain('action `begin`')
    expect(section!.text).toContain('`complete`')
  })
})
