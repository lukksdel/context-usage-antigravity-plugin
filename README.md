<p align="center">
  <img src="assets/logo.svg" alt="Context Usage Plugin Logo" width="84" height="84" />
</p>

<h1 align="center">Context Usage — Antigravity Plugin</h1>

<p align="center">
  A lightweight, zero-dependency sidecar UI plugin for <strong>Google Antigravity</strong> that displays live session context window usage, token breakdown, auto-checkpoint headroom, and turn-by-turn context growth.
</p>

---

## Preview

<p align="center">
  <img src="assets/screenshot-example.png" alt="Context Usage Sidecar Widget Example (Mocked Data)" width="460" />
</p>

<p align="center">
  <em>Example screen rendered from the widget UI using mocked session data.</em>
</p>

---

## Features

- **Live Context Usage Ring & Summary Pill** — Circular progress indicator (color-coded green `< 65%`, amber `65–85%`, red `≥ 85%`) with exact percentage, used/limit token pill, active model name, and cumulative turn totals.
- **Segmented Context Window Breakdown** — Visual breakdown bar of the latest turn's **Cached Context** (green), **New Input Tokens** (blue), and **Latest Turn Output** (purple), overlaid with an amber **Auto-Checkpoint Threshold** marker.
- **Cache Efficiency & Activity Metrics** — Live cache hit ratio, cumulative uncached input and output tokens, total session steps, and tool call count.
- **Dynamic Model Context Limits** — Automatically reads `maxTokens`, `maxOutputTokens`, and auto-checkpoint thresholds from the local Antigravity Language Server (`GetAvailableModels`), with built-in fallbacks per model family.
- **Turn-by-Turn Context Growth Chart** — Interactive sparkline of the last 24 turns with per-turn hover tooltips showing step index, token count, and percentage of window.
- **Session & Subagent Switcher** — Switch between recent conversations (including child subagents and swarm workers) from the dropdown, with one-click `← Parent` navigation.
- **Zero External Dependencies** — Built purely on Node.js built-ins (`node:fs`, `node:os`, `node:path`, `node:sqlite`, `node:url`) and Antigravity's built-in `sidecar_sdk`.

---

## How It Works

The plugin registers a single Node.js sidecar (`sidecars/context_widget`) configured with `SIDECAR_UI_ENTRYPOINT_AUX_PANE`, which mounts a live web panel inside Antigravity's Auxiliary Pane.

```mermaid
flowchart LR
    UI["Aux Pane Web UI\n(index.html)"] -- "GET /api/context\n(every 1.5s)" --> Sidecar["Sidecar Backend\n(main.mjs + sidecar_sdk)"]
    Sidecar -- "Read-only parse\n(mtime/size cached)" --> Transcript["brain/&lt;id&gt;/.system_generated/\nlogs/transcript.jsonl"]
    Sidecar -- "Read-only SQLite\n(node:sqlite)" --> DB["conversation_summaries.db"]
    Sidecar -- "Read-only JSON" --> Swarm["swarm/members.json"]
    Sidecar -- "POST GetAvailableModels\n(every 60s)" --> LS["Local Antigravity\nLanguage Server"]
```

### Data Pipeline

1. **Transcript Parsing (`transcript.jsonl`)**  
   Locates the active session's transcript under `<appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl` (resolved from `ANTIGRAVITY_EXECUTABLE_DATA_DIR` or `~/.gemini/antigravity/`). Each JSONL step is parsed to extract per-turn `input_tokens`, `cache_read_tokens`, `output_tokens`, tool call counts, active model ID, and spawned subagent references. Results are cached in memory by `(mtime, size, inode)` so polling stays lightweight.

2. **Session & Subagent Metadata (`conversation_summaries.db` & `members.json`)**  
   Opens Antigravity's local `conversation_summaries.db` in **read-only** mode via Node's built-in `node:sqlite` (`DatabaseSync`) to enrich conversation titles, running status, and parent/child subagent links. For `/swarm` sessions, it also reads `.system_generated/swarm/members.json`.

3. **Dynamic Model Limits (`GetAvailableModels`)**  
   Queries the local Antigravity Language Server (`ANTIGRAVITY_LS_ADDRESS` with `ANTIGRAVITY_CSRF_TOKEN`) every 60 seconds to read each model's live `maxTokens`, `maxOutputTokens`, and `CASCADE_USE_EXPERIMENT_CHECKPOINTER` auto-checkpoint threshold. If unavailable, it falls back to known model-family defaults.

4. **Auto-Checkpoint (`/compact`) Tracking**  
   When context usage reaches a model's **Auto-Checkpoint Limit** (for example, `512.0K` on Gemini 4 or `256.0K` on Claude 5.5), Antigravity automatically summarizes older tool outputs and reasoning steps into a compact checkpoint while preserving recent prompts, active tasks, subagents, and artifacts. The widget displays your exact headroom remaining before auto-compaction triggers.

---

## Installation

### Prerequisites

- **Google Antigravity** (Desktop App / CLI)
- **Node.js 22.5+** (for built-in `node:sqlite`) — Antigravity automatically runs sidecars with its bundled Node runtime (`agy-node`, Node v24+).

### Option 1: Global Install via Git (Recommended)

Clone directly into Antigravity's global plugins directory so the widget is available across all workspaces:

```bash
git clone https://github.com/lukksdel/context-usage-antigravity-plugin.git \
  ~/.gemini/config/plugins/context-usage
```

### Option 2: Install via Antigravity CLI (`agy`)

Clone the repository anywhere and install it with the `agy` CLI:

```bash
git clone https://github.com/lukksdel/context-usage-antigravity-plugin.git
agy plugin install ./context-usage-antigravity-plugin
```

### Option 3: Workspace-Scoped Install (Single Project)

To enable the plugin only for a specific repository, clone or copy it into `.agents/plugins/context-usage` inside that workspace:

```bash
git clone https://github.com/lukksdel/context-usage-antigravity-plugin.git \
  .agents/plugins/context-usage
```

### Enabling & Opening the Widget

- Plugins placed in `~/.gemini/config/plugins/` or `.agents/plugins/` are discovered and **enabled by default**.
- You can manage or toggle the plugin at any time in Antigravity's **Customizations → Plugins** page, or via CLI:
  ```bash
  agy plugin list
  agy plugin enable context-usage
  agy plugin disable context-usage
  ```
- Open the **Context Usage** panel from Antigravity's Auxiliary Pane (right-hand side pane), or ask the agent:
  > *"Open the Context Usage widget for this session"*

---

## Verification & Local Testing

Validate the plugin manifest and structure with Antigravity's built-in validator:

```bash
agy plugin validate . --strict
```

Run the backend's built-in `--self-test` mode to verify transcript discovery and token parsing against your most recent Antigravity session:

```bash
# Using Antigravity's bundled Node runtime (Linux/macOS):
~/.config/Antigravity/bin/agy-node sidecars/context_widget/main.mjs --self-test

# Or with a system Node.js 22.5+ binary:
node sidecars/context_widget/main.mjs --self-test

# Inspect a specific conversation ID:
node sidecars/context_widget/main.mjs --self-test --conv=<conversation-id>
```

---

## Repository Structure

```text
context-usage-antigravity-plugin/
├── plugin.json                        # Antigravity plugin manifest
├── README.md                          # Documentation & setup guide
├── LICENSE                            # MIT License
├── .gitignore
├── assets/
│   ├── logo.svg                       # Plugin icon (128x128 SVG)
│   └── screenshot-example.png         # Mocked UI preview screenshot
└── sidecars/
    └── context_widget/
        ├── sidecar.json               # Sidecar runtime & Aux Pane UI config
        ├── package.json               # ESM module metadata (zero dependencies)
        ├── main.mjs                   # Local transcript parser & HTTP API backend
        └── index.html                 # Self-contained live dashboard UI
```

---

## Privacy & Security

- **100% Local & Read-Only** — Only reads local Antigravity session transcripts, `conversation_summaries.db` (opened with `{ readOnly: true }`), and the local Antigravity Language Server on `localhost`.
- **No External Network Requests** — Sends zero telemetry and never communicates with external servers.
- **No User Interaction Permissions Required** — Declares `allows_user_interactions: false` in `sidecar.json`.

---

## License

MIT — see [LICENSE](LICENSE) for details.
