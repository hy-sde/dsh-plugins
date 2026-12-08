# dsh-genui fork（pele 引擎版）

基于市场版 `@changfenhuang/dsh-genui` 0.14.0 的本地 fork。**包名保持不变**（零字符串手术：client 的注册 id、资产路由、boot-graph rev 查找全部原样工作），版本号 `0.14.0-fork.1` 标记 fork 身份。profile 以 `link:` 指向本目录，市场更新不再进入。

## 相对上游的 delta

1. **图示引擎 mermaid → pele 1.10.0**（MIT，Obsidian 出品）
   - 新增 `src/client/pele-core.ts`：引擎适配层。复用 `mermaid-safe.ts` 的三个纯函数（assertSafeSvg / repairMermaidSource / ensureFlowchartKind），只实现引擎差异。
   - `src/client/asset-mermaid.ts`：导入从 mermaid-core 换成 pele-core（一行）。**资产文件名保持 `mermaid.js`**——asset-loader 的 URL 与 rev 失效逻辑不动。
   - 资产体积 3.44 MB → 1.02 MB（-70%）；同步渲染，fence-feedback 错误路径无异步竞态。
2. **主题桥接**：pele 读 CSS 变量，SVG 根元素内联 `--pele-*` → `--dsw-alias-*` 的活 `var()` 映射（颜色随宿主换主题实时重排，mermaid-core 是 initialize 时冻结调色板）；字体/圆角按 mermaid-core 同样理由冻结（测量一致性）。fallback 值与 mermaid-core 相同。
3. **白名单扩容**：`mindmap`、`timeline` 进入白名单（mermaid-core 曾排除，pele 支持良好）。白名单共 12 种：flowchart/graph/sequenceDiagram/classDiagram/stateDiagram/gantt/pie/erDiagram/journey/gitGraph/mindmap/timeline。
4. **fork.2 能力增强**（0.14.0-fork.2，条目见 CHANGELOG）：`chart` 加 `area` kind（多序列常驻填充的面积趋势）；`input` 加 `date`/`datetime-local`/`time`/`number` 原生类型与 `min`/`max`/`step` 约束；`table` 加自动分页（>15 行本地翻页，`pageSize` 可覆盖，分组表豁免）并把 `maxTableRows` 提到 200；文档漂移修正（pele-core 注释、SKILL mermaid/diagram 条目）；新增 `tests/` 回归测试（vitest，`pnpm exec vitest run`）。
5. **fork.3 上游跟进**（0.14.0-fork.3，条目见 CHANGELOG）：移植上游 v0.14.0 之后的 4 个提交——Computed 计算字段（**按 0.15.0 修复线 c5253fe 终态**，main 版本有已知回归）、表格安全外链、action 提示语本地化、滑块精度修复。融合决策：保留 fork.2 原生 number 控件 + 吸收上游草稿校验层；多系列对齐函数抽到 `src/client/chart-series.ts`（node 可测）。上游 sidechat/gallery/rc.3 适配未移植（fork.4 起由原生 Effect UI 渲染器承接，gallery/sidechat 仍未移植）。

## 已知限制（pele 本体，与上游无关）

- pie 无引号标签（`A : 42`）pele 解析报 Lexical error——与裸 pele 一致（兼容探针 49/50 的唯一失败项）；此类围栏走客户端 fallback 显示源码。
- pele 的图型覆盖与 mermaid 11 长尾语法可能存在分歧；验收标准 = 真实使用中的图，不接受合成探针代替。

## 构建

```
pnpm install          # devDeps；esbuild 的 build 脚本需放行（pnpm-workspace.yaml 或 approve-builds）
pnpm exec tsc -p tsconfig.json   # 零错误门禁
pnpm exec tsdown      # 产出 lib/（client.js、index.js、assets/*）
```

TypeScript 钉 5.9.3。`pnpm run check` 跑类型检查与 vitest；`pnpm run build` 产出宿主半边、原生客户端与 standalone runtime。

## 同步上游

- 远端：`upstream` = `github.com/omdsh-dev/dsh-genui`（已 fetch，含 tag）。**fork 快照源自 npm tarball，与上游 git 历史不同源（无 merge-base），永远不要 merge**——用 diff 对树、人工移植。
- 基准：fork 基于发布版 `v0.14.0` tag。注意 npm 包只是 tag 树的 files 子集——tag 里还有 `scripts/`、`tests/`、`site/`、`vitest.config.ts` 等打包外内容，diff 时会出现大量 fork 侧「缺失」项，属预期，不移植。
- 流程：`git fetch upstream --tags` → `git log v0.14.0..upstream/main --oneline` 看上游演进 → 对感兴趣的改动 `git diff v0.14.0..upstream/main -- <path>` 评估 → 人工移植进本 fork（保持既有 delta 不回退），过 tsc + tsdown + vitest 门禁后按 fork 惯例提交。
- 上游 main 已越过 v0.14.0（sidechat 适配、i18n 修正、Computed 计算字段等）；移植前先 diff 确认与 fork delta 的冲突面。

## Tier 1 本机纪律

SKILL.md 末尾三条（禁翻文件系统 / 紧凑 chart 组件优先 / 修改只重发变化围栏）已收编进本 fork，随包分发，不再怕重装冲掉。

## 未做（Tier 2 剩余，按需立项）

- echart 地图 preset（choropleth）：需打包 GeoJSON 按需资产 + full 包暴露 registerMap；数据源（世界地图 GeoJSON 选型、区域名中英匹配）已评估，按需立项
- chart_export（echarts SSR 出 SVG）≈250 tok
- 治理移植（闭合列表校验等）
- 上游 PR：pele 可选替换若被作者收编，可放弃 fork 回市场版


## fork.4 — Effect UI 原生重写（0.15.0）

- 浏览器半边从 React 全量迁移到 `@effect/ui` 原生组件 + DOM 渲染器；删除所有 `.tsx` UI、React 依赖与 `@testing-library/react`。
- fence/toolview/panel/templates/achievements/artifact export 行为保留；standalone runtime 改为原生 `GenuiBlockView`，导出 HTML 不再带 React。
- 本仓库并入 `dsh-plugins` monorepo（`dsh-genui-enhanced/`，flat package），`pnpm run build` / `pnpm run check` 是新的构建与门禁入口。
- 目标宿主：带原生 Effect UI 客户端的 DSH fork（`0.2.3-alpha.2` 起）；旧版 React 宿主不受支持。


## 发布身份

原生重写版本以 `@hy-sde-org/dsh-genui` 发布；`@changfenhuang/dsh-genui` 保留为上游旧版（React 渲染），不再作为本 fork 的安装目标。宿主运行时通过 `cordis.patch.yml` 的 `@hy-sde-org/dsh-genui` 行加载，资源路由同步为 `/plugins/@hy-sde-org/dsh-genui/assets/*`。
