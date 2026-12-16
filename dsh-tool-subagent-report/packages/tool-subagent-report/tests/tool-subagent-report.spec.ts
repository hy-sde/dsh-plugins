/**
 * Child-scope registration and delivery suite for the ported report tool.
 * Ported from `@deepseek-ai/dsh-tool-subagent-report`
 * (`packages/subagent/tool-subagent-report/tests/tool-subagent-report.spec.ts`)
 * — MIT, see THIRD-PARTY-NOTICES.md. Every assertion is preserved.
 *
 * Testkit adaptation: the published `@deepseek-ai/dsh-subagent@0.2.1-alpha.2`
 * predates the fork's report channel, so instead of the fork's
 * `SubagentRuntime` + `SubagentSpawn` the suite mounts the local seam
 * (`./report-subagent-seam.ts`), which implements the fork contract over the
 * real published agent-loop/agents/sessions/tools/system-prompt stack. All
 * child materialization, inbox ordering, waking, and settlement remain the
 * published machinery's.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadStoredSession } from './persistence-helpers.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId, LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { textResponse } from './mock-adapter.ts'
import { subagentsReport } from '../src/report-contract.ts'
import * as SubagentSeam from './report-subagent-seam.ts'
import * as tool from '../src/index.ts'

const testSignal = new AbortController().signal

/** Adapter that keeps selected Agent requests open until released. */
class HeldAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly gates = new Map<GenerateOptions['sessionId'], PromiseWithResolvers<undefined>>()
  private readonly releasedSessions = new Set<GenerateOptions['sessionId']>()
  private released = false

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (!this.released && !this.releasedSessions.has(options.sessionId)) {
      let gate = this.gates.get(options.sessionId)
      if (gate === undefined) {
        gate = Promise.withResolvers<undefined>()
        this.gates.set(options.sessionId, gate)
      }
      await gate.promise
    }
    for (const chunk of textResponse('held answer')) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }

  release(sessionId?: SessionId): void {
    if (sessionId !== undefined) {
      this.releasedSessions.add(sessionId)
      this.gates.get(sessionId)?.resolve(undefined)
      this.gates.delete(sessionId)
      return
    }
    this.released = true
    for (const gate of this.gates.values()) gate.resolve(undefined)
    this.gates.clear()
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Boot the real published continuation stack with optional report installation. */
async function setup(options: { load?: boolean; config?: tool.Config } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-tool-subagent-report-'))
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, {})
  // The published dsh-subagent predates the fork report channel; mount the
  // local seam implementing the fork contract over the published stack.
  await ctx.plugin(SubagentSeam)
  await ctx.plugin(Loader)
  await ctx.plugin(AgentPresets, { default: 'restricted' })
  await ctx.agentPresets.register({ id: 'restricted', plugins: [] })
  const fiber = options.load === false
    ? undefined
    : await ctx.plugin(tool, options.config ?? { reportDelivery: 'quiet' })
  const adapter = new HeldAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' })
  cleanups.push(async () => {
    adapter.release()
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  return { ctx, parent, adapter, fiber }
}

/** Start and resolve one resident continuable child. */
async function startChild(ctx: Context, parent: Agent, prompt = 'child task') {
  const started = await ctx.subagents.startActivation({
    provider: 'spawn',
    label: prompt,
    prompt: [{ type: 'text', text: prompt }],
    parent,

    delivery: 'parent',
    signal: testSignal,
  })
  const child = await vi.waitFor(() => {
    const live = ctx.agents.get(started.childId)
    expect(live).toBeDefined()
    return live as Agent
  })
  return { started, child }
}

/** Start one parent request that remains open in the held adapter. */
async function startHeldParentTurn(parent: Agent, adapter: HeldAdapter): Promise<void> {
  parent.followup(createUserMessage({
    content: [{ type: 'text', text: 'parent work' }],
    source: { kind: 'user' },
  }))
  await vi.waitFor(() => {
    expect(adapter.requests.some(request => request.sessionId === parent.id)).toBe(true)
  })
}

let calls = 0
function callReport(ctx: Context, child: Agent, output: string, signal = testSignal) {
  return ctx.tools.execute({
    calls: [{ type: 'tool-call' as const, id: ToolCallId(`report-${++calls}`), name: 'report', arguments: JSON.stringify({ output}) }],
    signal,
    agent: child,
  }).then(b => b.results[0]!.result)
}

/** Occupy the child-local report name to force installation rollback. */
function registerReportConflict(child: Agent): () => void {
  return child.ctx.tools.register({
    name: 'report',
    description: 'conflicting report fixture',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', properties: {} }, render: () => [] },
    execute: () => Promise.resolve({}),
  })
}

/** Reports already visible or still pending in one Agent. */
function reports(agent: Agent): { id: string; text: string; sender: string }[] {
  const visible = agent.session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [event.data] : [])
  return [...visible, ...agent.inbox.nextStep, ...agent.inbox.nextTurn].flatMap((message) => {
    if (message.source.kind !== 'subagent-report') return []
    return [{
      id: message.id,
      text: message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'),
      sender: message.source.senderSessionId,
    }]
  })
}

function renderedText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text ?? ''] : []).join('')
}

/** The prompt sections one agent's scope assembles, by name (active only). */
async function sectionNames(ctx: Context, agent: Agent): Promise<string[]> {
  const assembly = await ctx.systemPrompt.assemble(assembleContextFor(agent))
  // dsh-system-prompt 0.2.3-alpha.2 retirement: a disposed registration stays
  // listed with retire:true (the loop commits a "no longer apply" notice);
  // revocation means the ACTIVE guidance is gone, so retired entries are not
  // counted as present.
  return assembly.sections.filter(section => section.retire !== true).map(section => section.name)
}

describe('dsh-tool-subagent-report', () => {
  it('registers report only in continuable child scopes', async () => {
    const { ctx, parent } = await setup()
    expect(ctx.tools.getAll().map(schema => schema.name)).not.toContain('report')
    expect(ctx.tools.getAll(parent).map(schema => schema.name)).not.toContain('report')

    const { child } = await startChild(ctx, parent)
    const schemas = ctx.tools.getAll(child).filter(schema => schema.name === 'report')
    expect(schemas).toHaveLength(1)
    const properties = (schemas[0]?.parameters as { properties: Record<string, unknown> }).properties
    expect(Object.keys(properties)).toEqual([
      'output',
      'status',
      'summary',
      'evidence',
      'nextSteps',
      'blocker',
      'decisionKey',
    ])
  })

  it('adds no implicit capability when the package is absent', async () => {
    const { ctx, parent } = await setup({ load: false })
    const { child } = await startChild(ctx, parent)
    expect(ctx.tools.getAll(child).map(schema => schema.name)).not.toContain('report')
    expect((await callReport(ctx, child, 'missing')).isError).toBe(true)
  })

  it('does not imply parent controls and survives a preset-restricted child', async () => {
    const { ctx, parent, adapter } = await setup()

    const started = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'restricted child',
prompt: [{ type: 'text', text: 'restricted child' }],
parent,
agentPreset: 'restricted',

      delivery: 'parent',
      signal: testSignal,
    })
    const child = await vi.waitFor(() => {
      const live = ctx.agents.get(started.childId)
      expect(live).toBeDefined()
      return live as Agent
    })
    // The restricted preset owns the child's exposed tool set: run one child
    // turn and read the tools the adapter actually receives.
    child.followup(createUserMessage({
      content: [{ type: 'text', text: 'restricted child turn' }],
      source: { kind: 'user' },
    }))
    await vi.waitFor(() => {
      expect(adapter.requests.some(request => request.sessionId === child.id)).toBe(true)
    })
    const childRequest = adapter.requests.find(request => request.sessionId === child.id)
    const names = (childRequest?.tools ?? []).map(tool => tool.name)
    expect(names).toContain('report')
    expect(names).not.toContain('send_message')
  })

  it('delivers quiet reports with stable message and sender identities without waking', async () => {
    const { ctx, parent, adapter } = await setup()
    const { started, child } = await startChild(ctx, parent)
    const parentRequests = adapter.requests.filter(request => request.sessionId === parent.id).length
    const enqueues: string[] = []
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent === parent) {
        enqueues.push(agent.inbox.nextTurn.some(queued => queued.id === message.id) ? 'queued' : 'steering')
      }
    })

    const result = await callReport(ctx, child, 'CHILD_FINDING')

    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('report unexpectedly failed')
    const messageId = (result.value as { messageId: string }).messageId
    expect(renderedText(result)).toContain(messageId)
    await vi.waitFor(() => {
      expect(reports(parent)).toEqual([{
        id: messageId,
        text: `Background subagent ${started.childId} reported:\nCHILD_FINDING`,
        sender: started.childId,
      }])
    })
    expect(enqueues).toEqual(['steering'])
    expect(parent.status).toBe('idle')
    expect(adapter.requests.filter(request => request.sessionId === parent.id)).toHaveLength(parentRequests)
  })

  it('delivers next-step reports through waking steering', async () => {
    const { ctx, parent, adapter } = await setup({ config: { reportDelivery: 'next-step' } })
    const { child } = await startChild(ctx, parent)
    const enqueues: string[] = []
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent === parent) {
        enqueues.push(agent.inbox.nextTurn.some(queued => queued.id === message.id) ? 'queued' : 'steering')
      }
    })

    const result = await callReport(ctx, child, 'WAKE_UP')
    expect(result.isError).toBe(false)
    expect(enqueues).toEqual(['steering'])
    await vi.waitFor(() => {
      expect(adapter.requests.some(request => request.sessionId === parent.id)).toBe(true)
    })
  })

  it('batches repeated next-step reports in accepted order', async () => {
    const { ctx, parent, adapter } = await setup({ config: { reportDelivery: 'next-step' } })
    await startHeldParentTurn(parent, adapter)
    const { child } = await startChild(ctx, parent)

    expect((await callReport(ctx, child, 'FIRST')).isError).toBe(false)
    expect((await callReport(ctx, child, 'SECOND')).isError).toBe(false)
    expect(reports(parent).map(report => report.text.split('\n').at(-1))).toEqual(['FIRST', 'SECOND'])
    expect(parent.inbox.nextStep).toHaveLength(2)
  })

  it('keeps a report before the child settlement in one busy-parent batch', async () => {
    const { ctx, parent, adapter } = await setup({ config: { reportDelivery: 'next-step' } })
    await startHeldParentTurn(parent, adapter)
    const { started, child } = await startChild(ctx, parent)

    expect((await callReport(ctx, child, 'ORDERED_REPORT')).isError).toBe(false)
    adapter.release(started.childId)
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })

    expect(parent.inbox.nextStep.map(message => message.source.kind)).toEqual([
      'subagent-report',
      'subagent-settled',
    ])
    expect(parent.inbox.nextTurn).toHaveLength(0)
  })

  it('keeps an accepted report after the child settles', async () => {
    const { ctx, parent, adapter } = await setup()
    const { started, child } = await startChild(ctx, parent)
    expect((await callReport(ctx, child, 'DURABLE_SELECTION')).isError).toBe(false)

    adapter.release()
    await vi.waitFor(() => {
      expect(ctx.agents.get(started.childId) === undefined).toBe(true)
    }, { timeout: 5_000 })
    expect(reports(parent).map(report => report.text)).toEqual([
      `Background subagent ${started.childId} reported:\nDURABLE_SELECTION`,
    ])
  })

  it('routes nested reports exactly one edge upward', async () => {
    const { ctx, parent, adapter } = await setup()
    const { child } = await startChild(ctx, parent, 'outer task')
    const { started: grandchildStart, child: grandchild } = await startChild(ctx, child, 'inner task')

    expect((await callReport(ctx, grandchild, 'FROM_GRANDCHILD')).isError).toBe(false)
    expect(reports(parent)).toEqual([])
    // The intermediate parent's turn is open, so quiet context is pending in
    // its inbox until that turn reaches its next safe log boundary.
    expect(reports(child)).toHaveLength(1)
    adapter.release()
    await vi.waitFor(() => { expect(reports(child)).toHaveLength(1) })
    expect(reports(child)[0]?.sender).toBe(grandchildStart.childId)
    expect(reports(child)[0]?.text).toContain('FROM_GRANDCHILD')
  })

  it('accounts next-step reports delivered to a resident continuable parent', async () => {
    const { ctx, parent, adapter } = await setup({ config: { reportDelivery: 'next-step' } })
    const { child } = await startChild(ctx, parent, 'outer task')
    const { started: grandchildStart, child: grandchild } = await startChild(ctx, child, 'inner task')

    expect((await callReport(ctx, grandchild, 'WAKE_PARENT_CHILD')).isError).toBe(false)
    expect(ctx.agents.get(child.id)).toBe(child)

    adapter.release()
    await vi.waitFor(() => { expect(reports(child)).toHaveLength(1) })
    expect(reports(child)[0]?.sender).toBe(grandchildStart.childId)
    expect(reports(child)[0]?.text).toContain('WAKE_PARENT_CHILD')
  })

  it('normalizes a direct parent send rejection', async () => {
    const { ctx, parent } = await setup()
    const { child } = await startChild(ctx, parent)
    vi.spyOn(parent, 'inject').mockImplementationOnce(() => {
      throw new Error('parent closed during delivery')
    })

    await expect(subagentsReport(ctx).reportFrom(child, [{ type: 'text', text: 'rejected' }], {
      delivery: 'quiet',
      signal: testSignal,
    })).rejects.toMatchObject({ code: 'PARENT_UNAVAILABLE' })
    expect(reports(parent)).toEqual([])
  })

  it('rejects roots, forged same-id senders, absent parents, cancellation, and drain', async () => {
    const { ctx, parent, adapter } = await setup()
    await expect(subagentsReport(ctx).reportFrom(parent, [{ type: 'text', text: 'root' }], {
      delivery: 'quiet',
      signal: testSignal,
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    const disposable = await ctx.agents.create({
      sessionId: SessionId('disposable-parent'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const { child } = await startChild(ctx, disposable.agent)
    const forged = { ...child } as Agent
    await expect(subagentsReport(ctx).reportFrom(forged, [{ type: 'text', text: 'forged' }], {
      delivery: 'quiet',
      signal: testSignal,
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    const aborted = new AbortController()
    aborted.abort()
    expect((await callReport(ctx, child, 'cancelled', aborted.signal)).isError).toBe(true)

    await disposable.dispose()
    expect((await callReport(ctx, child, 'orphaned')).isError).toBe(true)

    adapter.release()
    const draining = ctx.subagents.drainDescendants([child])
    await expect(subagentsReport(ctx).reportFrom(child, [{ type: 'text', text: 'draining' }], {
      delivery: 'quiet',
      signal: testSignal,
    })).rejects.toMatchObject({ code: 'DRAINING' })
    await draining
  })

  it('revokes resident installations and defers later grants to the next Activation', async () => {
    const { ctx, parent, fiber } = await setup()
    const { child } = await startChild(ctx, parent)
    expect(ctx.tools.getAll(child).map(schema => schema.name)).toContain('report')
    expect(await sectionNames(ctx, child)).toContain('tool:report')

    await fiber?.dispose()
    expect(ctx.tools.getAll(child).map(schema => schema.name)).not.toContain('report')
    expect(await sectionNames(ctx, child)).not.toContain('tool:report')
    expect((await callReport(ctx, child, 'revoked')).isError).toBe(true)

    const late = await ctx.plugin(tool, { reportDelivery: 'quiet' })
    expect(ctx.tools.getAll(child).map(schema => schema.name)).not.toContain('report')
    expect(await sectionNames(ctx, child)).not.toContain('tool:report')
    await late.dispose()
  })

  it('rolls back prompt guidance when tool registration fails', async () => {
    const { ctx, parent } = await setup({ load: false })
    const { child } = await startChild(ctx, parent)
    const disposeConflict = registerReportConflict(child)

    expect(() => tool.installReportTool(child.ctx, ctx, 'quiet')).toThrow(/already registered in this scope/)
    expect(await sectionNames(ctx, child)).not.toContain('tool:report')
    disposeConflict()
  })

  it('aggregates a registration failure with a prompt rollback failure', async () => {
    const { ctx, parent } = await setup({ load: false })
    const { child } = await startChild(ctx, parent)
    const disposeConflict = registerReportConflict(child)
    const rollbackFailure = new Error('prompt rollback listener failed')
    let promptChanges = 0
    const off = ctx.on('system-prompt/change', () => {
      promptChanges++
      if (promptChanges === 2) throw rollbackFailure
    })

    let failure: unknown
    try {
      tool.installReportTool(child.ctx, ctx, 'quiet')
    } catch (error: unknown) {
      failure = error
    }
    off()

    expect(failure).toBeInstanceOf(AggregateError)
    if (!(failure instanceof AggregateError)) throw new Error('expected aggregate installation failure')
    expect(failure.errors).toHaveLength(2)
    expect(String(failure.errors[0])).toContain('already registered in this scope')
    expect(failure.errors[1]).toBeInstanceOf(AggregateError)
    expect((failure.errors[1] as AggregateError).errors).toEqual([rollbackFailure])
    expect(await sectionNames(ctx, child)).not.toContain('tool:report')
    disposeConflict()
  })

  it('attempts both revocations and aggregates change-listener failures', async () => {
    const { ctx, parent } = await setup({ load: false })
    const { child } = await startChild(ctx, parent)
    const dispose = tool.installReportTool(child.ctx, ctx, 'quiet')
    const toolFailure = new Error('tool removal listener failed')
    const promptFailure = new Error('prompt removal listener failed')
    const offTool = ctx.on('tools/change', () => { throw toolFailure })
    const offPrompt = ctx.on('system-prompt/change', () => { throw promptFailure })

    let failure: unknown
    try {
      dispose()
    } catch (error: unknown) {
      failure = error
    }
    offPrompt()
    offTool()

    expect(failure).toBeInstanceOf(AggregateError)
    if (!(failure instanceof AggregateError)) throw new Error('expected aggregate revocation failure')
    expect(failure.errors).toHaveLength(2)
    expect(failure.errors.map(error => error instanceof AggregateError ? error.errors : [])).toEqual([
      [toolFailure],
      [promptFailure],
    ])
    expect(ctx.tools.getAll(child).map(schema => schema.name)).not.toContain('report')
    expect(await sectionNames(ctx, child)).not.toContain('tool:report')
  })

  it('scopes the report guidance to the child that owns it', async () => {
    const { ctx, parent } = await setup()
    const { child } = await startChild(ctx, parent, 'first child')
    const { child: sibling } = await startChild(ctx, parent, 'second child')

    const assembly = await ctx.systemPrompt.assemble(assembleContextFor(child))
    const guidance = assembly.sections.find(section => section.name === 'tool:report')
    // Pins the model-visible instruction that makes the return channel a
    // contract rather than an option the child may quietly skip.
    expect(guidance?.text).toContain('Deliver your result with the report tool before you finish')
    expect(guidance?.text).toContain('reporting never ends your turn')

    expect(await sectionNames(ctx, parent)).not.toContain('tool:report')
    // A sibling installs its own copy; neither child can observe the other's.
    expect(await sectionNames(ctx, sibling)).toContain('tool:report')
    expect((await ctx.systemPrompt.assemble()).sections.map(section => section.name))
      .not.toContain('tool:report')
  })

  it('rolls back materialization when a setup contribution revokes itself', async () => {
    const { ctx, parent } = await setup({ load: false })
    const self: { revoke?: () => void } = {}
    self.revoke = subagentsReport(ctx).registerContinuableSetup((childCtx) => {
      const dispose = childCtx.tools.register({
        name: 'racing-report',
        description: 'racing setup',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object', properties: {} }, render: () => [] },
        execute: () => Promise.resolve({}),
      })
      self.revoke?.()
      return dispose
    })

    // 0.2.2 announces session/created at store entry, BEFORE setup
    // contributions run, so the rejected child IS announced first and then
    // disposed by the rollback. The invariant that matters is that nothing
    // resumable survives: every announced session must also be disposed, and
    // `list_agents` must surface no ghost.
    const announced: SessionId[] = []
    const disposed: SessionId[] = []
    const listener = (session: { id: SessionId }): void => { announced.push(session.id) }
    const disposeListener = (session: { id: SessionId }): void => { disposed.push(session.id) }
    const removeListener = ctx.on('session/created', listener)
    const removeDisposeListener = ctx.on('session/disposed', disposeListener)
    await expect(ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'racing child',
prompt: [{ type: 'text', text: 'racing child' }],
parent,

      delivery: 'parent',
      signal: testSignal,
    })).rejects.toMatchObject({ code: 'ACTIVATION_SETUP_REVOKED' })
    removeListener()
    removeDisposeListener()
    expect(announced).toEqual(disposed)
    expect(announced.length).toBeGreaterThan(0)
    expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
  })

  it('rolls back materialization when setup revocation lands before publication', async () => {
    const { ctx, parent } = await setup({ load: false })
    const self: { revoke?: () => void } = {}
    let installed = false
    self.revoke = subagentsReport(ctx).registerContinuableSetup(() => {
      installed = true
      queueMicrotask(() => { self.revoke?.() })
      return () => { installed = false }
    })
    const announced: SessionId[] = []
    const disposed2: SessionId[] = []
    const removeListener = ctx.on('session/created', (session) => { announced.push(session.id) })
    const removeDisposeListener2 = ctx.on('session/disposed', (session) => { disposed2.push(session.id) })

    await expect(ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'revoked child',
prompt: [{ type: 'text', text: 'revoked child' }],
parent,

      delivery: 'parent',
      signal: testSignal,
    })).rejects.toMatchObject({ code: 'ACTIVATION_SETUP_REVOKED' })
    removeListener()
    removeDisposeListener2()
    expect(installed).toBe(false)
    expect(announced).toEqual(disposed2)
    expect(announced.length).toBeGreaterThan(0)
    expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
    expect(ctx.sessions.list()).toEqual([parent.session])
  })

  it('accepts a report into a host-disposing but still-registered parent', async () => {
    const { ctx } = await setup()
    const parentHandle = await ctx.agents.create({
      sessionId: SessionId('disposing-parent'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const { child } = await startChild(ctx, parentHandle.agent)
    // Host-owned disposal starts asynchronously; the parent stays registered
    // until quiescence, and registry presence — not disposal state — is the
    // acceptance gate (pins the README contract).
    const disposing = parentHandle.dispose()
    const accepted = await callReport(ctx, child, 'during-close')
    expect(accepted.isError).toBe(false)
    await disposing
    expect((await callReport(ctx, child, 'after-close')).isError).toBe(true)
  })

  it('keeps the namespace plugin shape and validates its default', () => {
    expect('default' in tool).toBe(false)
    expect(tool.name).toBe('tool-subagent-report')
    expect(tool.inject).toEqual(['subagents', 'tools', 'systemPrompt'])
    // Next-step delivery wakes a parked parent and lets a running parent act at
    // its nearest safe boundary.
    expect(tool.Config({}).reportDelivery).toBe('next-step')
    expect(() => tool.Config({ reportDelivery: 'wakeup' } as never)).toThrow()
    expect(() => tool.Config({ reportDelivery: 'shout' } as never)).toThrow()
  })

  it('wakes the parent under the default configuration', async () => {
    const { ctx, parent, adapter } = await setup({ config: {} })
    const { child } = await startChild(ctx, parent)
    const enqueues: string[] = []
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent === parent) {
        enqueues.push(agent.inbox.nextTurn.some(queued => queued.id === message.id) ? 'queued' : 'steering')
      }
    })

    expect((await callReport(ctx, child, 'DEFAULT_WAKES')).isError).toBe(false)
    expect(enqueues).toEqual(['steering'])
    await vi.waitFor(() => {
      expect(adapter.requests.some(request => request.sessionId === parent.id)).toBe(true)
    })
  })
})

/** Prove report delivery uses ordinary logged user messages (runtime-context snapshots excluded). */
function userTexts(events: readonly SessionEvent[]): string[] {
  return events.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user'
    ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
    : [])
}

describe('dsh-tool-subagent-report result independence', () => {
  it('does not report a final assistant answer automatically or create Jobs', async () => {
    const { ctx, parent, adapter } = await setup()
    const { started } = await startChild(ctx, parent)
    adapter.release()
    await vi.waitFor(() => {
      expect(ctx.agents.get(started.childId) === undefined).toBe(true)
    }, { timeout: 5_000 })

    // The parent does learn the child settled — that account is the
    // continuation service's, carried under its own `subagent-settled` source.
    // Nothing turns the child's final answer into a report it did not send.
    expect(reports(parent)).toEqual([])
    expect(userTexts((await loadStoredSession(ctx.sessionPersistence, started.childId)).events)).toEqual(['child task'])
    expect(ctx.get('jobs')).toBeUndefined()
  })
})

describe('dsh-tool-subagent-report keyed decisions', () => {
  it('records a keyed needs-decision report as an open decision for the parent', async () => {
    const { ctx, parent } = await setup()
    const { child } = await startChild(ctx, parent)

    const result = await ctx.tools.execute({
      calls: [{ type: 'tool-call' as const, id: ToolCallId(`report-decision-${++calls}`), name: 'report', arguments: JSON.stringify({
        output: 'approach A works; approach B needs your call',
        status: 'needs-decision',
        summary: 'Pick between approach A and B',
        evidence: ['A passes all unit tests', 'B is faster but untested'],
        nextSteps: ['Land the chosen approach'],
        decisionKey: 'approach-choice',
      }) }],
      signal: testSignal,
      agent: child,
    }).then(b => b.results[0]!.result)
    expect(result.isError).toBe(false)

    // The parent transcript carries the typed status and the structured arm.
    const delivered = reports(parent).map(report => report.text)
    expect(delivered.some(text => text.includes('[NEEDS DECISION] Pick between approach A and B'))).toBe(true)
    expect(delivered.some(text => text.includes('Evidence:') && text.includes('- A passes all unit tests'))).toBe(true)
    expect(delivered.some(text => text.includes('Next steps:'))).toBe(true)
    expect(delivered.some(text => text.includes('Note: approach A works; approach B needs your call'))).toBe(true)

    const decisions = subagentsReport(ctx).listOpenDecisions(parent)
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({
      childId: child.id,
      key: 'approach-choice',
      status: 'needs-decision',
      summary: 'Pick between approach A and B',
    })

    // Re-reporting the same key refreshes the record instead of duplicating it.
    const again = await ctx.tools.execute({
      calls: [{ type: 'tool-call' as const, id: ToolCallId(`report-decision-${++calls}`), name: 'report', arguments: JSON.stringify({
        status: 'needs-decision',
        summary: 'Pick between approach A and B (still open)',
        decisionKey: 'approach-choice',
      }) }],
      signal: testSignal,
      agent: child,
    }).then(b => b.results[0]!.result)
    expect(again.isError).toBe(false)
    expect(subagentsReport(ctx).listOpenDecisions(parent)).toHaveLength(1)

    // The parent can close the record with the same key.
    expect(subagentsReport(ctx).resolveOpenDecision(parent, child.id, 'approach-choice')).toBe(true)
    expect(subagentsReport(ctx).listOpenDecisions(parent)).toEqual([])
  })

  it('records a blocked report with its blocker and keeps it after the child settles', async () => {
    const { ctx, parent, adapter } = await setup()
    const { started, child } = await startChild(ctx, parent)

    const result = await ctx.tools.execute({
      calls: [{ type: 'tool-call' as const, id: ToolCallId(`report-blocked-${++calls}`), name: 'report', arguments: JSON.stringify({
        status: 'blocked',
        summary: 'Need the API token to continue',
        blocker: 'Credentials for the staging endpoint are missing',
        decisionKey: 'need-token',
      }) }],
      signal: testSignal,
      agent: child,
    }).then(b => b.results[0]!.result)
    expect(result.isError).toBe(false)
    expect(subagentsReport(ctx).listOpenDecisions(parent)).toHaveLength(1)

    adapter.release()
    await vi.waitFor(() => {
      expect(ctx.agents.get(started.childId) === undefined).toBe(true)
    }, { timeout: 5_000 })

    // Settlement does not retract an owed decision: defaults to lazy progress.
    expect(subagentsReport(ctx).listOpenDecisions(parent)[0]).toMatchObject({
      childId: started.childId,
      key: 'need-token',
      status: 'blocked',
    })
  })

  it('rejects a decision-shaped report missing a key or summary, and opens none for plain output', async () => {
    const { ctx, parent } = await setup()
    const { child } = await startChild(ctx, parent)

    const missingKey = await ctx.tools.execute({
      calls: [{ type: 'tool-call' as const, id: ToolCallId(`report-bad-${++calls}`), name: 'report', arguments: JSON.stringify({ status: 'blocked', summary: 'stuck' }) }],
      signal: testSignal,
      agent: child,
    }).then(b => b.results[0]!.result)
    expect(missingKey.isError).toBe(true)

    const missingSummary = await ctx.tools.execute({
      calls: [{ type: 'tool-call' as const, id: ToolCallId(`report-bad-${++calls}`), name: 'report', arguments: JSON.stringify({ status: 'needs-decision', decisionKey: 'k' }) }],
      signal: testSignal,
      agent: child,
    }).then(b => b.results[0]!.result)
    expect(missingSummary.isError).toBe(true)

    const empty = await ctx.tools.execute({
      calls: [{ type: 'tool-call' as const, id: ToolCallId(`report-bad-${++calls}`), name: 'report', arguments: JSON.stringify({}) }],
      signal: testSignal,
      agent: child,
    }).then(b => b.results[0]!.result)
    expect(empty.isError).toBe(true)

    // Plain output reports stay advisory: no ledger records open.
    expect(await callReport(ctx, child, 'plain note')).toMatchObject({ isError: false })
    expect(subagentsReport(ctx).listOpenDecisions(parent)).toEqual([])
  })
})
