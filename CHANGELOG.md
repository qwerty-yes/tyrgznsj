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
- Per-session JSONL decision logs with redaction and restricted permissions.
- Subagent sessions (with `parentID`) are not governed.
- Unit tests for the pure decision modules, V1 plugin wiring tests, and a
  deterministic local mock Decisions API (`scripts/mock-jev.mjs`) for manual
  and end-to-end testing.
