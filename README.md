<div align="center">

# OpenCode Sentinel

**A second pair of eyes for every OpenCode run.**

Sentinel hooks into [OpenCode](https://opencode.ai) and sets up six JEV-backed checkpoints around the agent loop: pick the opening move, choose a model tier, clear or hold a tool call, react when a tool fails, decide whether work is really done, and carry governance notes through compaction. Every verdict carries a confidence score — act when it is high, fall back when it is not, and hand the decision back to you when it matters.

`Planning strategy` · `Model routing` · `Tool permission` · `Tool result review` · `Outcome validation` · `Compaction retention`

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![OpenCode 1.19.x](https://img.shields.io/badge/OpenCode-1.19.x-6f42c1)
![TypeScript 5.x](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![powered by JEV](https://img.shields.io/badge/powered_by-JEV_Decisions_API-7c3aed)

Rules hold the hard lines. JEV handles the in-between calls. You get the uncertain and risky ones.

**English** | **[简体中文](README.zh-CN.md)**

</div>

## Decision points

| Decision | OpenCode V1 hook | Output |
|---|---|---|
| Planning strategy | `chat.message` | `direct` / `plan_only` / `plan_ask_execute` |
| Model tier (reasoning effort) | `chat.message` → `chat.params` | `small` / `normal` / `strong`, mapped to the current model's reasoning effort (defaults `low` / `high` / `max`) |
| Permission | `tool.execute.before` (+ `permission.ask` when the host fires it) | allow / ask / deny |
| Tool result review | `tool.execute.after` | `continue` / `retry_tool` / `change_approach` / `stop` |
| Outcome | `event: session.idle` | `finish` / `retry` / `replan` |
| Compaction checkpoint | `experimental.session.compacting` | governance checkpoint appended to the compaction context |

`plan_strategy` and `tier` share one JEV request. A `plan_ask_execute` task spends one additional outcome request to validate the plan and then asks you whether to **execute it / replan / stop without executing** by posting a `[jev plan]` message (reply `1`/`execute`, `2`/`replan`, `3`/`stop`, or the Chinese equivalents). Automatic plan self-healing and execution corrections share a hard budget of **2**; a user-requested replan does not consume that automatic budget.

```text
user prompt
   │
   ▼
route: plan_strategy + tier
   ├─ direct ────────────────────────────────┐
   ├─ plan_only (read-only) ─────────────────┤
   └─ planning (read-only)                   │
        │ idle → outcome validates → ask user │
        ├─ execute → restore tools, run plan │
        ├─ replan → revise plan (read-only)  │
        ├─ stop → end without executing      │
        └─ low confidence / failure → stop   │
                                              ▼
                                  idle → outcome validates delivery
                                     ├─ finish → settle
                                     └─ retry/replan → correct + continue
```

- The read-only phase is enforced in two places: the plan instruction is appended to `message.system`, and `tool.execute.before` rejects mutating tools and unsafe shell commands with the full argument payload.
- Permission flow: phase gate → deterministic rules → JEV adjudication → OpenCode's own permission prompt for `ask` verdicts.
- Task state lives in memory per session. The V1 plugin API has no storage hook, so state is lost when the server restarts.
- The `plan_ask_execute` question is an in-session `[jev plan]` message; replies are parsed in `chat.message` by number/keyword (`1`/`execute`, `2`/`replan`, `3`/`stop`, plus Chinese equivalents). Sending an unrelated new request instead of answering re-routes it as a new task.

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

**3. Configure the JEV endpoint, credential, and reasoning effort per tier** (example below uses an Aliyun Bailian System One endpoint):

```bash
export OPENCODE_JEV_API_KEY="your-api-key"
export OPENCODE_JEV_URL="https://<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1/systemone"
export OPENCODE_JEV_MODEL="decision-model"
# Optional: override the tier → variant mapping (defaults small=low / normal=high / strong=max)
# Values must be variant names supported by the current model
# export OPENCODE_JEV_VARIANT_SMALL="low"
# export OPENCODE_JEV_VARIANT_NORMAL="high"
# export OPENCODE_JEV_VARIANT_STRONG="max"
```

The plugin never switches models: a tier only changes the reasoning effort of the current model for that turn (DeepSeek models expose `low` / `high` / `max`). `chat.message` records the task's `variant`, and `chat.params` merges that variant's option fragment (e.g. `{ reasoningEffort: "max" }`) into the actual model request. If the model catalogue omits `variants`, `chat.params` falls back to `reasoningEffort`; if the catalogue lists `variants` without the target variant, the current reasoning effort is kept and a one-time warning is logged. Environment variables are read when the plugin loads — restart OpenCode after changing them.

**4. Run OpenCode** and submit a task. Use `/jev` to inspect the current task, `/jev stats` to summarize this session's decisions (routes, permissions, outcomes, tool reviews, compaction checkpoints, JEV calls/latency/tokens), `/jev off` / `/jev on` to toggle OpenCode Sentinel for the session, and `/jev demo on` / `/jev demo off` (or a bare `/jev demo` to toggle) to enable demo mode: when a task settles, a `[jev demo]` block is appended after the normal answer listing the decision points it triggered, their confidence and what each one did (route, tier, permission, tool review, compaction checkpoint, outcome and correction escalation). The command is registered through the plugin's `config` hook; if your build does not list it, add it manually:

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
| `OPENCODE_JEV_VARIANT_SMALL` / `_NORMAL` / `_STRONG` | `low` / `high` / `max` | Reasoning effort variant for each tier; models are never switched |
| `OPENCODE_JEV_TIMEOUT_MS` | `3000` | Per-request timeout (`1`–`60000`) |
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.8` | Minimum confidence for route answers |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | Minimum confidence for permission answers |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | Minimum confidence for outcome answers |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | Automatic correction budget (hard cap 2) |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | Attach `git diff --stat` to outcome evidence |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | On outcome `retry`/`replan`, raise reasoning effort one tier for the correction |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | Highest tier an escalation step may reach (`small`/`normal`/`strong`) |
| `OPENCODE_JEV_LOG_DIR` | platform state dir | Per-session JSONL decision logs |
| `OPENCODE_JEV_ENABLED` | `true` | Set `false` to disable remote decisions |

Invalid configuration degrades instead of crashing: routing falls back to `direct` and keeps the current reasoning effort; permission adjudication keeps the deterministic layering; outcome judging is skipped.

## How it maps to OpenCode V1

- **Route** — `chat.message` calls JEV before the user message is saved, records the task's reasoning-effort `variant` and writes `output.message.variant`; `chat.params` then merges that variant's options into the actual model request (e.g. DeepSeek's `reasoning_effort`). The model is never switched and the tier applies to that run only. The current reasoning effort is kept when confidence is below the threshold, the mapped variant name is invalid, or the model catalogue explicitly lists variants without the target one; each one-time warning is written to `warnings-<session>.log` in the log directory instead of being printed to the prompt area.
- **Plan phase** — the read-only instruction is appended to `output.message.system` (OpenCode appends `message.system` to the request system prompt), and `output.message.tools` marks non-read tools as disabled. `tool.execute.before` enforces the same gate with full arguments; shell commands must match the read-only allowlist. A blocked call returns guidance telling the model to deliver the plan as text (`Plan:` header). If a planning run ends without any plan evidence, the governor nudges the model back onto the plan instruction (sharing the corrections budget) instead of rejecting it outright; when the budget is exhausted it stops and leaves a `[jev]` notice. For `plan_ask_execute`, an accepted plan moves to `awaiting_plan_decision` and the plugin posts a `[jev plan]` question; your next message is parsed as execute (enter `executing`), replan (clear the old excerpt and return to read-only `planning`, optional feedback allowed), or stop (clear the task and have the model only confirm). Unrecognized replies are routed as a new task.
- **Stats** — `/jev stats` aggregates the session's JSONL decision log: route distribution and tier skips, permission allow/ask/block counts, outcome finish/correction/budget outcomes by phase, plus tool-review and compaction counts when present, and JEV call count, latency and token usage. It reads the log file, so it also covers decisions made before a restart.
- **Permission** — `tool.execute.before` runs before the tool's own permission request: it enforces the phase gate, deterministic hard-deny rules, and the JEV verdict. A JEV `allow` proceeds (OpenCode's own prompt still applies if configured); `deny` throws and blocks the call; `ask` is not auto-allowed and defers to OpenCode's native permission rules (it runs silently when the host's `bash` permission is `allow`, and prompts when it is `ask`). The `permission.ask` hook is also implemented for builds that fire it, but OpenCode 1.19.x does not.
- **Outcome** — `event: session.idle` marks the end of a run. The judge reads `client.session.messages()`, converts the latest run's tool parts into tool evidence, and on `retry`/`replan` calls `client.session.prompt()` with a bounded correction. Each correction escalates the task's reasoning effort tier by one step (`small → normal → strong`, i.e. `low → high → max`) up to `OPENCODE_JEV_CORRECTION_MAX_TIER` and checks that the current model supports the target variant; the escalated reasoning effort is used for the correction prompt and the model stays the same. An accepted plan asks you first and only continues at the routed reasoning effort after you confirm execution.
- **Tool review** — after a mutating/shell/custom tool finishes, `tool.execute.after` applies deterministic checks (non-zero exit code or failure patterns in the title/output); read-only and UI tools are never reviewed, and sensitive outputs are dropped instead of sent. Suspicious results are capped at **4** JEV requests per user turn (deduplicated by call id) and classified as `continue`, `retry_tool`, `change_approach` or `stop`. Non-`continue` guidance is appended to `output.output` so the model sees it in the same run; failures degrade to `continue` and leave the output untouched.
- **Compaction** — `experimental.session.compacting` appends a `[JEV CHECKPOINT]` block to the compaction context while a task is active: task id, phase, tier, correction budget, original request, the accepted plan excerpt (saved when planning transitions to executing), recent approved actions and the active phase constraint. Each checkpoint is logged as a `compaction` decision.
- **Demo mode** — a session-level `/jev demo [on|off]` toggle (off by default; it only observes and never changes governance). When on, the plugin records triggered decision points in memory in lifecycle order and, once the task settles (outcome settle, exhausted correction budget, …), appends a `[jev demo]` block through `client.session.prompt(..., noReply: true)`. The notice triggers no model reply and is not counted as a model run. A new task starts a fresh demo transcript.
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
