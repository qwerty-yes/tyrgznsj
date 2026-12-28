# Changelog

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
- Three additional decision points:
  - Task switch (`chat.message` while a task is active): `continue_task` keeps
    the task id, phase, plan excerpt, approved actions and correction budget
    (and restores the routed model); `cancel_task` clears the task;
    `new_task` or any degradation falls back to normal routing.
  - Tool result review (`tool.execute.after`): deterministic prefilter for
    failed/suspicious results, sensitive outputs skipped, at most 4 JEV
    requests per user turn, non-`continue` guidance appended to the tool
    output in the same run.
  - Compaction checkpoint (`experimental.session.compacting`): appends a
    `[JEV CHECKPOINT]` block (task facts, original request, accepted plan
    excerpt, approved actions, phase constraints) so governance facts survive
    compaction; logged as `compaction`.
- `/jev stats` now classifies `switch`, `tool_review` and `compaction`
  decisions (including degradations) alongside the original three kinds.
- Demo mode (`/jev demo [on|off]`, bare `/jev demo` toggles; session-level, off
  by default): after each task settles, a `[jev demo]` notice block is appended
  via a `noReply` prompt listing the decision points the task triggered, their
  confidence and effects (route, tier, task switch, permission, tool review,
  compaction, outcome/correction/escalation). It never alters governance.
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
