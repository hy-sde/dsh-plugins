# @hy-sde-org/dsh-logseq-memory-sync

宿主侧 cordis 插件：把 DeepSeek Harness 的 agent memory 以人类可读的文本呈现在
Logseq DB-version 图谱中，并把在 Logseq 中做出的人类编辑回收到记忆库。

## 为什么

Agent memory 基于 SQLite，对人不可见；Logseq 同样基于 SQLite，却对人非常可见。
本插件在不触碰任何一方文件格式的前提下桥接两者：只通过 Logseq 的 db-worker RPC
（`POST /v1/invoke`、`GET /v1/events`）与 harness 的 memory seam
（`ctx.memory.edit`）通信。memory 后端保持 `local`，原有的 retain/recall/
memory_edit 工具行为不变。

## 工作原理

**投影（agent → Logseq）。** 收到 `memory/change` 事件后（按项目去抖动），插件
直接读取 `~/.dsh/memories` 下该项目的记忆库（`bank.jsonl.zstd`，或旧版
`bank.jsonl`），并以「每个项目一页」的形式镜像到专用的 DB-version 图谱：

- 三个固定分区 —— `Entries`、`Lessons`、`Summary`；
- 每条 bank 记录一个 entry block，带六个 `dsh-*` block 属性
  （`dsh-id`、`dsh-importance`、`dsh-source`、`dsh-created-at`、
  `dsh-updated-at`、`dsh-active`），可选 `context: …` 子块；
- lesson 与 summary block 把各自的 bank id 写入属性。

写入是幂等 upsert（`:keep-uuid?` + 确定性种子 UUID），经 `apply-outliner-ops`
批量提交（ops 与 opts 是两个独立参数），并受 `maxBlocksPerBatch` 限幅。从 bank
中删除的行会从图谱中删除，并记录为 30 秒内的 self-delete，避免插件重新采纳
自己发起的删除。

**回收（Logseq → agent）。** db-worker 通过 SSE 推送 `sync-db-changes` 事件。
人类对 entry block 文本的编辑，当且仅当其晚于 bank 行的 `updated-at` 且内容
不同时才被采纳 —— last-write-wins，并带断环保护。在 Logseq 中删除 entry block
会通过 `ctx.memory.edit('invalidate', …)` 使对应记忆失效（绝不硬删除）。
lesson 与 summary block 在 Logseq 侧只读，永不参与回收。一次超过
`maxTombstoneBatch` 的墓碑爆发被视为结构性重建并整体忽略。

**守护进程生命周期。** server-list + `/healthz` 与配置的图谱和根目录匹配时，
插件优先收养已运行的 db-worker；否则以
`node <daemonBundle> --root-dir … --repo … --owner-source cli` 启动。dispose 时
只关闭自己启动的守护进程。

## 配置

| 键                  | 默认值                       | 含义                                          |
| ------------------- | ---------------------------- | --------------------------------------------- |
| `enabled`           | `true`                       | 总开关                                        |
| `logseqRoot`        | `/Users/hui/logseq`          | Logseq 数据根（含 `graphs/`）                 |
| `graphsDirName`     | `graphs`                     | `logseqRoot` 下存放图谱的目录                 |
| `graph`             | `dsh-memory`                 | 投影使用的 DB-version 图谱名                  |
| `pagePrefix`        | `agent-memory`               | 页面命名空间；页名为 `<prefix>/<project>`     |
| `syncDebounceMs`    | `1500`                       | 每项目全量重同步的去抖时间                    |
| `twoWay`            | `true`                       | 订阅 SSE 并回收人类编辑                       |
| `maxBlocksPerBatch` | `200`                        | 每次 `apply-outliner-ops` 的最大 op 数        |
| `fullResyncOnStart` | `true`                       | 插件启动时重同步所有已跟踪项目                |
| `maxTombstoneBatch` | `10`                         | 单次回收的墓碑上限；更大的爆发整体忽略        |
| `memoryRoot`        | `~/.dsh/memories`（解析后）  | 要镜像的记忆库根目录                          |

可选守护进程键：`daemonBundle`（`db-worker-node.js` 路径）、`daemonNodeModules`
（spawn 用的 `NODE_PATH`）、`logseqRepo`（dsh-logseq 仓库路径，用于在图谱目录
缺失时自动脚手架创建）。

## 状态

`GET /api/logseq-memory/status` 返回解析后的配置，以及每个已跟踪项目的
`pageName`、`lastSyncAt` 时间戳和 `lastError`（上次同步成功时为空）。

## 安全不变量

- 从不直接打开 `db.sqlite`；只走 RPC。
- 从不 SIGTERM 非自己启动的守护进程。
- 记忆编辑只做失效（invalidation），不硬删除、不写 importance ——
  harness memory seam 不暴露 importance。
- 所有 UUID 都是确定性种子（SHA-256 → v4），重同步时原地 upsert。

## 开发

```
pnpm install        # 在 dsh-logseq-memory-sync 仓库根执行
pnpm build && pnpm check && pnpm test
```
