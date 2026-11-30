/** Plugin assembly: config, prompt section, `ledger` tool wiring. @module */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { OrchestrationLedgerError, OrchestrationLedgerService } from './service.ts'
import type { WaveEventKind, WaveId, WaveOutcome } from './types.ts'

/** Plugin configuration. All fields optional. */
export interface LedgerConfig {
  /**
   * Session id wave records are written to when the caller does not name one.
   * The parent session id is the correct value in harness flows; tests and
   * embedders may pin another existing session.
   */
  sessionId?: string
}

/** Schemastery schema validating {@link LedgerConfig} at load time. */
export const Config: z<LedgerConfig> = z.object({
  sessionId: z.union([z.string(), z.never()]).required(false),
})

const SECTION_NAME = 'orchestration:ledger'
const SECTION_ORDER = 130

const KINDS: readonly WaveEventKind[] = ['plan', 'start', 'report', 'merge', 'review', 'note']
const OUTCOMES: readonly WaveOutcome[] = ['completed', 'aborted', 'failed']

function waveLine(wave: { waveId: string; status: string; outcome?: string | undefined; eventCount: number }): string {
  const outcome = wave.outcome === undefined ? '' : ` outcome=${wave.outcome}`
  return `- ${wave.waveId} status=${wave.status}${outcome} events=${wave.eventCount}`
}

function renderLedgerOutput(value: {
  action: string
  text: string
  waves?: { waveId: string; status: string; outcome?: string | undefined; eventCount: number }[]
}): { type: 'text'; text: string } {
  const lines = [`ledger ${value.action}: ${value.text}`]
  if (value.waves !== undefined) {
    for (const wave of value.waves) lines.push(waveLine(wave))
  }
  return { type: 'text', text: lines.join('\n') }
}

/**
 * Build the `ledger` tool: begin/record/complete/list for ad-hoc waves. The
 * runtime auto-records subagent start/end edges; this tool carries the
 * parent-authored steps (plan/merge/review/note) and the final verdict.
 */
export function buildLedgerTool(service: OrchestrationLedgerService) {
  return defineTool({
    name: 'ledger',
    description:
      'Record ad-hoc (non-graph) subagent-wave outcomes in the durable orchestration ledger: begin a wave, record plan/merge/review/note steps, complete with a verdict, or list open waves. Subagent start/end edges are recorded automatically.',
    parameters: {
      action: {
        type: 'string',
        description: 'Ledger operation.',
        enum: ['begin', 'record', 'complete', 'list'],
      },
      waveId: {
        type: 'string',
        description: 'Wave id from a previous begin. Required for record and complete.',
      },
      plan: {
        type: 'string',
        description: 'Plan text for begin.',
      },
      kind: {
        type: 'string',
        description: 'Step kind for record.',
        enum: KINDS.slice() as unknown as string[],
      },
      childId: {
        type: 'string',
        description: 'Child session id the step concerns.',
      },
      status: {
        type: 'string',
        description: 'Step status for record (report-kind steps).',
        enum: ['done', 'progress', 'needs-decision', 'blocked', 'failed'],
      },
      summary: {
        type: 'string',
        description: 'One-line description of the step or the final verdict.',
      },
      outcome: {
        type: 'string',
        description: 'Final verdict for complete.',
        enum: OUTCOMES.slice() as unknown as string[],
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          text: { type: 'string', required: true },
          waves: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                waveId: { type: 'string' },
                status: { type: 'string' },
                outcome: { type: 'string' },
                eventCount: { type: 'number' },
              },
            },
          },
        },
      },
      render: (_args, value) => [renderLedgerOutput(value as never)],
    },
    async execute(args) {
      const { action } = args as { action: string }
      if (action === 'begin') {
        const waveId = service.beginWave(service.defaultSessionId, {
          ...(typeof (args as { plan?: unknown }).plan === 'string'
            ? { plan: (args as { plan: string }).plan }
            : {}),
        })
        return { action, text: waveId, waves: [] }
      }
      if (action === 'list') {
        const summary = service.summarize(service.defaultSessionId)
        return {
          action,
          text:
            summary.openCount === 0 && summary.completedCount === 0
              ? 'no waves recorded'
              : `${summary.openCount} open / ${summary.completedCount} closed`,
          waves: summary.waves.map((wave) => ({
            waveId: wave.waveId,
            status: wave.status,
            ...(wave.outcome === undefined ? {} : { outcome: wave.outcome }),
            eventCount: wave.eventCount,
          })),
        }
      }
      const waveId = (args as { waveId?: unknown }).waveId
      if (typeof waveId !== 'string' || waveId.length === 0) {
        throw new OrchestrationLedgerError(`ledger: action "${action}" requires waveId`)
      }
      if (action === 'record') {
        const rest = args as {
          kind?: unknown
          childId?: unknown
          status?: unknown
          summary?: unknown
        }
        if (typeof rest.kind !== 'string' || !KINDS.includes(rest.kind as WaveEventKind)) {
          throw new OrchestrationLedgerError(`ledger: record requires kind (${KINDS.join('|')})`)
        }
        const wave = service.recordEvent(waveId as WaveId, {
          kind: rest.kind as WaveEventKind,
          ...(typeof rest.childId === 'string' ? { childId: rest.childId } : {}),
          ...(typeof rest.status === 'string'
            ? { status: rest.status as 'done' | 'progress' | 'needs-decision' | 'blocked' | 'failed' }
            : {}),
          ...(typeof rest.summary === 'string' ? { summary: rest.summary } : {}),
        })
        return { action, text: `wave ${waveId} now has ${wave.eventCount} events`, waves: [] }
      }
      if (action === 'complete') {
        const rest = args as { outcome?: unknown; summary?: unknown }
        if (typeof rest.outcome !== 'string' || !OUTCOMES.includes(rest.outcome as WaveOutcome)) {
          throw new OrchestrationLedgerError(`ledger: complete requires outcome (${OUTCOMES.join('|')})`)
        }
        const wave = service.completeWave(waveId as WaveId, {
          outcome: rest.outcome as WaveOutcome,
          ...(typeof rest.summary === 'string' ? { summary: rest.summary } : {}),
        })
        return { action, text: `wave ${waveId} ${wave.status}`, waves: [] }
      }
      throw new OrchestrationLedgerError(`ledger: unknown action "${action}"`)
    },
  })
}

/** Prompt section documenting the wave workflow, in the policy plugin's style. */
export function buildLedgerPromptSection(): { name: string; order: number; text: string } {
  return {
    name: SECTION_NAME,
    order: SECTION_ORDER,
    text: [
      '# Orchestration ledger (ad-hoc subagent waves)',
      '',
      'When you run ad-hoc subagent waves (plain `subagent` delegation, not agent-graph work),',
      'record the outcome arc in the durable ledger so it survives restarts:',
      '',
      '1. Announce the wave plan, then call `ledger` with action `begin` (pass `plan`).',
      '2. Delegate children with `subagent`. Start/end edges are recorded automatically.',
      '3. Collect results; for each child call `ledger` action `record` with kind `report`,',
      '   the `childId`, the child `status`, and a one-line `summary`.',
      '   Record merge and review steps the same way (kinds `merge`/`review`).',
      '4. After the verdict, call `ledger` action `complete` with `outcome`',
      '   (`completed`, `aborted`, or `failed`) and a `summary`.',
      '5. `ledger` action `list` shows open waves and outcomes; use it when resuming work.',
      '',
      'The ledger is bookkeeping only: it never replaces reporting results to the user.',
    ].join('\n'),
  }
}

/** Wire the plugin's tools and prompt section onto a context. */
export function installLedgerSurfaces(ctx: Context, service: OrchestrationLedgerService): void {
  ctx.tools.register(buildLedgerTool(service))
  ctx.systemPrompt.section(buildLedgerPromptSection())
}
