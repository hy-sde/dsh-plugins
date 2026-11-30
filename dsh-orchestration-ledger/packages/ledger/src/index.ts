/**
 * @hy-sde-org/dsh-orchestration-ledger — durable outcome ledger for ad-hoc
 * (non-graph) subagent waves. @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { OrchestrationLedgerService } from './service.ts'
import { Config, installLedgerSurfaces } from './plugin.ts'
import type { LedgerConfig } from './plugin.ts'

export { OrchestrationLedgerError, OrchestrationLedgerService, wavesFromEvents, wavesFromState } from './service.ts'
export { orchestrationLedgerDefinition, foldWaveEvent, foldWaveEvents, emptyLedgerState } from './projection.ts'
export { buildLedgerTool, buildLedgerPromptSection, Config } from './plugin.ts'
export type { LedgerConfig } from './plugin.ts'
export type {
  OrchestrationWave,
  OrchestrationWaveEvent,
  OrchestrationWaveEventData,
  OrchestrationLedgerSummary,
  WaveEventKind,
  WaveStatus,
  WaveOutcome,
  WaveId,
  BeginWaveOptions,
  RecordEventOptions,
  CompleteWaveOptions,
} from './types.ts'
export type { OrchestrationLedgerProjectionState } from './projection.ts'

/** Plugin name announced to the Cordis loader. */
export const name = 'orchestration-ledger'

/** Cordis services this plugin reads. */
export const inject = ['sessions', 'tools', 'systemPrompt'] as const

/**
 * Apply the plugin: resolve config, install the ledger service, lifecycle
 * hooks, the `ledger` tool, and the prompt section.
 */
export function apply(ctx: Context, config: LedgerConfig = {}): void {
  const { sessionId } = Config(config) as LedgerConfig
  const service = new OrchestrationLedgerService(ctx, sessionId === undefined ? {} : { sessionId })
  installLedgerSurfaces(ctx, service)
}

export default { name, inject, apply }
