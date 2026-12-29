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
	}
	route: {
		default: number
		readOnly: number
		writeOnly: number
		pace: { normal: number; urgent: number; unhurried: number }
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
	}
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
		byKind: { route: 0, permission: 0, outcome: 0 },
		route: {
			default: 0,
			readOnly: 0,
			writeOnly: 0,
			pace: { normal: 0, urgent: 0, unhurried: 0 },
			tierKept: 0,
			unavailable: 0,
		},
		permission: { allow: 0, ask: 0, deny: 0 },
		outcome: {
			finish: 0,
			lowConfidence: 0,
			unavailable: 0,
			invalid: 0,
			contextTooLarge: 0,
			corrections: 0,
			budgetExhausted: 0,
		},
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
			const [accessPart = "", tierPart = "", pacePart = ""] = effective.split(",").map((part) => part.trim())
			if (accessPart === "default") stats.route.default += 1
			else if (accessPart === "read_only") stats.route.readOnly += 1
			else if (accessPart === "write_only") stats.route.writeOnly += 1
			if (pacePart === "normal") stats.route.pace.normal += 1
			else if (pacePart === "urgent") stats.route.pace.urgent += 1
			else if (pacePart === "unhurried") stats.route.pace.unhurried += 1
			if (tierPart.includes("kept current")) stats.route.tierKept += 1
		} else if (entry.decisionKind === "permission") {
			stats.byKind.permission += 1
			if (effective.startsWith("allow")) stats.permission.allow += 1
			else if (effective.startsWith("ask")) stats.permission.ask += 1
			else if (effective.startsWith("block")) stats.permission.deny += 1
		} else if (entry.decisionKind === "outcome") {
			stats.byKind.outcome += 1
			if (effective.startsWith("correct")) stats.outcome.corrections += 1
			else if (effective.includes("corrections budget exhausted")) stats.outcome.budgetExhausted += 1
			else if (effective === "settle (finish)") stats.outcome.finish += 1
			else if (effective.includes("confidence")) stats.outcome.lowConfidence += 1
			else if (effective.includes("request failed")) stats.outcome.unavailable += 1
			else if (effective.includes("invalid answers")) stats.outcome.invalid += 1
			else if (effective.includes("context too large")) stats.outcome.contextTooLarge += 1
		}
	}

	if (stats.jev.calls > 0) stats.jev.avgLatencyMs = Math.round(latencySum / stats.jev.calls)
	return stats
}

/** Format the stats as `[jev]`-prefixed lines for `/jev stats`. */
export function formatDecisionStats(stats: DecisionStats, footer?: string): string {
	const latency =
		stats.jev.calls > 0 ? `avg ${stats.jev.avgLatencyMs}ms, max ${stats.jev.maxLatencyMs}ms` : "none"
	const lines = [
		`[jev] JEV stats: ${stats.total} decisions (route ${stats.byKind.route}, permission ${stats.byKind.permission}, outcome ${stats.byKind.outcome}) | JEV calls ${stats.jev.calls} (${latency}; in ${stats.jev.inputTokens} tok, out ${stats.jev.outputTokens} tok)`,
		`[jev] routes: default ${stats.route.default}, read_only ${stats.route.readOnly}, write_only ${stats.route.writeOnly}, tier kept ${stats.route.tierKept}, degraded ${stats.route.unavailable} | permissions: allow ${stats.permission.allow}, ask ${stats.permission.ask}, block ${stats.permission.deny}`,
		`[jev] response pace: normal ${stats.route.pace.normal}, urgent ${stats.route.pace.urgent}, unhurried ${stats.route.pace.unhurried}`,
		`[jev] outcomes: finish ${stats.outcome.finish}, low-confidence ${stats.outcome.lowConfidence}, corrections ${stats.outcome.corrections}, budget-exhausted ${stats.outcome.budgetExhausted}, invalid ${stats.outcome.invalid}, unavailable ${stats.outcome.unavailable}, too-large ${stats.outcome.contextTooLarge}${stats.errors > 0 ? ` | errors ${stats.errors}` : ""}`,
	]
	if (footer !== undefined && footer !== "") lines.push(`[jev] ${footer}`)
	return lines.join("\n")
}
