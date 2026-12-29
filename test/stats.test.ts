import { describe, expect, it } from "vitest"
import type { DecisionLogEntry } from "../src/log.ts"
import { formatDecisionStats, summarizeDecisions } from "../src/stats.ts"

function entry(partial: Partial<DecisionLogEntry> & Pick<DecisionLogEntry, "decisionKind" | "effective">): DecisionLogEntry {
	return { timestamp: "2026-12-21T00:00:00.000Z", taskId: "t1", ...partial }
}

describe("summarizeDecisions", () => {
	it("returns zeroed stats for an empty log", () => {
		const stats = summarizeDecisions([])
		expect(stats.total).toBe(0)
		expect(stats.jev).toEqual({ calls: 0, avgLatencyMs: undefined, maxLatencyMs: undefined, inputTokens: 0, outputTokens: 0 })
		expect(formatDecisionStats(stats)).toContain("JEV calls 0 (none")
	})

	it("classifies route, permission and outcome decisions from their effective strings", () => {
		const entries: DecisionLogEntry[] = [
			entry({ decisionKind: "route", effective: "default, small, urgent", latencyMs: 100, usage: { input_tokens: 10, output_tokens: 5 } }),
			entry({ decisionKind: "route", effective: "read_only, normal (kept current effort), normal", latencyMs: 200 }),
			entry({ decisionKind: "route", effective: "write_only, strong, unhurried", latencyMs: 300, usage: { input_tokens: 20 } }),
			entry({ decisionKind: "route", effective: "default, keep current model (remote decisions unavailable)" }),
			entry({ decisionKind: "permission", effective: "allow (jev)" }),
			entry({ decisionKind: "permission", effective: "ask (human)" }),
			entry({ decisionKind: "permission", effective: "block (hard_deny)" }),
			entry({ decisionKind: "permission", effective: "block (permission_gate)" }),
			entry({ decisionKind: "outcome", effective: "settle (finish)" }),
			entry({ decisionKind: "outcome", effective: "settle (confidence 0.33 < 0.8; settling without correction)" }),
			entry({ decisionKind: "outcome", effective: "correct (retry, correction 1/2)" }),
			entry({ decisionKind: "outcome", effective: "settle (corrections budget exhausted)" }),
			entry({ decisionKind: "outcome", effective: "settle (outcome request failed: http_500)", error: "http_500" }),
			entry({ decisionKind: "outcome", effective: "settle (invalid answers)", error: "invalid_answer" }),
			entry({
				decisionKind: "outcome",
				effective: "settle (judgment refused: decision context too large)",
				error: "context_too_large",
			}),
		]

		const stats = summarizeDecisions(entries)
		expect(stats.total).toBe(15)
		expect(stats.byKind).toEqual({ route: 4, permission: 4, outcome: 7 })
		expect(stats.route).toEqual({
			default: 1,
			readOnly: 1,
			writeOnly: 1,
			pace: { normal: 1, urgent: 1, unhurried: 1 },
			tierKept: 1,
			unavailable: 1,
		})
		expect(stats.permission).toEqual({ allow: 1, ask: 1, deny: 2 })
		expect(stats.outcome).toEqual({
			finish: 1,
			lowConfidence: 1,
			unavailable: 1,
			invalid: 1,
			contextTooLarge: 1,
			corrections: 1,
			budgetExhausted: 1,
		})
		expect(stats.jev).toEqual({ calls: 3, avgLatencyMs: 200, maxLatencyMs: 300, inputTokens: 30, outputTokens: 5 })
		expect(stats.errors).toBe(3)
	})

	it("formats a compact summary with an optional footer", () => {
		const stats = summarizeDecisions([
			entry({ decisionKind: "route", effective: "default, small, normal" }),
			entry({ decisionKind: "outcome", effective: "settle (finish)" }),
		])
		const text = formatDecisionStats(stats, "session s1 | no active task")
		expect(text).toContain("JEV stats: 2 decisions (route 1, permission 0, outcome 1)")
		expect(text).toContain("routes: default 1, read_only 0, write_only 0")
		expect(text).toContain("response pace: normal 1, urgent 0, unhurried 0")
		expect(text).toContain("outcomes: finish 1")
		expect(text).toContain("session s1 | no active task")
		expect(text).not.toContain("switches:")
		expect(text).not.toContain("by phase")
	})
})
