<div align="center">

# OpenCode Sentinel

A decision governance layer for [OpenCode](https://opencode.ai), powered by JEV.

**Planning · Model Routing · Permission Control · Outcome Validation · Task Continuity · Tool Review · Compaction**

OpenCode Sentinel places confidence-aware decisions across the OpenCode agent loop: how a task should start, which model should handle it, whether a tool may proceed, and whether the task is actually ready to finish — plus task continuity on follow-up messages, tool-result review mid-run, and governance checkpoints that survive compaction.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![OpenCode 1.19.x](https://img.shields.io/badge/OpenCode-1.19.x-6f42c1)
![TypeScript 5.x](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![powered by JEV](https://img.shields.io/badge/powered_by-JEV_Decisions_API-7c3aed)

*Deterministic rules handle hard boundaries. JEV handles bounded decisions. Humans handle low-confidence and high-risk cases.*

**English** | **[简体中文](README.zh-CN.md)**

</div>

## Decision points

| Decision | OpenCode V1 hook | Output |
|---|---|---|
| Planning strategy | `chat.message` | `direct` / `plan_only` / `plan_then_execute` |
| Model tier | `chat.message` → `message.model` | `small` / `normal` / `strong` |
| Task relation | `chat.message` while a task is active | `continue_task` / `new_task` / `cancel_task` |
| Permission | `tool.execute.before` (+ `permission.ask` when the host fires it) | allow / ask / deny |
| Tool result review | `tool.execute.after` | `continue` / `retry_tool` / `change_approach` / `stop` |
| Outcome | `event: session.idle` | `finish` / `retry` / `replan` |
| Compaction checkpoint | `experimental.session.compacting` | governance checkpoint appended to the compaction context |

`plan_strategy` and `tier` share one JEV request. A `plan_then_execute` task spends one additional outcome request to validate the plan before execution. Planning revisions and execution corrections share a hard budget of **2** automatic corrections.

```text
user prompt
   │
   ▼
route: plan_strategy + tier
   ├─ direct ────────────────────────────────┐
   ├─ plan_only (read-only) ─────────────────┤
   └─ planning (read-only)                   │
        │ idle → outcome validates the plan  │
        ├─ retry/replan → revise the plan    │
        ├─ finish → restore tools, execute   │
        └─ low confidence / failure → stop   │
                                              ▼
                                  idle → outcome validates delivery
                                     ├─ finish → settle
                                     └─ retry/replan → correct + continue
```

- The read-only phase is enforced in two places: the plan instruction is appended to `message.system`, and `tool.execute.before` rejects mutating tools and unsafe shell commands with the full argument payload.
- Permission flow: phase gate → deterministic rules → JEV adjudication → OpenCode's own permission prompt for `ask` verdicts.
- Task state lives in memory per session. The V1 plugin API has no storage hook, so state is lost when the server restarts.

## Install

Requires OpenCode **1.19.x** (V1 plugin API, the `plugin` config key) and Node.js 22+.

**1. Install dependencies in this directory:**

```bash
npm install
```

**2. Register the plugin** in `opencode.json(c)` (global or project config):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["/absolute/path/to/opencode-sentinel"]
}
```

`plugins` (plural) is the V2 key and is ignored by OpenCode 1.19.x — use `plugin` (singular). A local directory path, a `file://` URL, or an npm package name are all accepted.

Alternatively, copy this directory into `.opencode/plugin/sentinel/` and reference it there.

**3. Configure the JEV endpoint, credential, and one model per tier** (example below uses an Aliyun Bailian System One endpoint):

```bash
export OPENCODE_JEV_API_KEY="your-api-key"
export OPENCODE_JEV_URL="https://<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1/systemone"
export OPENCODE_JEV_MODEL="decision-model"
export OPENCODE_JEV_MODEL_SMALL="deepseek:deepseek-flash"
export OPENCODE_JEV_MODEL_NORMAL="deepseek:deepseek-flash"
export OPENCODE_JEV_MODEL_STRONG="deepseek:deepseek-flash"
```

Model refs use `provider:modelId` (a colon; the model ID may itself contain `/`). The model must exist in OpenCode's catalogue and its provider must be authenticated. Environment variables are read when the plugin loads — restart OpenCode after changing them.

**4. Run OpenCode** and submit a task. Use `/jev` to inspect the current task, `/jev stats` to summarize this session's decisions (routes, permissions, outcomes, task switches, tool reviews, compaction checkpoints, JEV calls/latency/tokens), `/jev off` / `/jev on` to toggle OpenCode Sentinel for the session, and `/jev demo on` / `/jev demo off` (or a bare `/jev demo` to toggle) to enable demo mode: when a task settles, a `[jev demo]` block is appended after the normal answer listing the decision points it triggered, their confidence and what each one did (route, tier, task switch, permission, tool review, compaction checkpoint, outcome and correction escalation). The command is registered through the plugin's `config` hook; if your build does not list it, add it manually:

```jsonc
{
  "command": {
    "jev": { "template": "OpenCode Sentinel status.", "description": "Show or toggle OpenCode Sentinel" }
  }
}
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `OPENCODE_JEV_API_KEY` | — | JEV API credential (required) |
| `OPENCODE_JEV_URL` | `https://openrouter.ai/api/alpha/decisions` | Decisions endpoint |
| `OPENCODE_JEV_MODEL` | `typesafe/jev-1.13` | JEV model |
| `OPENCODE_JEV_MODEL_SMALL` / `_NORMAL` / `_STRONG` | — | Tier models, `provider:modelId` |
| `OPENCODE_JEV_TIMEOUT_MS` | `3000` | Per-request timeout (`1`–`60000`) |
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.8` | Minimum confidence for route answers |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | Minimum confidence for permission answers |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | Minimum confidence for outcome answers |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | Automatic correction budget (hard cap 2) |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | Attach `git diff --stat` to outcome evidence |
| `OPENCODE_JEV_PLAN_AUTO_EXECUTE` | `true` | Continue automatically after an accepted plan |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | On outcome `retry`/`replan`, move one model tier up for the correction |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | Highest tier an escalation step may reach (`small`/`normal`/`strong`) |
| `OPENCODE_JEV_LOG_DIR` | platform state dir | Per-session JSONL decision logs |
| `OPENCODE_JEV_ENABLED` | `true` | Set `false` to disable remote decisions |

Invalid configuration degrades instead of crashing: routing falls back to `direct` and keeps the current model; permission adjudication keeps the deterministic layering; outcome judging is skipped.

## How it maps to OpenCode V1

- **Route** — `chat.message` calls JEV before the user message is saved and rewrites `output.message.model`, so the tier applies to that run without a session-wide switch. Guards keep the current model when the user manually changed it, the model is not in the catalogue, the context exceeds its window, the model cannot accept images, the provider is not authenticated, or confidence is below the threshold; each one-time warning is written to `warnings-<session>.log` in the log directory instead of being printed to the prompt area.
- **Plan phase** — the read-only instruction is appended to `output.message.system` (OpenCode appends `message.system` to the request system prompt), and `output.message.tools` marks non-read tools as disabled. `tool.execute.before` enforces the same gate with full arguments; shell commands must match the read-only allowlist. A blocked call returns guidance telling the model to deliver the plan as text (`Plan:` header). If a planning run ends without any plan evidence, the governor nudges the model back onto the plan instruction (sharing the corrections budget) instead of rejecting it outright; when the budget is exhausted it stops and leaves a `[jev]` notice.
- **Stats** — `/jev stats` aggregates the session's JSONL decision log: route distribution and tier skips, permission allow/ask/block counts, outcome finish/correction/budget outcomes by phase, plus task-switch, tool-review and compaction counts when present, and JEV call count, latency and token usage. It reads the log file, so it also covers decisions made before a restart.
- **Permission** — `tool.execute.before` runs before the tool's own permission request: it enforces the phase gate, deterministic hard-deny rules, and the JEV verdict. A JEV `allow` proceeds (OpenCode's own prompt still applies if configured); `deny` throws and blocks the call; `ask` falls through to OpenCode's native permission prompt. The `permission.ask` hook is also implemented for builds that fire it, but OpenCode 1.19.x does not.
- **Outcome** — `event: session.idle` marks the end of a run. The judge reads `client.session.messages()`, converts the latest run's tool parts into tool evidence, and on `retry`/`replan` calls `client.session.prompt()` with a bounded correction. Each correction escalates the task's model tier by one step (`small → normal → strong`) up to `OPENCODE_JEV_CORRECTION_MAX_TIER`, honoring the same manual-override, catalogue and auth guards; the escalated model is used for the correction prompt. An accepted plan is continued with an execution prompt on the routed model.
- **Task switch** — when a user message arrives while a task is still active, `chat.message` first asks JEV whether it `continue_task`, starts a `new_task` or `cancel_task`. `continue_task` keeps the task id, phase, plan excerpt, approved actions and correction budget, appends the follow-up to the original request, restores the routed model under the same guards, and re-injects the read-only plan instruction when the task is still in a plan phase. `cancel_task` clears the task state and stops without creating a new task. Low confidence or a failed request degrades to `new_task` (the previous behavior) and logs the reason.
- **Tool review** — after a mutating/shell/custom tool finishes, `tool.execute.after` applies deterministic checks (non-zero exit code or failure patterns in the title/output); read-only and UI tools are never reviewed, and sensitive outputs are dropped instead of sent. Suspicious results are capped at **4** JEV requests per user turn (deduplicated by call id) and classified as `continue`, `retry_tool`, `change_approach` or `stop`. Non-`continue` guidance is appended to `output.output` so the model sees it in the same run; failures degrade to `continue` and leave the output untouched.
- **Compaction** — `experimental.session.compacting` appends a `[JEV CHECKPOINT]` block to the compaction context while a task is active: task id, phase, tier, correction budget, original request, the accepted plan excerpt (saved when planning transitions to executing), recent approved actions and the active phase constraint. Each checkpoint is logged as a `compaction` decision.
- **Demo mode** — a session-level `/jev demo [on|off]` toggle (off by default; it only observes and never changes governance). When on, the plugin records triggered decision points in memory in lifecycle order and, once the task settles (outcome settle, exhausted correction budget, the idle after a cancel, …), appends a `[jev demo]` block through `client.session.prompt(..., noReply: true)`. The notice triggers no model reply and is not counted as a model run. A new task starts a fresh demo transcript.
- **Subagents** — child sessions (those with a `parentID`) are not governed; they inherit the parent's routing.

## Limitations

- Workflow control, not an OS sandbox: the plugin runs with the same privileges as OpenCode.
- OpenCode 1.19.x does not fire the plugin `permission.ask` hook; JEV `ask` therefore defers to the host's native prompt, which may auto-allow when the user configured it that way.
- `message.tools` is stored but not enforced by OpenCode 1.19.x; the plan gate relies on `tool.execute.before`.
- Task state is in memory only and is not restored after a server restart; the compaction checkpoint only helps the host's summary retain governance facts, it does not rebuild plugin state.
- Tool-result review is opportunistic: if the host does not fire `tool.execute.after` or compaction hooks, those decision points stay inert, and the 4-review budget resets on each new user message.
- `/jev` runs a model turn to surface its status line; OpenCode has no server-side status bar API.
- The demo `[jev demo]` block can only be appended after the task settles — it does not rewrite the assistant's final answer. Demo transcripts are in memory and are lost on a server restart.
- The outcome judge depends on the `session.idle` event and on the session message format; host API changes may require updates.

## Development

```bash
npm install
npm run typecheck
npm test
```

Tests cover the pure decision modules plus V1 plugin wiring with a mocked OpenCode client. `scripts/mock-jev.mjs` provides a deterministic local Decisions API for manual testing.

## License

MIT. See [LICENSE](LICENSE).
