# Changelog

## Unreleased

- Replaced the narrow shell allowlists in the permission gate with directional
  command analysis (`src/command-effects.ts`). `read_only` now blocks only
  write-related calls (write tools, write-like custom tools, file-writing shell
  commands, redirections, inline script writes) and allows arbitrary read-only
  shell commands, pipelines, PowerShell read cmdlets/projections and Python/Node
  read probes (e.g. `Get-ChildItem -Force -File | ForEach-Object { $_.Name }`,
  `python -c "...find_spec..."`, `[Console]::OutputEncoding=...; ...`).
  `write_only` blocks only read-related calls (read tools, read shell commands,
  inline script reads) and lets writes/neutral operations continue to JEV
  adjudication. Unknown non-opposite-direction tools pass to the normal
  permission chain instead of failing closed. The permission gate applies only
  to the first reply of a task (all tool calls in that reply); after the first
  `session.idle` it closes, so outcome-driven correction continuations are no
  longer restricted by it (hard denies and regular permission checks still run).
- Added a response-pace preference gate `response_pace` (`normal` / `urgent`
  / `unhurried`) asked alongside `access_mode` and `tier` in the same JEV
  request. `normal` adds no instruction; `urgent` and `unhurried` append
  `[JEV RESPONSE PACE ...]` instructions to `message.system` that change answer
  style/verbosity only (never tier, access, safety or verification; explicit
  user format requests win). Low confidence (new
  `OPENCODE_JEV_PACE_CONFIDENCE`, default `0.8`), missing answers or request
  failure fall back to `normal`. Task state stores `responsePace`; `/jev`,
  decision logs, demo output and `/jev stats` (`response pace:` counts) show it.
- Replaced `plan_strategy` (and all planning phases) with a task-level
  permission gate `access_mode`: `default` (read + write), `read_only`
  (blocks write-related calls only) and `write_only` (blocks read-related calls
  only). Read/neutral tools and non-writing shell commands work in `read_only`;
  writes and neutral tools continue to JEV adjudication in `write_only`.
  `access_mode` and `tier` share
  one JEV request; low confidence, missing answers or request failure fall back
  to `default`. Restricted modes append a `[JEV ACCESS MODE ...]` instruction
  to `message.system`. Permission flow is now hard-deny → permission gate →
  deterministic rules → JEV adjudication; gate blocks log as
  `block (permission_gate)` and cannot be overridden by JEV `allow`.
- Removed the planning phases `planning` / `executing` / `plan_only`, the
  read-only plan instruction, execution instruction, plan self-healing and
  automatic plan-to-execution continuation, along with `correctionPhase`, the
  outcome planning branch, `phase_gate` logs and stats `by phase`.
- Model tier now changes reasoning effort instead of switching models:
  `chat.message` records the task `variant` and writes `output.message.variant`
  (defaults `small → low`, `normal → high`, `strong → max`, overridable with
  `OPENCODE_JEV_VARIANT_SMALL/NORMAL/STRONG`); `chat.params` merges the
  variant's option fragment into each model request (e.g. `reasoningEffort`),
  and injected correction prompts carry the same `variant`.
  `OPENCODE_JEV_MODEL_*` and the model-switch guards are removed. If the
  current model's catalogue lists `variants` without the target one, the current
  reasoning effort is kept and a warning is logged.
- `access_mode` and `tier` criteria sent to JEV spell out what each choice
  means (with concrete examples), so routine text tasks can be classified
  consistently rather than relying on coding-only wording.
- Removed the `tool_review` (`tool.execute.after`) and compaction checkpoint
  (`experimental.session.compacting`) decision points, along with their stats
  and log fields and the `planExcerpt` state field.

## 0.2.0

- OpenCode **V1** plugin implementation (`@opencode-ai/plugin`, `plugin` config key)
  with four decision points:
  - Route + tier in `chat.message`: `output.message.model` is rewritten for the
    current run only, so no session-wide model switch is needed.
  - Read-only plan phase: planning instruction appended to `output.message.system`;
    `tool.execute.before` enforces the gate with full arguments and an allowlist
    for read-only shell commands.
  - Permission adjudication in `tool.execute.before`: phase gate → deterministic
    hard denies → JEV verdict. `deny` blocks, `allow` proceeds, `ask` falls through
    to OpenCode's native permission prompt.
  - Outcome judgment on `session.idle`: reads the latest run, then continues with
    `client.session.prompt()` for accepted plans and bounded corrections.
- Task state is kept in memory per session (the V1 API has no storage hook).
- Planning self-healing: blocked planning calls return guidance to deliver the
  plan as text (`Plan:` header), and a planning run without plan evidence is
  nudged back onto the plan instruction within the shared correction budget.
  Phase-gate blocks are logged as `block (phase_gate)`.
- `/jev` status/control command plus `/jev stats`, which aggregates the session's
  JSONL decision log into route, permission and outcome counts and JEV call,
  latency and token usage.
- Adaptive model escalation on outcome corrections: each `retry`/`replan`
  steps the task tier up one level (`small → normal → strong`), capped by
  `OPENCODE_JEV_CORRECTION_MAX_TIER` and toggleable with
  `OPENCODE_JEV_CORRECTION_ESCALATION`; manual override, catalogue and auth
  guards still apply.
- Two additional decision points:
  - Tool result review (`tool.execute.after`): deterministic prefilter for
    failed/suspicious results, sensitive outputs skipped, at most 4 JEV
    requests per user turn, non-`continue` guidance appended to the tool
    output in the same run.
  - Compaction checkpoint (`experimental.session.compacting`): appends a
    `[JEV CHECKPOINT]` block (task facts, original request, accepted plan
    excerpt, approved actions, phase constraints) so governance facts survive
    compaction; logged as `compaction`.
- `/jev stats` now classifies `tool_review` and `compaction`
  decisions (including degradations) alongside the original three kinds.
- Demo mode (`/jev demo [on|off]`, bare `/jev demo` toggles; session-level, off
  by default): after each task settles, a `[jev demo]` notice block is appended
  via a `noReply` prompt listing the decision points the task triggered, their
  confidence and effects (route, tier, permission, tool review, compaction,
  outcome/correction/escalation). It never alters governance.
- Outcome evidence now includes the assistant's final response (`assistant_response`,
  truncated and sensitive content omitted). Text-only deliverables and
  preview-then-confirm requests (e.g. show a poem, write the file only after the
  user approves) no longer look like missing evidence, so they settle as `finish`
  instead of triggering retry corrections or premature side effects.
- Plugin warnings (low-confidence route/tier fallbacks, model guards, injection
  failures) are written to `warnings-<session>.log` / `warnings.log` in the log
  directory instead of `console.warn`, so OpenCode no longer overlays them on
  the prompt input box.
- Per-session JSONL decision logs with redaction and restricted permissions.
- Subagent sessions (with `parentID`) are not governed.
- Unit tests for the pure decision modules, V1 plugin wiring tests, and a
  deterministic local mock Decisions API (`scripts/mock-jev.mjs`) for manual
  and end-to-end testing.
