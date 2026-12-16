/**
 * Unit tests for the orchestration policy: config resolution (defaults, invalid
 * input as actionable errors), the fail-closed isolation guard (allowed /
 * rejected / degraded-warning / disabled no-op), and the rendered prompt section
 * (driven by the same config the guards use).
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import llmSlotsPlugin, { resetGlobalModelSlotGate } from '@hy-sde-org/dsh-llm-slots'
import policyPackage, {
  DEFAULT_POLICY_CONFIG,
  OrchestrationPolicyError,
  OrchestrationPolicyService,
  buildOrchestrationPromptSection,
  buildReportingRules,
  resolveFanOutCap,
  resolvePolicyConfig,
  resolvePosture,
} from '../src/index.ts'

describe('resolvePolicyConfig', () => {
  it('defaults to disabled with the documented knobs', () => {
    expect(resolvePolicyConfig()).toEqual(DEFAULT_POLICY_CONFIG)
    expect(DEFAULT_POLICY_CONFIG).toMatchObject({
      enabled: false,
      defaultMode: 'parallel',
      maxFanOut: 3,
      isolation: 'required',
      enforceWorkspace: true,
      announcePlan: true,
    })
    expect(DEFAULT_POLICY_CONFIG.serializeReasons).toHaveLength(4)
  })

  it('resolves partial config over the defaults', () => {
    const resolved = resolvePolicyConfig({ enabled: true, maxFanOut: 3, isolation: 'suggested' })
    expect(resolved).toMatchObject({ enabled: true, maxFanOut: 3, isolation: 'suggested', defaultMode: 'parallel' })
  })

  it('rejects malformed maxFanOut with an actionable message', () => {
    expect(() => resolvePolicyConfig({ maxFanOut: 0 })).toThrow(/maxFanOut.*positive integer/)
    expect(() => resolvePolicyConfig({ maxFanOut: 1.5 })).toThrow(/maxFanOut.*positive integer/)
  })

  it('rejects an unknown isolation mode', () => {
    expect(() => resolvePolicyConfig({ isolation: 'nonsense' as never })).toThrow(/'required' or 'suggested'/)
  })

  it('rejects an unknown serialize reason (never silently ignores)', () => {
    expect(() => resolvePolicyConfig({ serializeReasons: ['same-file-edit', 'mood' as never] }))
      .toThrow(/unknown serialize reason.*mood/)
  })
})

describe('OrchestrationPolicyService.assertWorkspace', () => {
  async function withService(
    config: Parameters<typeof resolvePolicyConfig>[0],
    run: (service: OrchestrationPolicyService, ctx: Context) => Promise<void>,
  ): Promise<void> {
    const ctx = new Context()
    try {
      const service = new OrchestrationPolicyService(ctx, config)
      await run(service, ctx)
    } finally {
      await ctx.fiber.dispose()
    }
  }

  it('is a no-op when disabled (default)', async () => {
    await withService({}, async (service) => {
      expect(service.assertWorkspace(undefined, true)).toBeUndefined()
    })
  })

  it('rejects a workspace-less start when enabled + required + capable provider (fail-closed)', async () => {
    await withService({ enabled: true }, async (service) => {
      expect(() => service.assertWorkspace(undefined, true)).toThrow(OrchestrationPolicyError)
      expect(() => service.assertWorkspace(undefined, true)).toThrow(/worktree acquire.*workspace/)
    })
  })

  it('allows a start carrying an isolated workspace', async () => {
    await withService({ enabled: true }, async (service) => {
      expect(service.assertWorkspace('/pool/repo-x/1', true)).toBeUndefined()
    })
  })

  it('degrades to a REPORTED warning (never silent) when the provider cannot isolate', async () => {
    await withService({ enabled: true }, async (service) => {
      const warning = service.assertWorkspace(undefined, false)
      expect(warning).toMatch(/cannot honor `workspace`/)
      expect(warning).toMatch(/in-process provider/)
    })
  })

  it('relaxes when isolation is suggested or enforcement is off', async () => {
    await withService({ enabled: true, isolation: 'suggested' }, async (service) => {
      expect(service.assertWorkspace(undefined, true)).toBeUndefined()
    })
    await withService({ enabled: true, enforceWorkspace: false }, async (service) => {
      expect(service.assertWorkspace(undefined, true)).toBeUndefined()
    })
  })
})

describe('buildOrchestrationPromptSection', () => {
  it('renders an empty section when disabled', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig())
    expect(section.name).toBe('orchestration:policy')
    expect(section.order).toBe(129)
    expect(section.text).toBe('')
  })

  it('renders the fan-out procedure from config when enabled', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({ enabled: true, maxFanOut: 3 }))
    const text = section.text
    expect(text).toContain('# Orchestration policy (parallelize-by-default)')
    expect(text).toContain('up to 3 per wave')
    expect(text).toContain('worktree acquire --branch')
    expect(text).toContain('`workspace` set to a `worktree acquire` path')
    expect(text).toContain('fail-closed')
    expect(text).toContain('same-file-edit')
    expect(text).toContain('Announce the plan once')
  })

  it('renders the relaxed isolation + serial default wording when configured', () => {
    const serial = buildOrchestrationPromptSection(resolvePolicyConfig({ enabled: true, defaultMode: 'serial' }))
    expect(serial.text).toContain('Run work serially unless')
    const suggested = buildOrchestrationPromptSection(resolvePolicyConfig({ enabled: true, isolation: 'suggested' }))
    expect(suggested.text).toContain('guard does not enforce it')
  })

  it('omits the announce paragraph when announcePlan is off', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({ enabled: true, announcePlan: false }))
    expect(section.text).not.toContain('Announce the plan once')
  })
})

describe('plugin mount', () => {
  it('registers the service and the prompt section through the plugin', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(policyPackage, { enabled: true, maxFanOut: 2 })
      const service = ctx.get('orchestrationPolicy') as OrchestrationPolicyService | undefined
      expect(service).toBeDefined()
      expect(service!.config.maxFanOut).toBe(2)
      // The assembled prompt carries the rendered policy text.
      const assembly = await ctx.systemPrompt.assemble()
      const policySection = assembly.sections.find(section => section.name === 'orchestration:policy')
      expect(policySection?.text).toContain('up to 2 per wave')
      // The guard is live through the mounted service.
      expect(() => service!.assertWorkspace(undefined, true)).toThrow(OrchestrationPolicyError)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('malformed config fails at load, not at first start', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      let failure: unknown
      try {
        await ctx.plugin(policyPackage, { maxFanOut: -1 })
      } catch (error: unknown) {
        failure = error
      }
      expect(String(failure)).toContain('maxFanOut')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('reviewGate config resolution', () => {
  it('defaults the gate active under the sad posture when the policy is enabled', () => {
    const resolved = resolvePolicyConfig({ enabled: true })
    expect(resolved.reviewGate).toEqual({
      enabled: true,
      default: 'review-gated',
      posture: {},
      requireVerdict: 'ship',
      maxReviewPasses: 3,
      onUnavailable: 'block',
    })
    expect(resolved.scoutPolicy.knowledgeOnly).toHaveLength(5)
  })

  it('resolves a partial reviewGate + scoutPolicy over the defaults', () => {
    const resolved = resolvePolicyConfig({
      enabled: true,
      reviewGate: { default: 'fast', posture: { '/trusted': 'fast', '/gated': 'review-gated', '*': 'review-gated' }, maxReviewPasses: 5, onUnavailable: 'warn' },
      scoutPolicy: { knowledgeOnly: ['diagnose', 'audit'] },
    })
    expect(resolved.reviewGate.enabled).toBe(true)
    expect(resolved.reviewGate.default).toBe('fast')
    expect(resolved.reviewGate.onUnavailable).toBe('warn')
    expect(resolved.reviewGate.maxReviewPasses).toBe(5)
    expect(resolved.reviewGate.requireVerdict).toBe('ship')
    expect(resolved.scoutPolicy.knowledgeOnly).toEqual(['diagnose', 'audit'])
  })

  it('rejects malformed reviewGate config with actionable messages', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ reviewGate: { enabled: 'yes' } }, 'reviewGate.enabled'],
      [{ reviewGate: { maxReviewPasses: 0 } }, 'reviewGate.maxReviewPasses'],
      [{ reviewGate: { maxReviewPasses: 1.5 } }, 'reviewGate.maxReviewPasses'],
      [{ reviewGate: { default: 'strict' } }, 'reviewGate.default'],
      [{ reviewGate: { posture: { '/x': 'sometimes' } } }, 'posture for "/x"'],
      [{ reviewGate: { requireVerdict: 'approve' } }, 'reviewGate.requireVerdict'],
      [{ reviewGate: { onUnavailable: 'ignore' } }, 'reviewGate.onUnavailable'],
      [{ reviewGate: 'on' }, 'reviewGate'],
      [{ scoutPolicy: { knowledgeOnly: 'investigate' } }, 'knowledgeOnly'],
    ]
    for (const [config, needle] of cases) {
      let failure: unknown
      try {
        resolvePolicyConfig(config)
      } catch (error: unknown) {
        failure = error
      }
      expect(String(failure), JSON.stringify(config)).toContain(needle)
    }
  })
})

describe('resolvePosture', () => {
  it('picks the most specific matching prefix, then *, then the default', () => {
    const posture = { '/a': 'fast', '/a/b': 'review-gated', '*': 'review-gated' } as const
    expect(resolvePosture(posture, '/a/b/c', 'review-gated')).toBe('review-gated')
    expect(resolvePosture(posture, '/a/x', 'review-gated')).toBe('fast')
    expect(resolvePosture(posture, '/z', 'review-gated')).toBe('review-gated')
    expect(resolvePosture({}, '/z', 'fast')).toBe('fast')
    expect(resolvePosture({ '*': 'fast' }, '/z', 'review-gated')).toBe('fast')
  })
})

describe('P2 prompt rendering', () => {
  it('renders the quality-gate rule and scout guidance when the policy is enabled', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({
      enabled: true,
      scoutPolicy: { knowledgeOnly: ['audit'] },
    }))
    expect(section.text).toContain('Quality gate')
    expect(section.text).toContain('review { target: "staged"')
    expect(section.text).toContain('blocking P0–P2')
    expect(section.text).toContain('non-blocking P3')
    expect(section.text).toContain('at most 3 total review passes')
    expect(section.text).toContain('stop autonomous work')
    expect(section.text).toContain('refuses another staged review after `ship`')
    expect(section.text).toContain('commit_apply --push')
    expect(section.text).toContain('explicit `fast` posture')
    expect(section.text).toContain('Knowledge-only intents (audit)')
  })

  it('omits the gate rule when reviewGate.enabled is false (scout guidance stays)', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({
      enabled: true,
      reviewGate: { enabled: false },
    }))
    expect(section.text).not.toContain('Quality gate')
    expect(section.text).toContain('Knowledge-only intents')
  })

  it('renders every serialize reason with its description', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({ enabled: true }))
    expect(section.text).toContain('same-file-edit: two chunks edit the same file')
    expect(section.text).toContain('incompatible-concurrency: both rework the same subsystem in conflicting ways')
  })
})

describe('P3 reporting', () => {
  it("buildReportingRules is empty under verbose mode (today's behavior)", () => {
    expect(buildReportingRules({ mode: 'verbose', includePerTask: 'summary', forbiddenTerms: ['x'] })).toEqual([])
  })

  it('renders the contract: ONE block per wave, needs-you taxonomy, forbidden terms, summary per-task', () => {
    const rules = buildReportingRules({
      mode: 'outcomes',
      includePerTask: 'summary',
      forbiddenTerms: ['subagent', 'workspace'],
    })
    expect(rules[0]).toContain('ONE block')
    expect(rules[0]).toContain('after each wave')
    expect(rules[1]).toContain('a decision, a blocker, a credential need, or a review-ready result')
    expect(rules[2]).toContain('one line per task')
    expect(rules[3]).toContain('subagent, workspace')
    expect(rules[3]).toContain("don't dump")
    expect(rules[4]).toContain('FINAL response must stand alone')
    expect(rules[5]).toContain('Never relay child transcripts')
  })

  it('switches per-task detail to detail blocks', () => {
    const rules = buildReportingRules({
      mode: 'outcomes',
      includePerTask: 'detail',
      forbiddenTerms: [],
    })
    expect(rules[2]).toContain('detail block per task')
    expect(rules[3]).toContain('none by configuration')
  })

  it('renders the reporting block from config (outcomes default) with default forbidden terms', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({ enabled: true }))
    expect(section.text).toContain('6. Report OUTCOMES, not mechanics')
    expect(section.text).toContain('subagent, workspace, lease, worktree, pool, continuation, provider')
    expect(section.text).toContain('one line per task in the wave summary')
  })

  it('omits only the reporting block under reporting.mode verbose', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({
      enabled: true,
      reporting: { mode: 'verbose' },
    }))
    expect(section.text).not.toContain('Report OUTCOMES')
    expect(section.text).toContain('Quality gate')
    expect(section.text).toContain('Knowledge-only intents')
  })

  it('renumbers the reporting block when the gate is disabled', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({
      enabled: true,
      reviewGate: { enabled: false },
    }))
    expect(section.text).toContain('5. Report OUTCOMES, not mechanics')
    expect(section.text).not.toContain('6. Report')
  })

  it('rejects malformed reporting config at load', () => {
    expect(() => resolvePolicyConfig({ enabled: true, reporting: 'on' as never })).toThrow(/reporting.*must be an object/)
    expect(() => resolvePolicyConfig({ enabled: true, reporting: { mode: 'chatty' as never } })).toThrow(/reporting\.mode/)
    expect(() => resolvePolicyConfig({ enabled: true, reporting: { includePerTask: 'full' as never } })).toThrow(/includePerTask/)
    expect(() => resolvePolicyConfig({ enabled: true, reporting: { forbiddenTerms: [42 as never] } })).toThrow(/forbiddenTerms/)
  })

  it('uses configured forbidden terms verbatim and defaults when absent', () => {
    expect(resolvePolicyConfig({ enabled: true }).reporting.forbiddenTerms).toEqual([
      'subagent', 'workspace', 'lease', 'worktree', 'pool', 'continuation', 'provider',
    ])
    const custom = resolvePolicyConfig({ enabled: true, reporting: { forbiddenTerms: ['qemu'] } })
    expect(custom.reporting.forbiddenTerms).toEqual(['qemu'])
    const section = buildOrchestrationPromptSection(custom)
    expect(section.text).toContain('qemu')
  })
})

describe('P4 capacity-aware fan-out (resolveFanOutCap)', () => {
  const fixedConfig = { maxFanOut: 5, maxFanOutMode: 'fixed' as const }
  const autoConfig = { maxFanOut: 3, maxFanOutMode: 'auto' as const }

  it('returns the fixed cap unchanged regardless of stats', () => {
    expect(resolveFanOutCap(undefined, fixedConfig)).toBe(5)
    expect(resolveFanOutCap({ enabled: true, capacity: 64, running: 0 }, fixedConfig)).toBe(5)
    expect(resolveFanOutCap({ enabled: false, capacity: 2, running: 2 }, fixedConfig)).toBe(5)
  })

  it('auto derives floor(capacity - running) from an enabled snapshot', () => {
    expect(resolveFanOutCap({ enabled: true, capacity: 16, running: 13 }, autoConfig)).toBe(3)
    expect(resolveFanOutCap({ enabled: true, capacity: 16.9, running: 13 }, autoConfig)).toBe(3)
    expect(resolveFanOutCap({ enabled: true, capacity: 10, running: 0 }, autoConfig)).toBe(8)
  })

  it('auto falls back to the configured cap without usable stats', () => {
    expect(resolveFanOutCap(undefined, autoConfig)).toBe(3)
    expect(resolveFanOutCap(null as never, autoConfig)).toBe(3)
    expect(resolveFanOutCap({ enabled: false, capacity: 10, running: 0 }, autoConfig)).toBe(3)
    expect(resolveFanOutCap({ enabled: true, capacity: Number.NaN, running: 0 }, autoConfig)).toBe(3)
    expect(resolveFanOutCap({ enabled: true, capacity: Number.POSITIVE_INFINITY, running: 0 }, autoConfig)).toBe(3)
    // A structurally-conforming-but-exotic snapshot still falls back safely.
    expect(resolveFanOutCap({ enabled: true, capacity: undefined as never, running: 0 }, autoConfig)).toBe(3)
  })

  it('auto clamps to [1, 8] including negative free capacity', () => {
    expect(resolveFanOutCap({ enabled: true, capacity: 20, running: 4 }, autoConfig)).toBe(8)
    expect(resolveFanOutCap({ enabled: true, capacity: 4, running: 7 }, autoConfig)).toBe(1)
    expect(resolveFanOutCap({ enabled: true, capacity: 2, running: 1 }, autoConfig)).toBe(1)
  })
})

describe('P4 prompt rendering under maxFanOut: auto', () => {
  it('renders the resolved concrete cap in the fan-out rule', () => {
    const section = buildOrchestrationPromptSection(
      resolvePolicyConfig({ enabled: true, maxFanOut: 'auto' }),
      { enabled: true, capacity: 10, running: 0 },
    )
    expect(section.text).toContain('up to 8 per wave')
    expect(section.text).toContain("capacity-aware `maxFanOut: 'auto'`")
    expect(section.text).toContain('fallback 3 when admission stats are unavailable')
  })

  it('renders the fallback cap when stats are unavailable', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({ enabled: true, maxFanOut: 'auto' }))
    expect(section.text).toContain('up to 3 per wave')
    expect(section.text).toContain('fallback 3')
  })

  it('keeps the fixed-cap wording identical when auto is not set', () => {
    const section = buildOrchestrationPromptSection(resolvePolicyConfig({ enabled: true, maxFanOut: 3 }))
    expect(section.text).toContain('up to 3 per wave')
    expect(section.text).not.toContain('capacity-aware')
  })

  it('resolves maxFanOut mode + fallback through resolvePolicyConfig', () => {
    const auto = resolvePolicyConfig({ enabled: true, maxFanOut: 'auto' })
    expect(auto.maxFanOutMode).toBe('auto')
    expect(auto.maxFanOut).toBe(3)
    const fixed = resolvePolicyConfig({ enabled: true, maxFanOut: 4 })
    expect(fixed.maxFanOutMode).toBe('fixed')
    expect(fixed.maxFanOut).toBe(4)
    const defaulted = resolvePolicyConfig({ enabled: true })
    expect(defaulted.maxFanOutMode).toBe('fixed')
    expect(defaulted.maxFanOut).toBe(3)
    expect(() => resolvePolicyConfig({ maxFanOut: 'sometimes' as never })).toThrow(/positive integer or 'auto'/)
  })
})

describe('P4 mount with the real llm-slots admission gate', () => {
  beforeEach(() => {
    resetGlobalModelSlotGate()
  })

  async function mountPolicy(config: Parameters<typeof resolvePolicyConfig>[0] = {}): Promise<Context> {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(llmSlotsPlugin, { capacity: 10 })
    await ctx.plugin(policyPackage, config)
    return ctx
  }

  it('auto resolves the cap from live modelSlots stats at section render time', async () => {
    const ctx = await mountPolicy({ enabled: true, maxFanOut: 'auto' })
    try {
      expect(ctx.modelSlots.stats()).toEqual({ enabled: true, capacity: 10, running: 0, waiting: 0, acquiredTotal: 0 })
      const assembly = await ctx.systemPrompt.assemble()
      const policySection = assembly.sections.find(section => section.name === 'orchestration:policy')
      expect(policySection?.text).toContain('up to 8 per wave') // floor(10 - 0) → clamped 8
      ctx.modelSlots.setCapacity(6)
      const shrunk = await ctx.systemPrompt.assemble()
      const shrunkSection = shrunk.sections.find(section => section.name === 'orchestration:policy')
      expect(shrunkSection?.text).toContain('up to 6 per wave') // floor(6 - 0) = 6
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('auto falls back to 3 when admission is disabled at render time', async () => {
    const ctx = await mountPolicy({ enabled: true, maxFanOut: 'auto' })
    try {
      ctx.modelSlots.setEnabled(false)
      const assembly = await ctx.systemPrompt.assemble()
      const policySection = assembly.sections.find(section => section.name === 'orchestration:policy')
      expect(policySection?.text).toContain('up to 3 per wave')
      expect(policySection?.text).toContain('fallback 3')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps the fixed cap when maxFanOut is a number (llm-slots mounted but unused)', async () => {
    const ctx = await mountPolicy({ enabled: true, maxFanOut: 2 })
    try {
      const assembly = await ctx.systemPrompt.assemble()
      const policySection = assembly.sections.find(section => section.name === 'orchestration:policy')
      expect(policySection?.text).toContain('up to 2 per wave')
      expect(policySection?.text).not.toContain('capacity-aware')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps the policy standalone: no modelSlots service → fallback cap, no throw', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(policyPackage, { enabled: true, maxFanOut: 'auto' })
      const service = ctx.get('orchestrationPolicy') as OrchestrationPolicyService | undefined
      expect(service).toBeDefined()
      const assembly = await ctx.systemPrompt.assemble()
      const policySection = assembly.sections.find(section => section.name === 'orchestration:policy')
      expect(policySection?.text).toContain('up to 3 per wave')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
