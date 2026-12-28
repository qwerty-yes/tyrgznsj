/**
 * Decision ⑤ — task relation on a new user message (docs/design.md §15.1).
 *
 * When a task is still active, the plugin asks JEV whether the next message
 * continues that task (keeping its phase, plan and corrections budget), starts
 * a new task, or cancels it. Failures degrade to `new_task` (the old behavior).
 */

import type { JevClient, JevDecideRequest, JevResponse, JevUsage } from "./client.ts"
import { JevError } from "./client.ts"
import type { JevConfig } from "./config.ts"
import { scrubSecretLiterals, truncateText } from "./evidence.ts"
import { taskRelationQuestion, type TaskRelation } from "./questions.ts"

export interface ActiveTaskSummary {
	taskId: string
	phase: string
	originalPrompt: string
	correctionsUsed: number
}

export interface TaskSwitchDecision {
	relation: TaskRelation
	confidence: number | undefined
	/** Set when the request failed or confidence was below threshold; relation then falls back to new_task. */
	degradedReason: string | undefined
	errorReason: string | undefined
	latencyMs: number | undefined
	usage: JevUsage | undefined
}

export async function decideTaskSwitch(
	decide: JevClient["decide"],
	config: JevConfig,
	active: ActiveTaskSummary,
	message: string,
): Promise<TaskSwitchDecision> {
	const request: JevDecideRequest = {
		state: {
			active_task: {
				task_id: active.taskId,
				phase: active.phase,
				corrections_used: active.correctionsUsed,
				original_prompt: scrubSecretLiterals(truncateText(active.originalPrompt, 1200), [config.apiKey]),
			},
			new_message: scrubSecretLiterals(truncateText(message, 1200), [config.apiKey]),
		},
		questions: { task_relation: taskRelationQuestion },
	}

	let response: JevResponse
	try {
		response = await decide(request)
	} catch (error) {
		const reason = error instanceof JevError ? error.reason : "transport_or_schema_error"
		return {
			relation: "new_task",
			confidence: undefined,
			degradedReason: `unavailable (${reason})`,
			errorReason: String(reason),
			latencyMs: undefined,
			usage: undefined,
		}
	}

	const answer = response.answers["task_relation"]
	if (answer?.type === "choice") {
		if (answer.confidence >= config.routeConfidence) {
			return {
				relation: answer.choice as TaskRelation,
				confidence: answer.confidence,
				degradedReason: undefined,
				errorReason: undefined,
				latencyMs: response.latencyMs,
				usage: response.usage,
			}
		}
		return {
			relation: "new_task",
			confidence: answer.confidence,
			degradedReason: `low confidence ${answer.confidence.toFixed(2)} < ${config.routeConfidence}`,
			errorReason: undefined,
			latencyMs: response.latencyMs,
			usage: response.usage,
		}
	}

	return {
		relation: "new_task",
		confidence: undefined,
		degradedReason: "answer missing",
		errorReason: undefined,
		latencyMs: response.latencyMs,
		usage: response.usage,
	}
}
