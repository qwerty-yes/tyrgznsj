/**
 * Decision ⑦ — compaction checkpoint (`experimental.session.compacting`, docs/design.md §15.3).
 *
 * Local deterministic decision: when OpenCode compacts a session with an
 * active task, a governance checkpoint is appended to the compaction prompt
 * context so the task state, plan and correction budget survive compaction.
 */

import { scrubSecretLiterals, truncateText } from "./evidence.ts"
import type { JevState } from "./state.ts"

const MAX_PROMPT_CHARS = 600
const MAX_PLAN_CHARS = 1200
const MAX_APPROVED_ACTIONS = 8
const MAX_ACTION_CHARS = 120

export interface CompactionCheckpointInput {
	state: JevState
	approvedActions: readonly string[]
	maxCorrections: number
	secretLiterals?: readonly string[]
}

export function buildCompactionCheckpoint(input: CompactionCheckpointInput): string {
	const secrets = input.secretLiterals ?? []
	const clean = (text: string, maxChars: number) => truncateText(scrubSecretLiterals(text, secrets), maxChars)
	const { state } = input
	const lines = [
		"[JEV CHECKPOINT - preserve across compaction]",
		`task: ${state.taskId} | phase: ${state.phase} | tier: ${state.tier} | corrections: ${state.correctionsUsed}/${input.maxCorrections}`,
		`original_request: ${clean(state.originalPrompt, MAX_PROMPT_CHARS)}`,
	]
	if (state.planExcerpt !== undefined && state.planExcerpt !== "") {
		lines.push(`plan_to_preserve: ${clean(state.planExcerpt, MAX_PLAN_CHARS)}`)
	}
	if (input.approvedActions.length > 0) {
		const actions = input.approvedActions
			.slice(-MAX_APPROVED_ACTIONS)
			.map((action) => clean(action, MAX_ACTION_CHARS))
			.join("; ")
		lines.push(`approved_actions: ${actions}`)
	}
	lines.push(
		state.phase === "planning" || state.phase === "plan_only"
			? "constraints: read-only planning phase is still active - no edits/writes, shell only read-only allowlist."
			: state.phase === "awaiting_plan_decision"
				? "constraints: plan delivered - waiting for the user to choose execute, replan, or stop; do not execute until the user answers."
				: "constraints: task is still active - do not mark it complete until the requested deliverable is verified.",
	)
	lines.push("Keep these governance facts in the compacted context so the task, plan and correction budget survive compaction.")
	return lines.join("\n")
}
