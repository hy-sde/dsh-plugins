<div align="center">

<img src="./assets/genui-logo.svg" width="380" alt="GenUI for DeepSeek Harness">

<p align="center">
  <strong>Generative UI for DeepSeek Harness (DSH)</strong><br>
  Interactive, rich components rendered inline alongside the model's textual responses.
</p>

[![Version](https://img.shields.io/badge/version-0.15.0-blue?style=flat-square)](./CHANGELOG.md)
[![Upstream](https://img.shields.io/badge/upstream-dsh--genui_0.14.0-8A2BE2?style=flat-square)](https://github.com/omdsh-dev/dsh-genui)
[![DSH Compatibility](https://img.shields.io/badge/DSH-0.2.3--alpha.2%20(native%20Effect%20UI)-10B981?style=flat-square)](https://github.com/omdsh-dev/dsh-genui)
[![License: MIT](https://img.shields.io/badge/License-MIT-amber.svg?style=flat-square)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)
[![Topic: dsh-plugin](https://img.shields.io/badge/ecosystem-dsh--plugin-purple?style=flat-square)](https://github.com/topics/dsh-plugin)

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://omdsh-dev.github.io/dsh-genui/"><strong>🌐 Live Product Site</strong></a> · 
  <a href="#-real-interface-showcase"><strong>🎬 Real Demo</strong></a> · 
  <a href="#-quick-start"><strong>🚀 Quick Start</strong></a> · 
  <a href="#-capability-matrix"><strong>🧩 Feature Matrix</strong></a> · 
  <a href="./SKILL.md"><strong>📖 Component Syntax (SKILL.md)</strong></a>
</p>

</div>

---

`dsh-genui` turns DeepSeek Harness (DSH) assistant replies into **safe, fully interactive UI surfaces**.

Ask “How are this month’s orders doing?”, and instead of plain text or raw code blocks, the response streams out an **interactive sortable data table**, **audio/video players**, **draggable function plots**, **self-grading quizzes**, or a **persistent workspace dock** — all embedded seamlessly within the conversation.

> [!IMPORTANT]
> **This repository is a fork** of `@changfenhuang/dsh-genui` 0.14.0, published as `@hy-sde-org/dsh-genui`, versioned `0.16.0`. The browser half has been rewritten from React to **native Effect UI** (`@effect/ui` `Html.component` + an imperative DOM renderer); no React or React DOM is loaded or bundled. The plugin now lives in the `dsh-plugins` monorepo as a standalone bundle. Delta over upstream: the diagram engine is **pele** instead of mermaid (1.02 MB, −70% asset weight, live CSS-variable theming, `mindmap`/`timeline` whitelisted), plus capability additions — `chart` `kind:"area"`, native `date` / `datetime-local` / `time` / `number` inputs with `min`/`max`/`step`, automatic table pagination (`pageSize`, row cap raised to 200), and upstream's **Computed fields** (input-driven local recalculation, ported from the 0.15.0 fix line). See [FORK.md](./FORK.md) and the CHANGELOG for the full record. **This fork is not published to npm** — the Quick Start below separates the upstream npm install from building this fork from source.

---

## 🎬 Real Interface Showcase

> [!NOTE]
> **Real Interface Captures:** All recordings and screenshots below are captured directly from real DSH interface rendering — no conceptual mockups or faked pre-renders. Demo media is inherited from the upstream repository: this fork carries the entire component surface shown here, with only the diagram engine swapped (pele instead of mermaid).

### 40-Second Walkthrough

<div align="center">

https://github.com/user-attachments/assets/f5db33ec-7471-4d4a-a85b-79c9962ab4ef

<p align="center">
  <a href="./assets/demo.mp4"><img src="./assets/demo-thumb.png" width="88%" alt="Preview of the complete dsh-genui walkthrough video"></a>
  <br><em>(Click the thumbnail to download the <a href="./assets/demo.mp4">original MP4</a> if the GitHub video player fails to load. The prompt sequence is documented in <a href="./demo-prompts.md">demo-prompts.md</a>.)</em>
</p>

</div>

### Three Concrete Real Outputs

| 1. Monitoring Panel: Answer is the Dashboard | 2. Function Plot: Drag to Redraw Instantly | 3. Composable Hierarchy: Work Surface |
| :--- | :--- | :--- |
| ![Monitoring Panel](./assets/showcase-panel.png) | ![Function Plot](./assets/showcase-plot.png) | ![Composable Hierarchy](./assets/showcase.png) |
| **Data Insights:** Eyebrow stats, filterable/drill-down service table, grouped totals, and spark/ring cells directly live in the assistant reply. | **Zero-Latency Exploration:** `plot` draws mathematical curves; drag parameter sliders to re-calculate and redraw locally in real time. | **Structured Hierarchy:** Display quotes, stat cards, ring progress, and labeled chapter dividers composed declaratively by the model. |

---

## ✨ Before vs. After

| Scenario | Plain Text Response | With dsh-genui |
| :--- | :--- | :--- |
| **Business Overview** | “Revenue this month is ¥128,430 (+12.4% MoM); conversion rate is slightly dipping…” | One line of concise prose + 3 stat cards (revenue/orders/conversion), a trend chart, and a progress bar rendered right beside it. |
| **Data Exploration** | Type another prompt to ask the model to re-sort or filter. | Click table headers to **sort numbers locally**, or use the search box to filter rows in real time. |
| **Parameter Tuning** | Re-prompt the model and wait for another full generation. | Drag sliders to see curves update in **sub-millisecond speed** with animation preview. |
| **Next Actions** | Copy text and manually perform follow-up tasks elsewhere. | Click interactive action buttons (e.g. “Refresh”, “Switch View”) to trigger **bidirectional model event loops**. |

---

## 🚀 Quick Start

### 1. Prerequisites

Ensure your environment meets the following requirements:
- **DSH Version**: `0.2.3-alpha.2` or newer with the native Effect UI client
- **pnpm on PATH**: The `dsh plugin` CLI requires pnpm. If missing: run `corepack enable` or `npm i -g pnpm`, then **open a new terminal** and confirm `pnpm -v` prints a version number.

### 2. Install & Activate

Pick one path depending on what you want:

**Option A — This fork from npm** (native Effect UI build with the pele engine, `area` charts, table pagination, Computed fields, etc.):

```sh
# Public npm package (works without an npm account)
dsh plugin --profile web add @hy-sde-org/dsh-genui
```

> [!TIP]
> **Adding only as a Node package?** Run `npm install @hy-sde-org/dsh-genui`. Note that `npm install` only adds the dependency and does not register the plugin with DSH; use the `dsh plugin add` command above for DSH integration.

**Option B — This fork, built from source** (this repository; `lib/` is not committed, so building is mandatory; details in [FORK.md](./FORK.md)):

```sh
cd /Users/hui/Documents/github/dsh-plugins/dsh-genui-enhanced
pnpm install

# Build gate
pnpm run build                              # tsc declarations + tsdown bundles
pnpm test                                   # unit + native-renderer tests

dsh plugin --profile web add link:$PWD
```

### 3. Verify in 60 Seconds

1. Restart the DSH web service and **hard refresh** your browser (`Cmd + Shift + R` or `Ctrl + F5`).
2. In a **new conversation session**, send:
   ```text
   Use dsh-ui to draw a stats dashboard with a sortable service table.
   ```
3. **Expected result**: The reply renders an in-place interactive dashboard rather than a plain code block.
4. **Console activation check**: Open your browser Developer Tools Console and look for `[genui] client active; renderer=effect-ui`.

---

> [!WARNING]
> ### ⚠️ Installation Pitfalls to Avoid
> 
> 1. **Watch the Package Scope (Crucial)**:
>    This fork publishes as **`@hy-sde-org/dsh-genui`**. `@changfenhuang/dsh-genui` is the upstream pre-rewrite package, and the unscoped `dsh-genui` is an unrelated Vue/OpenTiny project — neither is this native Effect UI build.
> 2. **Do Not Use `link:` on a Directory That Has Not Been Built**:
>    `link:` alone does not bundle or resolve peer assets (diagram engine, three.js, Effect UI platform modules). Run `pnpm install` plus the build gate first so `lib/` exists, then `link:` works — that is exactly Option B above. Use npm (Option A) for the standard marketplace install.
> 3. **Migrating from Legacy `@omdsh-dev`**:
>    If you installed from GitHub or the old org name before v0.9.2, clean up the stale key:
>    ```sh
>    dsh plugin --profile web remove @omdsh-dev/dsh-genui
>    dsh plugin --profile web add @hy-sde-org/dsh-genui
>    ```

---

## 🧩 Capability Matrix

Every component and behavior is guarded by the strict `dsh-ui` specification. See [SKILL.md](./SKILL.md) for full JSON schema details.

```
dsh-genui Capabilities
├── 🌊 1. Streaming & Realtime Mounting
├── 🎨 2. 30+ Component Ecosystem
├── ⚡ 3. Local-First Responsiveness
├── 🔄 4. Bidirectional Action Event Loop
├── 📌 5. Persistent Session Workspace & Templates
└── 🛡️ 6. Sandboxing, Guards & Self-Healing
```

### 1. 🌊 Streaming & Realtime Mounting
- **Answer-as-UI**: Components stream into the conversation as tokens arrive, mounting incrementally without waiting for the full reply to finish.
- **Graceful Fallback**: If the plugin is absent or disabled, fences degrade cleanly to standard Markdown code blocks without breaking the chat history.

### 2. 🎨 30+ Component Ecosystem
- **Display & Typography**: Hero banner, Stat cards (`stat` with eyebrow labels, deltas, and sparklines), Tables, Timelines, Code Diffs, Step progress, File trees (interactive expand/collapse), Callouts, and Badges.
- **Advanced Tables**:
  - Click headers to **sort locally** (ascending / descending / reset) with smart parsing for numbers, currency, commas, percentages, and `k/m/b` units;
  - Columns support inline progress bars (`bar`), rings (`ring`), sparklines (`spark`), and badges;
  - One-click data export (Copy Markdown / CSV) and instant client-side text filtering (`filter`);
  - **Automatic pagination** (fork.2): tables beyond 15 rows paginate locally with a quiet pager; `pageSize` overrides the page size, while totals and export always cover the full data set.
- **ECharts Integration (`echart`)**:
  - **Preset Mode**: Shorthand presets (`bar`, `line`, `area`, `pie`, `scatter`, `radar`, `gauge`, `funnel`, `treemap`, `sankey`, `graph`, `heatmap`, `bigline`, `wordCloud`) that adapt automatically to host light/dark themes;
  - **Full Option Mode**: Full native ECharts options for advanced features like DataZoom and VisualMap;
  - **On-Demand Lazy Loading**: The ~1 MB ECharts engine is loaded asynchronously only when an `echart` block is encountered.
- **Mathematical Function Plots (`plot`)**:
  - Multi-series plotting with expressions (trig, log, exp, power);
  - **Live Parameter Sliders**: Drag sliders to redraw curves instantly at 60 FPS; supports auto-animation loops.
- **Mermaid & 3D Visuals**: Flowcharts, sequence diagrams, gantt, ER, git graphs, mindmaps, and timelines (12 whitelisted kinds) through the **pele engine** (fork: −70% asset weight vs mermaid, themes re-flow live on host theme switches), plus lightweight 3D models with on-demand asset loading.
- **Native Media**: Inline playback for accessible audio and video URLs, with poster images, aspect ratios, and controls.
- **KaTeX Math Rendering**: Inline math (`$...$`) and display blocks (`$$...$$`), supporting matrices and multi-line equations.

### 3. ⚡ Local-First Responsiveness
- **Zero-Latency Interactions**: State transitions that the frontend can handle alone (sorting, filtering, accordion toggling, slider redraws, tab switches) execute **entirely client-side** without round-trips to the model.
- **Quizzes & Submission (`quiz` / `submit`)**:
  - Single quizzes evaluate instantly with explanations and retry options;
  - Multi-question assessments support batch grading and progress tracking with the `groups` schema.
- **Durable Persistence**: User inputs, form fields, and quiz states persist across page reloads via session fingerprints (LRU cache of 200 blocks).

### 4. 🔄 Bidirectional Action Event Loop
- **Closed-Loop Interactions**: Interactive elements equipped with an `action` payload package user events back to the model to trigger follow-up reasoning.
- **Honest UI Guarantee**: Buttons without an `action` render disabled to eliminate "dead clicks"; active buttons show immediate visual feedback upon trigger.
- **Debounced Delivery**: Discrete taps send immediately; continuous slider drags apply trailing-edge debounce to prevent message flooding.

### 5. 📌 Persistent Session Workspace & Templates
- **Session Dock Panel**: Open a persistent dock above the composer via `/panel` or `panel: true`; resize by dragging its border; append tabs incrementally with `append: true`.
- **Template Center & Badges**:
  - **Templates**: Browse 11 pre-built scenario templates directly from the dock to kickstart prompts;
  - **Achievements**: Unlock 12 built-in local exploration badges as you interact with various components.

### 6. 🛡️ Sandboxing, Guards & Self-Healing
- **Security by Design**: Strictly whitelisted JSON components; zero script injection or `eval`; **strict prohibition of passwords or secret collection**.
- **Same-Turn Fence Steering**: If a generated fence fails validation, diagnostic errors are fed back to the model within the **same turn** so it can self-correct (can be disabled via `fenceFeedback: false`).
- **Resilient Fallbacks**: Malformed nodes are safely discarded while siblings render normally (single node errors never crash the fence); Mermaid syntax glitches are automatically repaired.

---

## 💻 Quick Examples

### Example 1: Executive KPI Dashboard

The model emits the following `dsh-ui` code block:

```dsh-ui
{
  "title": "Q3 2026 Executive Overview",
  "items": [
    {
      "type": "row",
      "items": [
        { "type": "stat", "label": "Total Revenue", "value": "¥128,430", "delta": "+12.4%", "spark": [40, 55, 60, 85, 120] },
        { "type": "stat", "label": "Completed Orders", "value": "1,024", "delta": "-3.1%", "spark": [90, 85, 80, 75, 70] },
        { "type": "progress", "label": "Quarterly Target", "value": 82, "variant": "ring" }
      ]
    }
  ]
}
```

### Example 2: ECharts Revenue Trend

```dsh-ui
{
  "title": "Revenue Breakdown",
  "items": [
    {
      "type": "echart",
      "title": "Monthly Performance",
      "preset": "bar",
      "data": [
        { "label": "Jan", "value": 98 },
        { "label": "Feb", "value": 112 },
        { "label": "Mar", "value": 128 },
        { "label": "Apr", "value": 145 },
        { "label": "May", "value": 160 }
      ]
    }
  ]
}
```

> For the comprehensive specification and full component catalog, refer to [SKILL.md](./SKILL.md).

---

## ⚙️ Architecture & How It Works

```mermaid
sequenceDiagram
    autonumber
    actor User as User
    participant Host as DSH Host / LLM
    participant DOM as Conversation DOM
    participant GenUI as GenUI Client Renderer
    participant Assets as On-Demand Assets (ECharts/Three)

    User->>Host: Prompt (e.g. "Analyze recent order trends")
    Host-->>DOM: Streams Markdown prose & ```dsh-ui fence
    DOM->>GenUI: Detects fence and normalizes schema against whitelist
    alt Requires Heavy Engines
        GenUI->>Assets: Dynamically fetches engine bundles
        Assets-->>GenUI: Assets loaded
    end
    GenUI->>DOM: Builds native DOM incrementally
    opt Client-Side Local Actions
        User->>GenUI: Sort table / Drag plot slider / Answer quiz
        GenUI-->>User: Instant sub-millisecond local update
    end
    opt Model Action Feedback
        User->>GenUI: Click interactive action button
        GenUI->>Host: Dispatches structured action payload
        Host-->>DOM: Model responds with next-step reasoning / updates panel
    end
```

### Artifact Exporting
Completed GenUI blocks can be exported on demand:
- **Standalone `.html`**: Inlines the lightweight renderer, CSS styles, KaTeX fonts, and required chart engines so the interactive UI can be viewed and tested offline in any browser.
- **`.genui.json`**: Retains the normalized specification and durable interaction states for storage and portability.

---

## 🧑‍💻 Developer Guide

### Local Development (Link Mode)

```sh
cd /Users/hui/Documents/github/dsh-plugins/dsh-genui-enhanced
pnpm install

# Build, test, and link into your DSH web profile
pnpm run build
pnpm test
dsh plugin --profile web add link:$PWD
```

### Useful Commands

```sh
pnpm install      # devDeps
pnpm run check    # type gate + unit tests
pnpm run build    # emit lib/ (client.js, index.js, assets/*)
pnpm test         # unit + native-renderer tests
```

> The fork ships its own npm scripts; the upstream `scripts/*.mjs` helpers and E2E harness are not part of this repository.

### Advanced Profile Configurations

To customize plugin behaviors, add configurations under `cordis.patch.yml` in your profile:

```yaml
- id: genui
  name: '@hy-sde-org/dsh-genui'
  config:
    renderUiTool: false   # Disable registering the render_ui tool card (fences and panel remain active)
    fenceFeedback: false  # Disable automatic same-turn steer correction on malformed fences
```

### Embedding into Other Applications

You can import `GenuiBlockView` (the native DOM renderer class) and `processGenuiSpec` from `@hy-sde-org/dsh-genui/embed` to embed the renderer into any browser application. Construct it with `{ spec, streaming?, sessionId, onAction }` on a host element; call `dispose()` when the host unmounts.

Effect hosts can wrap Pele without forking it:

```ts
import { Effect } from 'effect'
import { mountScoped, renderEffect } from '@hy-sde-org/dsh-genui/pele-effect'

const svg = Effect.runSync(renderEffect('graph TD\nA-->B')).svg
Effect.runSync(Effect.scoped(mountScoped(host, 'graph TD\nA-->B')))
```

`effect` and `pele` remain external peer copies; register Pele diagram modules before rendering. Scope closure destroys the mounted view.

---

## ❓ FAQ & Troubleshooting

<details>
<summary><strong>Q: Why are dsh-ui fences still showing up as raw code blocks?</strong></summary>

1. Open your browser Developer Tools (F12) and inspect the Console.
2. Search for the log `[genui] client active; renderer=effect-ui`:
   - **If missing**: The client bundle was not activated by the host. Verify that `dsh plugin list` shows the plugin as active, restart DSH web, and hard refresh your browser;
   - **If present**: Check whether the code block language identifier is strictly `dsh-ui` and that its body contains valid JSON.
</details>

<details>
<summary><strong>Q: Error: "pnpm not found on PATH"?</strong></summary>

DSH plugin management calls `pnpm` under the hood. Run `corepack enable` or `npm i -g pnpm`, then **open a new terminal window** before running `dsh plugin add`.
</details>

<details>
<summary><strong>Q: npm install returns 404?</strong></summary>

The package is public and requires no login. Verify the package name via `npm view @hy-sde-org/dsh-genui version`. If a version was published very recently, allow a few moments for registry mirrors to synchronize.
</details>

<details>
<summary><strong>Q: 3D scene, Mermaid, or ECharts does not render?</strong></summary>

Heavier engines are lazy-loaded through plugin-provided static routes upon their first appearance. Hard refresh your browser (`Cmd + Shift + R`). If the issue persists, reinstall the package:
```sh
dsh plugin --profile web remove @hy-sde-org/dsh-genui
dsh plugin --profile web add @hy-sde-org/dsh-genui
```
(Note: these npm commands reinstall the **upstream** package. To refresh an install of this fork, rebuild from source and re-link instead — see Quick Start Option B.)
</details>

<details>
<summary><strong>Q: The chat screen goes blank when rendering a fence?</strong></summary>

This version requires a DSH build with the native Effect UI client (`0.2.3-alpha.2` or newer in this fork). Older builds still ship the React renderer and cannot mount `Html.component` plugins; upgrade DSH or use the pre-0.15.0 fork.
</details>

---

## 🗺️ Roadmap Evaluation (Inherited from Upstream)

| Exploration Area | Decision | Rationale |
| :--- | :---: | :--- |
| **Incremental Diff Patching** | Declined | A fence costs only 200–800 tokens; resending is fast and safe. Teaching models a patch diff protocol introduces high friction and hallucination rates. |
| **Granular Action Delivery** | ✅ Done | Discrete gestures send immediately; continuous slider drags apply trailing-edge debounce to keep chat context clean. |
| **Cross-Session Replay Persistence** | Declined | Resetting on replay is the more natural expectation when the model updates the UI; state is preserved seamlessly during streaming. |
| **Separate Gallery / i18n Strings** | Declined | The component gallery is covered by `demo-prompts`, `gallery.ts`, and README screenshots; the core bundle carries only 6 built-in UI strings. |

---

## 🔗 Links & Community

- Upstream project: [omdsh-dev/dsh-genui](https://github.com/omdsh-dev/dsh-genui) — component gallery, demos and release notes live there.
- [Linux.do Community Discussion](https://linux.do)
- Visit the [Live Product Site](https://omdsh-dev.github.io/dsh-genui/) to explore more demos.

---

## 📄 License

This project is licensed under the [MIT License](LICENSE), as is the upstream project. Third-party notices: [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
