<div align="center">

# OpenCode Sentinel

**A second pair of eyes for every OpenCode run.**

Hooks into [OpenCode](https://opencode.ai) and sets up five JEV-backed checkpoints around the agent loop: read/write access, reply pace, reasoning effort, tool permission, and final delivery. Every verdict carries a confidence score — act when it is high, fall back when it is not, and hand the decision back to you when it matters.

`Permission gate` · `Response pace` · `Reasoning effort` · `Tool permission` · `Outcome validation`

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![OpenCode 1.19.x](https://img.shields.io/badge/OpenCode-1.19.x-6f42c1)
![TypeScript 5.x](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![powered by JEV](https://img.shields.io/badge/powered_by-JEV_Decisions_API-7c3aed)

Rules hold the hard lines. JEV handles the in-between calls. You get the uncertain and risky ones.

**English** | **[简体中文](README.zh-CN.md)**

</div>

---

## Contents

- [How it works](#how-it-works)
- [Checkpoints](#checkpoints)
- [Access gate and tool permission](#access-gate-and-tool-permission)
- [Install](#install)
- [Configuration](#configuration)
- [Commands and demo mode](#commands-and-demo-mode)
- [Limitations](#limitations)
- [Development](#development)

## How it works

| Layer | Owner | Responsibility |
|---|---|---|
| Hard lines | plugin rules | dangerous-command hard deny, read/write access gate, built-in read allow |
| In-between | JEV Decisions API | access classification, response pace, reasoning effort, permission verdicts, outcome checks |
| Uncertain / risky | you | low-confidence fallbacks and `ask` verdicts via OpenCode's native prompt |

```text
user prompt
   │
   ▼
route: access_mode + response_pace + tier (one JEV request)
   ├─ default (read + write)
   ├─ read_only (blocks writes)
   ├─ write_only (blocks reads)
   └─ normal / urgent / unhurried (response pace)
        │
        ▼
tool.execute.before: hard deny → permission gate → deterministic rules → JEV
        │
        ▼
session.idle → outcome validation
   ├─ finish → settle
   └─ retry / replan → bounded correction and continue
```

- **First reply only**: the gate applies to the current task's first reply and all tool calls in it; it closes on the first `session.idle`, and later correction runs are still covered by hard denies and the regular permission chain.
- **History isolation**: before each model request, stale `system` instructions are cleared from history and `[jev demo]` notice messages are hidden, so old read-only/pace instructions or demo templates cannot leak into later tasks.
- **In-memory state**: task state is kept per session and lost when OpenCode restarts.

## Checkpoints

| # | Checkpoint | OpenCode V1 hook | Output | What it does |
|---|---|---|---|---|
| 1 | Permission gate | `chat.message` | `default` / `read_only` / `write_only` | Classifies read/write restrictions; low confidence, missing answer or failure falls back to `default` |
| 2 | Response pace | `chat.message` | `normal` / `urgent` / `unhurried` | Adapts answer style and verbosity; low confidence or failure falls back to `normal` |
| 3 | Model tier | `chat.message` → `chat.params` | `small` / `normal` / `strong` | Maps to current-model reasoning effort, default `low` / `high` / `max`; never switches models |
| 4 | Tool permission | `tool.execute.before` (+ `permission.ask` where fired) | allow / ask / deny | Hard deny → permission gate → deterministic rules → JEV verdict |
| 5 | Outcome | `event: session.idle` | `finish` / `retry` / `replan` | Validates final delivery; at most 2 corrections, with effort escalation |

- `tier` and `access_mode` share `OPENCODE_JEV_ROUTE_CONFIDENCE`; `response_pace` has its own `OPENCODE_JEV_PACE_CONFIDENCE`.
- Reasoning effort applies only to that turn and never switches the model. If the target variant is unsupported, the current effort is kept and a one-time warning is logged.
- Response pace only changes answer style and verbosity; it never changes permissions, tier, safety rules or outcome validation, never skips required verification, and explicit user format requests win.

## Access gate and tool permission

### Three access modes

| Mode | Allowed | Blocked |
|---|---|---|
| `default` | Normal read/write through the regular permission chain | Nothing extra (hard denies still apply) |
| `read_only` | Read/neutral tools; any non-writing shell command, including pipelines, read probes and inline script reads | Write-like tools; write-related shell, including redirections, write commands and inline Python/Node writes |
| `write_only` | Neutral tools; write tools and non-reading shell commands still go to JEV adjudication | Read-like tools; read-related shell, including read commands and inline script reads |

- Under `read_only`, shell reads allowed directly by the gate never reach JEV, so no `Tool permission` line appears in the demo block; only calls that actually reach JEV are adjudicated.
- Under `write_only`, writes that pass the gate still go through JEV permission adjudication; they are not unconditionally allowed.
- Direction analysis covers common POSIX/PowerShell commands and inline Python/Node read/write APIs, but it is not a full interpreter.

### Permission verdicts

Chain: hard deny `hard_deny` → access gate `permission_gate` → deterministic rules (built-in reads, task approval, local-only sensitive input) → JEV verdict.

| Verdict | Meaning | Behaviour |
|---|---|---|
| `allow (jev)` | Clearly within the authorized task and low risk | Plugin does not block or ask; any remaining prompt depends on OpenCode's own permission config |
| `ask (human)` | Unclear authorization, unknown risk, or JEV unavailable | Not auto-allowed; defers to OpenCode's native prompt (may run silently if the host auto-allows) |
| `block (jev_deny)` | JEV denies the call | Throws and blocks; the tool does not execute |

> OpenCode 1.19.x does not fire the plugin `permission.ask` hook; `ask` relies on the host's native prompt, e.g. `"permission": {"bash": "ask"}`.

## Install

Requires **OpenCode 1.19.x** (V1 plugin API), **Node.js 22+**, and an OpenCode configured to use a **DeepSeek** model.

**1. Clone the repository and install dependencies:**

Clone the repository (skip `git clone` if you already downloaded it or have a local checkout), then **enter the repository directory containing `package.json`** and install dependencies.

macOS / Linux:

```bash
git clone https://github.com/qwerty-yes/tyrgznsj.git
cd tyrgznsj
npm install
pwd
```

Windows PowerShell:

```powershell
git clone https://github.com/qwerty-yes/tyrgznsj.git
cd tyrgznsj
npm install
(Get-Location).Path
```

- Clone it anywhere you like; the only requirement is that `npm install` runs in the directory containing `package.json`.
- After installation, a `node_modules/` directory appears inside that directory.
- The final `pwd` / `(Get-Location).Path` output is the absolute plugin path to use in the next step (if your repository folder has a different name, use the actual folder path).

**2. Register the plugin in `opencode.json(c)`:**

Add the following to the `opencode.json` or `opencode.jsonc` used by OpenCode (either in the project root or in the global config):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["/absolute/path/to/tyrgznsj"]
}
```

Replace `/absolute/path/to/tyrgznsj` with the **absolute plugin directory path printed in step 1**; that directory must contain `package.json` and `index.ts`:

- macOS / Linux example: `/Users/you/plugins/tyrgznsj`.
- Windows example: `C:/opencode-plugins/tyrgznsj`, or `C:\\opencode-plugins\\tyrgznsj` (backslashes must be escaped in JSON).
- Point to the repository folder itself, not its `src` subdirectory and not its parent directory.
- Alternatively, copy the whole repository into `.opencode/plugin/sentinel/` in your workspace and use that copied folder's absolute path.

Use `plugin` (singular); `plugins` is the V2 key and is ignored by OpenCode 1.19.x. An absolute local path, a `file://` URL or a published npm package name all work.

**3. Configure the models and JEV credential**:

- **OpenCode chat model**: must be a **DeepSeek** model (the plugin maps tiers to DeepSeek's reasoning effort variants `low` / `high` / `max`); pick a DeepSeek model in OpenCode with `/models` after startup.
- **Decision model**: uses the **Aliyun Bailian System One** endpoint.
- There is only one configuration method: set environment variables **temporarily** in the same terminal session that launches `opencode` (they expire when the terminal closes and are not written to any config file).

macOS / Linux:

```bash
export DEEPSEEK_API_KEY="your-deepseek-api-key"
export OPENCODE_JEV_API_KEY="your-api-key"
export OPENCODE_JEV_URL="https://<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1/systemone"
export OPENCODE_JEV_MODEL="decision-model"
```

Windows PowerShell:

```powershell
$env:DEEPSEEK_API_KEY = "your-deepseek-api-key"
$env:OPENCODE_JEV_API_KEY = "your-api-key"
$env:OPENCODE_JEV_URL = "https://<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1/systemone"
$env:OPENCODE_JEV_MODEL = "decision-model"
```

Environment variables are read when the plugin loads; restart OpenCode after changing them.

**4. Run OpenCode** and submit a task. Use `/jev` to inspect status.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `OPENCODE_JEV_API_KEY` | — | JEV API credential (required) |
| `OPENCODE_JEV_URL` | `https://openrouter.ai/api/alpha/decisions` | Decisions endpoint |
| `OPENCODE_JEV_MODEL` | `typesafe/jev-1.13` | JEV model |
| `OPENCODE_JEV_VARIANT_SMALL` / `_NORMAL` / `_STRONG` | `low` / `high` / `max` | Reasoning-effort variant per tier |
| `OPENCODE_JEV_TIMEOUT_MS` | `3000` | Per-request timeout (`1`–`60000`) |
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.5` | Minimum confidence for access mode and tier |
| `OPENCODE_JEV_PACE_CONFIDENCE` | `0.8` | Minimum confidence for response pace |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | Minimum confidence for permission verdicts |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | Minimum confidence for outcome verdicts |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | Automatic correction budget (hard cap 2) |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | Attach `git diff --stat` to outcome evidence |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | Raise reasoning effort one tier on `retry`/`replan` |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | Highest tier an escalation may reach |
| `OPENCODE_JEV_LOG_DIR` | platform state dir | Per-session JSONL decision logs |
| `OPENCODE_JEV_ENABLED` | `true` | Set `false` to disable remote decisions |

Invalid configuration degrades instead of crashing: routing falls back to `default` access, `normal` pace and the current reasoning effort; permission adjudication keeps the gate and deterministic layering; outcome judging is skipped.

## Commands and demo mode

| Command | Purpose |
|---|---|
| `/jev` | Show current task access, pace, tier and status |
| `/jev stats` | Summarize session routes, pace, permissions, outcomes, JEV calls and tokens |
| `/jev on` / `/jev off` | Enable or disable governance for this session |
| `/jev demo [on\|off]` | Toggle demo mode; a bare command toggles it |

When demo mode is on, a settling task appends a `[jev demo]` notice listing the triggered checkpoints, confidence and effects. It triggers no model reply and is not counted as a model run. Each new task starts a fresh demo transcript.

Commands are registered through the plugin `config` hook; if they do not appear, add them manually:

```jsonc
{
  "command": {
    "jev": { "template": "OpenCode Sentinel status.", "description": "Show or toggle OpenCode Sentinel" }
  }
}
```

## Limitations

- Workflow control, not an OS sandbox: the plugin runs with the same privileges as OpenCode.
- OpenCode 1.19.x does not fire `permission.ask`; JEV `ask` defers to the host's native prompt and may auto-run when configured that way.
- The permission gate classifies by operation direction and covers common commands and inline script read/write APIs, but rare obfuscated forms may be missed or conservatively blocked.
- Task state, correction counters and demo transcripts are in memory only and lost on restart.
- `/jev` needs a model turn to surface its status line; OpenCode has no server-side status bar API.
- The outcome judge depends on `session.idle` and the session message format, and may need updates if host APIs change.
- Child sessions (`parentID`) are not governed and inherit the parent's routing.

## Development

```bash
npm install
npm run typecheck
npm test
```

Tests cover pure decision modules plus V1 plugin wiring with a mocked OpenCode client. [scripts/mock-jev.mjs](scripts/mock-jev.mjs) provides a deterministic local Decisions API for manual testing, and design notes live in [docs/design.md](docs/design.md).

## License

MIT. See [LICENSE](LICENSE).
