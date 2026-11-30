# @hy-sde-org/dsh-orchestration-ledger

面向 DeepSeek Harness 的临时（非 graph）subagent 波次持久化结果台账。安装一个
`OrchestrationLedgerService`（`ctx.orchestrationLedger`）、一个 `ledger` 工具和
`orchestration:ledger` 提示词区块，为普通 subagent 委派记录 plan → execution →
outcome——补上 graph 模式之外缺失的多智能体持久历史。

## 概述

目前只有 graph 模式会把多智能体工作持久化。父代理跑一次普通临时波次——不建
graph、不进 worktree 池的 `subagent` 扇出——其计划、子代理事件、合并、评审结论与
最终结果只存在于会话转录里；宿主一重启历史即丢失。本包给这些波次与其他事件消费者
相同的持久化待遇：

1. **`orchestration/wave` 会话事件** — 每次变更追加一条 log-only 事件（经
   `declare module` 扩展 `SessionEventMap`，`surfaceOp?: never`），携带**变更后的
   完整波次记录**，因此状态经与其他事件消费者相同的 fold 模式在重启后恢复；内存
   投影（或直接对日志 fold）是读路径，内存结构仅缓存 wave id 供查找。
2. **生命周期自动边** — 服务通过 `ctx.on`（无需 inject）观察已发布的
   `subagent/start` / `subagent/end` 事件，向子代理所属父会话的当前开放波次记录
   `start` / `report` 条目（`stopReason` 为 `completed` 时状态 `done`，否则
   `failed`）。没有开放波次时忽略这些边。
3. **`ledger` 工具** — 父代理亲笔步骤（`plan` / `merge` / `review` / `note`）与
   最终结论走 `action` = `begin` | `record` | `complete` | `list`。
4. **提示词区块** — `orchestration:ledger` 说明工作流：宣布计划 → begin 波次 →
   子代理执行（自动边）→ 记录 merge/review → `complete` 给出结论 → `list` 查看开放
   波次。

结构化报告正文（`SubagentReportContent`）**没有观察者接缝**——它以父会话用户消息
形式收件、无回调——所以 report/merge/review 条目走工具；生命周期事件是子代理边的
干净接缝。

## 安装

```bash
pnpm add @hy-sde-org/dsh-orchestration-ledger
```

对等依赖（均已发布，npm 自动解析）：`@deepseek-ai/cordis` `~4.2.0-alpha.1`、
`@deepseek-ai/dsh-session` `^0.2.3-alpha.2`、
`@deepseek-ai/dsh-session-projection` `^0.2.3-alpha.2`、
`@deepseek-ai/dsh-subagent` `^0.2.3-alpha.2`、
`@deepseek-ai/dsh-system-prompt` `^0.2.3-alpha.2`、
`@deepseek-ai/dsh-tools` `^0.2.3-alpha.2`、`@deepseek-ai/schemastery`
`~3.20.0-alpha.1`。

以一条普通宿主行挂载（见包内 `cordis.patch.yml`）：

```yaml
- insert:
    - id: hy-sde-orchestration-ledger
      name: '@hy-sde-org/dsh-orchestration-ledger'
      config:
        sessionId: main
```

行 id 带 `hy-sde-` 前缀，避免与任何自带同名行冲突（重复 loader id 会导致启动失
败）。挂载独立于 subagent 行：没有 subagent 的部署只是永远看不到运行边。

## 配置项（均可选）

| 项 | 默认 | 含义 |
|---|---|---|
| `sessionId` | `main` | 调用方未指明会话时波次记录写入的会话 id。harness 流程中正确值是父会话 id；测试与嵌入方可固定到另一个已存在会话。 |

畸形配置在 LOAD 时报可操作的错误，绝不静默回退。

## API

```ts
import {
  OrchestrationLedgerService,
  OrchestrationLedgerError,
  wavesFromEvents,
  wavesFromState,
  orchestrationLedgerDefinition,
  foldWaveEvent,
  foldWaveEvents,
  emptyLedgerState,
  buildLedgerTool,
  buildLedgerPromptSection,
  Config,
} from '@hy-sde-org/dsh-orchestration-ledger'
```

- `OrchestrationLedgerService` — `ctx.orchestrationLedger` 服务。
  - `beginWave(sessionId, { plan? })` → `waveId`；追加初始整波事件。
  - `recordEvent(waveId, { kind, childId?, status?, summary? }, sessionId?)` —
    向开放波次追加一步协调记录；未知或已关闭的波次抛
    `OrchestrationLedgerError`。
  - `completeWave(waveId, { outcome, summary? }, sessionId?)` — 以
    `outcome` = `completed` | `aborted` | `failed` 关闭开放波次；重复关闭抛错。
  - `waves(sessionId)` — 该会话全部波次（先开放后关闭）；`summarize(sessionId)`
    另加 `openCount` / `completedCount`。
  - `attachProjections(registry)` — 可选；把读路径切换到已注册的投影单元
    （`key: 'orchestration/ledger'`，host-only 键，不走线上
    `SessionProjectionMap`）。不挂投影时服务直接对会话日志 fold——语义等价。
- `wavesFromEvents(events)` / `wavesFromState(state)` — 对原始会话日志快照 /
  投影状态的纯 fold。
- `buildLedgerTool(service)` / `buildLedgerPromptSection()` — 工具与提示词区块；
  `apply` 内部的 `installLedgerSurfaces` 负责接线。
- `name` / `inject` / `apply` — Cordis 插件面（`inject`：`sessions`、`tools`、
  `systemPrompt`；默认导出 `{ name, inject, apply }`）。

## 工作流

```
宣布计划一次
  → ledger begin（计划文本）            → waveId
  → subagent 扇出                       → subagent/start + subagent/end
                                          自动记录
  → 收集子代理、合并                    → ledger record { kind: 'merge' }
  → 评审结论                            → ledger record { kind: 'review', status }
  → ledger complete { outcome, summary }
  → ledger list                         → 开放波次与结论
```

## 已知限制与后续工作

- **报告正文不被观察。** 结构化 `SubagentReportContent` 载荷以收件消息形式到达父
  会话，无回调接缝；只有生命周期边（`start` / `report`）是自动的。父代理亲笔步骤
  走 `ledger` 工具。
- **工具写入所配置会话。** `record` / `complete` 按id命名波次；前一个进程铸造的
  波次需要所配置的 `sessionId` 才能解析。未来版本可改为从日志 fold wave→session
  归属，而非内存缓存。
- **同一父会话一次只开一个波次是约定，不强制。** 自动边落在父会话最近开放的波次。

## 许可

MIT。派生自 DeepSeek Harness 代码库；出处见仓库根目录
`THIRD-PARTY-NOTICES.md`。
