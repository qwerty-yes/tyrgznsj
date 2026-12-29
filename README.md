<div align="center">

# OpenCode Sentinel

**A second pair of eyes for every OpenCode run.**

Sentinel hooks into [OpenCode](https://opencode.ai) and sets up five JEV-backed checkpoints around the agent loop: decide the task's read/write access, match the user's response pace, tune the current model's reasoning effort, clear or hold a tool call, and decide whether work is really done. Every verdict carries a confidence score — act when it is high, fall back when it is not, and hand the decision back to you when it matters.

`Permission gate` · `Response pace` · `Reasoning effort` · `Tool permission` · `Outcome validation`

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![OpenCode 1.19.x](https://img.shields.io/badge/OpenCode-1.19.x-6f42c1)
![TypeScript 5.x](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![powered by JEV](https://img.shields.io/badge/powered_by-JEV_Decisions_API-7c3aed)

Rules hold the hard lines. JEV handles the in-between calls. You get the uncertain and risky ones.

**English** | **[简体中文](README.zh-CN.md)**

</div>

---

## Overview

| Layer | Owner | Responsibility |
|---|---|---|
| Hard lines | plugin rules (deterministic) | dangerous-command hard deny, access permission gate, built-in read allow |
| In-between | JEV Decisions API | read/write access classification, response pace, reasoning effort, permission verdicts, outcome checks |
| Uncertain / risky | you | low-confidence fallbacks and `ask` verdicts via OpenCode's native prompt |

## Decision points

| # | Decision | OpenCode V1 hook | Output | What happens |
|---|---|---|---|---|
| 1 | Permission gate | `chat.message` | `default` / `read_only` / `write_only` | Classifies the task's read/write restriction: read-only blocks writes, strict write-only blocks reads; low confidence falls back to `default` |
| 2 | Response pace | `chat.message` | `normal` / `urgent` / `unhurried` | Classifies the user's desired reply speed/detail and appends a response-pace instruction; low confidence falls back to `normal` |
| 3 | Model tier (reasoning effort) | `chat.message` → `chat.params` | `small` / `normal` / `strong` | Maps to the current model's reasoning effort (`low` / `high` / `max` by default); the model never changes |
| 4 | Permission | `tool.execute.before` (+ `permission.ask` when the host fires it) | allow / ask / deny | Dangerous-command hard deny → permission gate → deterministic rules → JEV → OpenCode's own prompt for `ask` |
| 5 | Outcome | `event: session.idle` | `finish` / `retry` / `replan` | Validates the final delivery; bounded corrections, with reasoning effort stepped up |

`access_mode`, `response_pace` and `tier` share one JEV request. `read_only` blocks only write-related tools and shell commands (redirections, inline script writes, etc.), allowing read/neutral tools and any non-writing shell command; `write_only` blocks only read-related tools and shell commands (including inline script reads), while writes and neutral operations continue to JEV adjudication; `default` adds no restriction. Low confidence, missing answers or request failure always fall back to `default` access, `normal` pace and the current reasoning effort; restricted modes never loosen due to low confidence. Corrections have a hard budget of **2**.

```text
user prompt
   │
   ▼
route: access_mode + response_pace + tier
   ├─ default (read + write)
   ├─ read_only (no modifications)
   ├─ write_only (strict, no reads)
   └─ normal / urgent / unhurried (response pace)
        │
        ▼
   tool.execute.before: hard deny → permission gate → deterministic rules → JEV
        │
        ▼
   idle → outcome validates delivery
      ├─ finish → settle
      └─ retry/replan → correct + continue
```

- Restricted access is enforced in two places: the matching `[JEV ACCESS MODE ...]` instruction is appended to `message.system`, and `tool.execute.before` enforces the same gate with the full argument payload. Gate blocks never call JEV and cannot be overridden by a JEV `allow`. The gate applies only to the first reply of a task (including all tool calls in that reply); once the first `session.idle` fires, the gate closes and outcome-driven correction continuations are no longer restricted by it (hard denies and the regular permission chain still apply).
- Response pace only changes answer style and verbosity: `urgent` prioritizes the fastest useful concise answer, `unhurried` is thorough and carefully verified, and `normal` adds no instruction. It never changes the tier, permission gate, safety rules or outcome validation, never skips required verification, and explicit user format requests always win.
- Permission flow: dangerous-command hard deny → permission gate → deterministic rules → JEV adjudication → OpenCode's own permission prompt for `ask` verdicts.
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

**4. Run OpenCode** and submit a task. Use `/jev` to inspect the current task, `/jev stats` to summarize this session's decisions (routes, response pace, permissions, outcomes, JEV calls/latency/tokens), `/jev off` / `/jev on` to toggle OpenCode Sentinel for the session, and `/jev demo on` / `/jev demo off` (or a bare `/jev demo` to toggle) to enable demo mode: when a task settles, a `[jev demo]` block is appended after the normal answer listing the decision points it triggered, their confidence and what each one did (permission gate, response pace, tier, permission, outcome and correction escalation). The command is registered through the plugin's `config` hook; if your build does not list it, add it manually:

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
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.5` | Minimum confidence for access-mode and tier answers |
| `OPENCODE_JEV_PACE_CONFIDENCE` | `0.8` | Minimum confidence for response-pace answers |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | Minimum confidence for permission answers |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | Minimum confidence for outcome answers |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | Automatic correction budget (hard cap 2) |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | Attach `git diff --stat` to outcome evidence |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | On outcome `retry`/`replan`, raise reasoning effort one tier for the correction |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | Highest tier an escalation step may reach (`small`/`normal`/`strong`) |
| `OPENCODE_JEV_LOG_DIR` | platform state dir | Per-session JSONL decision logs |
| `OPENCODE_JEV_ENABLED` | `true` | Set `false` to disable remote decisions |

Invalid configuration degrades instead of crashing: routing falls back to `default` access, `normal` pace and the current reasoning effort; permission adjudication keeps the access gate and deterministic layering; outcome judging is skipped.

## How it maps to OpenCode V1

- **Route** — `chat.message` calls JEV before the user message is saved, records the task's reasoning-effort `variant` and writes `output.message.variant`; `chat.params` then merges that variant's options into the actual model request (e.g. DeepSeek's `reasoning_effort`). The model is never switched and the tier applies to that run only. The current reasoning effort is kept when confidence is below the threshold, the mapped variant name is invalid, or the model catalogue explicitly lists variants without the target one; each one-time warning is written to `warnings-<session>.log` in the log directory instead of being printed to the prompt area.
- **Access gate** — `chat.message` stores JEV's `access_mode` as the task's read/write restriction: `default` (read + write), `read_only` (only read/neutral tools and the read-only shell allowlist), `write_only` (strictly only write/neutral tools and the explicit write-command allowlist; reads and unknown/custom tools are blocked). Restricted modes append a `[JEV ACCESS MODE ...]` instruction to `output.message.system` (OpenCode appends `message.system` to the request system prompt), and `tool.execute.before` enforces the same gate with full arguments, returning guidance that explains the restriction. Under `write_only`, write calls that pass the gate still go through JEV permission adjudication; gate blocks are logged as `block (permission_gate)`.
- **Response pace** — `chat.message` stores JEV's `response_pace` on the task state: `normal` adds no system instruction; `urgent` appends `[JEV RESPONSE PACE - URGENT]` asking for a concise, direct, fastest useful answer; `unhurried` appends `[JEV RESPONSE PACE - UNHURRIED]` asking for a thorough, carefully verified answer. Pace only affects answer style and verbosity; it never changes the tier, permission gate, safety rules or outcome validation. Low confidence, missing answers or request failure fall back to `normal`.
- **Stats** — `/jev stats` aggregates the session's JSONL decision log: access-mode distribution (`default` / `read_only` / `write_only`), response-pace distribution (`normal` / `urgent` / `unhurried`) and tier skips, permission allow/ask/block counts, outcome finish/correction/budget outcomes, and JEV call count, latency and token usage. It reads the log file, so it also covers decisions made before a restart.
- **Permission** — `tool.execute.before` runs before the tool's own permission request: dangerous-command hard deny → permission gate → deterministic rules → JEV verdict all happen here. A JEV `allow` proceeds (OpenCode's own prompt still applies if configured); `deny` throws and blocks the call; `ask` is not auto-allowed and defers to OpenCode's native permission rules (it runs silently when the host's `bash` permission is `allow`, and prompts when it is `ask`). The `permission.ask` hook is also implemented for builds that fire it, but OpenCode 1.19.x does not.
- **Outcome** — `event: session.idle` marks the end of a run. The judge reads `client.session.messages()`, converts the latest run's tool parts into tool evidence, and on `retry`/`replan` calls `client.session.prompt()` with a bounded correction. Each correction escalates the task's reasoning effort tier by one step (`small → normal → strong`, i.e. `low → high → max`) up to `OPENCODE_JEV_CORRECTION_MAX_TIER` and checks that the current model supports the target variant; the escalated reasoning effort is used for the correction prompt and the model stays the same. A read-only task's deliverable is a complete answer within the read-only scope, so it is not repeatedly corrected for being unable to write files.
- **Demo mode** — a session-level `/jev demo [on|off]` toggle (off by default; it only observes and never changes governance). When on, the plugin records triggered decision points in memory in lifecycle order and, once the task settles (outcome settle, exhausted correction budget, …), appends a `[jev demo]` block through `client.session.prompt(..., noReply: true)`. The notice triggers no model reply and is not counted as a model run. A new task starts a fresh demo transcript.
- **Subagents** — child sessions (those with a `parentID`) are not governed; they inherit the parent's routing.

## Limitations

- Workflow control, not an OS sandbox: the plugin runs with the same privileges as OpenCode.
- OpenCode 1.19.x does not fire the plugin `permission.ask` hook; JEV `ask` therefore defers to the host's native prompt, which may auto-allow when the user configured it that way.
- The permission gate classifies by operation direction: `read_only` blocks only writes, `write_only` blocks only reads. The analyzer covers common POSIX/PowerShell commands and inline Python/Node read/write APIs, but it is not a full interpreter, so rare obfuscated forms may be missed or conservatively blocked.
- Task state is in memory only and is not restored after a server restart.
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
