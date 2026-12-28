/**
 * `/jev stats` — aggregate a session's JSONL decision log into a compact,
 * human-readable summary (counts, JEV calls, latency, tokens).
 *
 * Pure functions over DecisionLogEntry[]: no I/O here, easy to test.
 */

import type { DecisionLogEntry } from "./log.ts"

export interface DecisionStats {
	total: number
	byKind: {
		route: number
		permission: number
		outcome: number
		switch: number
		tool_review: number
		compaction: number
	}
	route: {
		direct: number
		planOnly: number
		planThenExecute: number
		tierKept: number
		unavailable: number
	}
	permission: { allow: number; ask: number; deny: number }
	outcome: {
		finish: number
		lowConfidence: number
		unavailable: number
		invalid: number
		contextTooLarge: number
		corrections: number
		budgetExhausted: number
		planning: number
		executing: number
	}
	switch: { continueTask: number; newTask: number; cancelTask: number; degraded: number }
	toolReview: { continue: number; retryTool: number; changeApproach: number; stop: number; degraded: number }
	compaction: { preserved: number }
	jev: {
		calls: number
		avgLatencyMs: number | undefined
		maxLatencyMs: number | undefined
		inputTokens: number
		outputTokens: number
	}
	errors: number
}

export function summarizeDecisions(entries: readonly DecisionLogEntry[]): DecisionStats {
	const stats: DecisionStats = {
		total: entries.length,
		byKind: { route: 0, permission: 0, outcome: 0, switch: 0, tool_review: 0, compaction: 0 },
		route: { direct: 0, planOnly: 0, planThenExecute: 0, tierKept: 0, unavailable: 0 },
		permission: { allow: 0, ask: 0, deny: 0 },
		outcome: {
			finish: 0,
			lowConfidence: 0,
			unavailable: 0,
			invalid: 0,
			contextTooLarge: 0,
			corrections: 0,
			budgetExhausted: 0,
			planning: 0,
			executing: 0,
		},
		switch: { continueTask: 0, newTask: 0, cancelTask: 0, degraded: 0 },
		toolReview: { continue: 0, retryTool: 0, changeApproach: 0, stop: 0, degraded: 0 },
		compaction: { preserved: 0 },
		jev: { calls: 0, avgLatencyMs: undefined, maxLatencyMs: undefined, inputTokens: 0, outputTokens: 0 },
		errors: 0,
	}
	let latencySum = 0

	for (const entry of entries) {
		if (entry.error !== undefined) stats.errors += 1
		if (typeof entry.latencyMs === "number") {
			stats.jev.calls += 1
			latencySum += entry.latencyMs
			stats.jev.maxLatencyMs = Math.max(stats.jev.maxLatencyMs ?? 0, entry.latencyMs)
		}
		if (typeof entry.usage?.input_tokens === "number") stats.jev.inputTokens += entry.usage.input_tokens
		if (typeof entry.usage?.output_tokens === "number") stats.jev.outputTokens += entry.usage.output_tokens

		const effective = entry.effective
		if (entry.decisionKind === "route") {
			stats.byKind.route += 1
			if (effective.includes("remote decisions unavailable")) {
				stats.route.unavailable += 1
				continue
			}
			const [strategyPart = "", tierPart = ""] = effective.split(",").map((part) => part.trim())
			if (strategyPart === "direct") stats.route.direct += 1
			else if (strategyPart === "plan_only") stats.route.planOnly += 1
			else if (strategyPart === "plan_then_execute") stats.route.planThenExecute += 1
			if (tierPart.includes("kept current model")) stats.route.tierKept += 1
		} else if (entry.decisionKind === "permission") {
			stats.byKind.permission += 1
			if (effective.startsWith("allow")) stats.permission.allow += 1
			else if (effective.startsWith("ask")) stats.permission.ask += 1
			else if (effective.startsWith("block")) stats.permission.deny += 1
		} else if (entry.decisionKind === "outcome") {
			stats.byKind.outcome += 1
			if (entry.correctionPhase === "planning") stats.outcome.planning += 1
			else stats.outcome.executing += 1
			if (effective.startsWith("correct")) stats.outcome.corrections += 1
			else if (effective.includes("corrections budget exhausted")) stats.outcome.budgetExhausted += 1
			else if (effective === "settle (finish)") stats.outcome.finish += 1
			else if (effective.includes("confidence")) stats.outcome.lowConfidence += 1
			else if (effective.includes("request failed")) stats.outcome.unavailable += 1
			else if (effective.includes("invalid answers")) stats.outcome.invalid += 1
			else if (effective.includes("context too large")) stats.outcome.contextTooLarge += 1
		} else if (entry.decisionKind === "switch") {
			stats.byKind.switch += 1
			if (effective.startsWith("continue_task")) stats.switch.continueTask += 1
			else if (effective.startsWith("cancel_task")) stats.switch.cancelTask += 1
			else if (effective.startsWith("new_task")) stats.switch.newTask += 1
			if (effective.includes("(degraded:")) stats.switch.degraded += 1
		} else if (entry.decisionKind === "tool_review") {
			stats.byKind.tool_review += 1
			if (effective.startsWith("retry_tool")) stats.toolReview.retryTool += 1
			else if (effective.startsWith("change_approach")) stats.toolReview.changeApproach += 1
			else if (effective.startsWith("stop")) stats.toolReview.stop += 1
			else if (effective.startsWith("continue")) stats.toolReview.continue += 1
			if (effective.includes("(degraded:")) stats.toolReview.degraded += 1
		} else if (entry.decisionKind === "compaction") {
			stats.byKind.compaction += 1
			if (effective.startsWith("preserved")) stats.compaction.preserved += 1
		}
	}

	if (stats.jev.calls > 0) stats.jev.avgLatencyMs = Math.round(latencySum / stats.jev.calls)
	return stats
}

/** Format the stats as `[jev]`-prefixed lines for `/jev stats`. */
export function formatDecisionStats(stats: DecisionStats, footer?: string): string {
	const latency =
		stats.jev.calls > 0 ? `avg ${stats.jev.avgLatencyMs}ms, max ${stats.jev.maxLatencyMs}ms` : "none"
	const extraKinds = stats.byKind.switch + stats.byKind.tool_review + stats.byKind.compaction
	const lines = [
		`[jev] JEV stats: ${stats.total} decisions (route ${stats.byKind.route}, permission ${stats.byKind.permission}, outcome ${stats.byKind.outcome}${extraKinds > 0 ? `, switch ${stats.byKind.switch}, tool-review ${stats.byKind.tool_review}, compaction ${stats.byKind.compaction}` : ""}) | JEV calls ${stats.jev.calls} (${latency}; in ${stats.jev.inputTokens} tok, out ${stats.jev.outputTokens} tok)`,
		`[jev] routes: direct ${stats.route.direct}, plan_only ${stats.route.planOnly}, plan_then_execute ${stats.route.planThenExecute}, tier kept ${stats.route.tierKept}, degraded ${stats.route.unavailable} | permissions: allow ${stats.permission.allow}, ask ${stats.permission.ask}, block ${stats.permission.deny}`,
		`[jev] outcomes: finish ${stats.outcome.finish}, low-confidence ${stats.outcome.lowConfidence}, corrections ${stats.outcome.corrections}, budget-exhausted ${stats.outcome.budgetExhausted}, invalid ${stats.outcome.invalid}, unavailable ${stats.outcome.unavailable}, too-large ${stats.outcome.contextTooLarge} | by phase: planning ${stats.outcome.planning}, executing ${stats.outcome.executing}${stats.errors > 0 ? ` | errors ${stats.errors}` : ""}`,
	]
	if (extraKinds > 0) {
		lines.push(
			`[jev] switches: continue ${stats.switch.continueTask}, new ${stats.switch.newTask}, cancel ${stats.switch.cancelTask}, degraded ${stats.switch.degraded} | tool reviews: continue ${stats.toolReview.continue}, retry ${stats.toolReview.retryTool}, change-approach ${stats.toolReview.changeApproach}, stop ${stats.toolReview.stop}, degraded ${stats.toolReview.degraded} | compaction: preserved ${stats.compaction.preserved}`,
		)
	}
	if (footer !== undefined && footer !== "") lines.push(`[jev] ${footer}`)
	return lines.join("\n")
}
