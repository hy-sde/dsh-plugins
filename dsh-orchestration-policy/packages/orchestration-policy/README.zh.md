# @hy-sde-org/dsh-orchestration-policy

[English](README.md) | 中文

DeepSeek Harness 的 parallelize-by-default 编排策略插件：配置驱动的扇出规则、
fail-closed 的任务隔离守卫、review-gate 姿态解析，以及渲染出的
`orchestration:policy` 系统提示词小节（[firstmate](https://github.com/kunchenguid/firstmate)
的 dispatch-profile 形态）。

以 `@hy-sde-org/dsh-orchestration-policy` 独立发布；对应
[hy-sde deepseek-harness fork](https://github.com/hy-sde/deepseek-harness)
中的 `@deepseek-ai/dsh-orchestration-policy`（该 fork 从未发布到 npm）。

## 概述

当一个请求可以分解为相互独立的块时，agent 将它们扇出为隔离的任务子代理
（`worktree acquire --branch` → `subagent { workspace }`），直到配置的上限，
仅在有真实依赖时串行执行。策略由五部分组成：

1. **策略文本** —— `orchestration:policy` 系统提示词小节，由与守卫*相同的配置*
   渲染，文本与执行不会漂移。
2. **配置旋钮** —— 全部可选，默认值见下表。整个策略在 `enabled: true` 之前
   **完全惰性**：默认关闭保证现有行为逐字节稳定，直到部署方显式开启。
3. **接缝守卫** —— 可选的 `ctx.orchestrationPolicy` 服务。`tool-subagent`
   通过 `ctx.get`（绝不 `inject`）读取它，因此挂载本插件是启用执行的*唯一*
   方式。在 `isolation: required` 下，未带隔离 `workspace` 启动的任务子代理
   会被**拒绝**并给出可操作的修复提示（fail-closed）；无法支持 `workspace`
   的 provider 降级为一条上报的警告，绝不静默忽略。
4. **同质量门（P2）** —— 策略启用时 review gate 一并生效（可用
   `reviewGate.enabled: false` 退出）。默认 `review-gated` 姿态下，
   `commit_apply --push` 在 `review { target: "staged" }` 对当前暂存范围返回
   `ship` 之前**被拒绝**。`ship` 终结当前周期；`reject` 后只修 P0–P2，
   重试不超过 `reviewGate.maxReviewPasses`；P3 转为后续任务。只有显式的
   `fast` 姿态条目可以跳过门 —— 绝不推断信任。
5. **汇报结果而非过程（P3）** —— 面向 captain 的行文遵循结果契约（每波一个
   汇报块；每个"需要你"项是一次决策、阻塞、凭证需求或评审就绪结果；机制类
   词汇翻译或省略；细节按需提供；最终回复必须自包含地复述结果，子代理输出
   绝不原样转述 —— 阅读它作为证据，然后报告结论）。

## 安装

```bash
pnpm add @hy-sde-org/dsh-orchestration-policy
```

Peer 依赖：`@deepseek-ai/cordis` `~4.2.0-alpha.1` 与
`@deepseek-ai/dsh-system-prompt` `^0.2.3-alpha.2`（均已发布）。

挂载在 `@deepseek-ai/dsh-tool-subagent` 与 `worktree` 工具
（`@hy-sde-org/dsh-tool-git`）旁边，组成希望默认并行的部署：

```yaml
- name: '@deepseek-ai/dsh-subagent'
- name: '@deepseek-ai/dsh-git'
- name: '@hy-sde-org/dsh-tool-git'
- name: '@deepseek-ai/dsh-tool-subagent'
  config:
    provider: spawn
- name: '@hy-sde-org/dsh-orchestration-policy'
  config:
    enabled: true
```

## 配置旋钮（全部可选）

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `false` | 总开关：守卫与提示词文本在 `true` 之前保持惰性。 |
| `defaultMode` | `parallel` | 可分解工作的姿态：`parallel`（默认）或 `serial`。 |
| `maxFanOut` | `3` | 单个扇出波次的上限；超出部分作为后续波次。数字固定上限；`'auto'` 依据 llm-slots 实时准入预算定容（`floor(capacity - running)` 收敛到 `[1, 8]`；`modelSlots` 服务缺失或准入关闭时回退 `3`）。渲染出的策略文本始终写明解析后的具体上限。 |
| `isolation` | `required` | `required` = fail-closed 隔离；`suggested` = 仅提示词引导。 |
| `enforceWorkspace` | `true` | `isolation: required` 时接缝守卫是否强制隔离。 |
| `serializeReasons` | 全部四种 | 允许串行的理由：`same-file-edit`、`semantic-dependency`、`shared-mutable-state`、`incompatible-concurrency`。 |
| `announcePlan` | `true` | 派发波次前向 captain 展示一次计划摘要。 |
| `reviewGate.enabled` | `active` | 策略启用时门即生效；`false` 退出。 |
| `reviewGate.maxReviewPasses` | `3` | 单个仓库 HEAD 的暂存评审次数上限；达到上限或已 `ship` 后评审工具拒绝再调用。 |
| `reviewGate.default` | `review-gated` | 未显式配置的仓库的常备姿态。 |
| `reviewGate.posture` | `{}` | 按仓库根路径前缀的显式常备姿态（`*` = 全局；最长前缀胜出）。宿主持有的配置 —— 绝不放在仓库文件里。 |
| `reviewGate.requireVerdict` | `ship` | 当前唯一放行推送的裁定。 |
| `reviewGate.onUnavailable` | `block` | 无当前 `ship` 裁定时：`block`（fail-closed 拒绝）或 `warn`（响亮降级）。两种模式下 `reject` 一律阻塞。 |
| `scoutPolicy.knowledgeOnly` | 五个标签 | 输出为侦察笔记而非 PR 形态变更的意图标签（仅提示词引导）。 |
| `reporting.mode` | `outcomes` | 面向 captain 的行文遵循结果契约；`verbose` = 现有行为（调试用）。 |
| `reporting.includePerTask` | `summary` | 单块波次汇报中的每任务细节：`summary`（每任务一行）或 `detail`（块）。 |
| `reporting.forbiddenTerms` | 七个词 | 面向 captain 行文中翻译或省略的机制类词汇（默认：subagent、workspace、lease、worktree、pool、continuation、provider）。 |

**优先级固定**（firstmate 优先级）：当下显式的 captain 指令 > 配置的规则 >
配置的默认 > 内建默认。
**畸形配置在加载时失败**并给出可操作的信息 —— 绝不静默忽略或绕过。

## API

```ts
import {
  resolvePolicyConfig,
  resolveFanOutCap,
  OrchestrationPolicyError,
  buildOrchestrationPromptSection,
  buildReportingRules,
  DEFAULT_POLICY_CONFIG,
  SERIALIZE_REASONS,
} from '@hy-sde-org/dsh-orchestration-policy'
```

- `resolvePolicyConfig(config?)` —— 校验并解析部分配置；畸形输入抛出可操作的
  错误（绝不静默回退）。
- `resolvePosture(posture, repoRoot, defaultPosture)` —— 最长匹配前缀胜出，
  其次 `*`，最后默认值（`review-gated`）。
- `resolveFanOutCap(stats, config)` —— `maxFanOut: 'auto'` 的纯函数定容解析器：
  `floor(capacity - running)` 收敛到 `[1, 8]`，准入快照缺失、关闭或含非有限值
  时回退到配置的上限。无需运行时即可单测。
- `OrchestrationPolicyService` —— 可选的 `ctx.orchestrationPolicy` 服务；
  `assertWorkspace(workspace, providerCanIsolate)` 在 provider 无法隔离时返回
  警告字符串，允许时返回 `undefined`，违反 `isolation: required` 时抛出
  `OrchestrationPolicyError`。
- `buildOrchestrationPromptSection(config, stats?)` / `buildReportingRules(config)` ——
  渲染出的 `orchestration:policy` 小节与 P3 汇报规则。将 llm-slots 准入快照作为
  小节构造器的第二个参数即可渲染解析后的 `maxFanOut: 'auto'` 上限；在 `'auto'`
  挂载下插件于每次提示词组装时用实时统计重新渲染该小节。
- `name` / `inject` / `apply` —— Cordis 插件面（默认导出为
  `{ name, inject, apply }`）。

## 守卫语义矩阵

| 策略状态 | Provider 可隔离 | 给定 `workspace` | 结果 |
|---|---|---|---|
| 未挂载 / `enabled: false` | 任意 | 任意 | 无操作（现有行为） |
| `required` + `enforceWorkspace` | 是 | 否 | **抛出** `OrchestrationPolicyError`（修复：`worktree acquire` → 传入 `path`） |
| `required` + `enforceWorkspace` | 否 | 否 | **返回警告字符串**（调用方在工具输出中呈现） |
| `required` + `enforceWorkspace` | 任意 | 是 | 放行 |
| `suggested` 或 `enforceWorkspace: false` | 任意 | 任意 | 无操作（仅提示词引导） |

守卫位于面向模型的 `tool-subagent` 接缝（一次性与可延续启动均覆盖）。
SDK/ACP/API 路径不经过该工具，不会见到守卫。

## 已知限制与后续工作

- **评审周期状态在进程内。** 评审工具在宿主运行期间对每个仓库 HEAD 执行次数
  上限与终态 `ship`；宿主重启会重置计数器，推送门保持 fail-closed。
- **能力不足的 provider 只警告不失败。** 进程外后端降级为上报的警告；需要硬
  失败时在组合层强制（`isolation: required` 配进程内 provider）。
- **裁定在进程内。** 宿主重启会清空裁定，门控部署重启后须重新评审才能放行
  推送。
- **姿态是宿主配置。** 按仓库的 `fast` 退出项放在策略配置行；仓库可写的姿态
  文件是注入面。
- **汇报仅为策略文本。** 结果契约约束面向 captain 的最终消息；没有渲染接缝。
  若汇报漂移，收紧 `forbiddenTerms` / `includePerTask`。

## 许可

MIT。衍生自 DeepSeek Harness 代码库；出处见
`THIRD-PARTY-NOTICES.md`。
