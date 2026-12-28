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
			entry({ decisionKind: "route", effective: "direct, small", latencyMs: 100, usage: { input_tokens: 10, output_tokens: 5 } }),
			entry({ decisionKind: "route", effective: "plan_only, normal (kept current model)", latencyMs: 200 }),
			entry({ decisionKind: "route", effective: "plan_then_execute, strong", latencyMs: 300, usage: { input_tokens: 20 } }),
			entry({ decisionKind: "route", effective: "direct, keep current model (remote decisions unavailable)" }),
			entry({ decisionKind: "permission", effective: "allow (jev)" }),
			entry({ decisionKind: "permission", effective: "ask (human)" }),
			entry({ decisionKind: "permission", effective: "block (hard_deny)" }),
			entry({ decisionKind: "permission", effective: "block (phase_gate)" }),
			entry({ decisionKind: "outcome", correctionPhase: "executing", effective: "settle (finish)" }),
			entry({
				decisionKind: "outcome",
				correctionPhase: "planning",
				effective: "settle (confidence 0.33 < 0.8; rejecting plan transition)",
			}),
			entry({ decisionKind: "outcome", correctionPhase: "planning", effective: "correct (retry, correction 1/2)" }),
			entry({ decisionKind: "outcome", correctionPhase: "executing", effective: "settle (corrections budget exhausted)" }),
			entry({
				decisionKind: "outcome",
				correctionPhase: "executing",
				effective: "settle (outcome request failed: http_500)",
				error: "http_500",
			}),
			entry({ decisionKind: "outcome", correctionPhase: "executing", effective: "settle (invalid answers)", error: "invalid_answer" }),
			entry({
				decisionKind: "outcome",
				correctionPhase: "executing",
				effective: "settle (judgment refused: decision context too large)",
				error: "context_too_large",
			}),
		]

		const stats = summarizeDecisions(entries)
		expect(stats.total).toBe(15)
		expect(stats.byKind).toEqual({ route: 4, permission: 4, outcome: 7, switch: 0, tool_review: 0, compaction: 0 })
		expect(stats.switch).toEqual({ continueTask: 0, newTask: 0, cancelTask: 0, degraded: 0 })
		expect(stats.toolReview).toEqual({ continue: 0, retryTool: 0, changeApproach: 0, stop: 0, degraded: 0 })
		expect(stats.compaction).toEqual({ preserved: 0 })
		expect(stats.route).toEqual({ direct: 1, planOnly: 1, planThenExecute: 1, tierKept: 1, unavailable: 1 })
		expect(stats.permission).toEqual({ allow: 1, ask: 1, deny: 2 })
		expect(stats.outcome).toEqual({
			finish: 1,
			lowConfidence: 1,
			unavailable: 1,
			invalid: 1,
			contextTooLarge: 1,
			corrections: 1,
			budgetExhausted: 1,
			planning: 2,
			executing: 5,
		})
		expect(stats.jev).toEqual({ calls: 3, avgLatencyMs: 200, maxLatencyMs: 300, inputTokens: 30, outputTokens: 5 })
		expect(stats.errors).toBe(3)
	})

	it("formats a compact summary with an optional footer", () => {
		const stats = summarizeDecisions([
			entry({ decisionKind: "route", effective: "direct, small" }),
			entry({ decisionKind: "outcome", correctionPhase: "executing", effective: "settle (finish)" }),
		])
		const text = formatDecisionStats(stats, "session s1 | no active task")
		expect(text).toContain("JEV stats: 2 decisions (route 1, permission 0, outcome 1)")
		expect(text).toContain("routes: direct 1, plan_only 0, plan_then_execute 0")
		expect(text).toContain("outcomes: finish 1")
		expect(text).toContain("session s1 | no active task")
		expect(text).not.toContain("switches:")
	})

	it("classifies switch, tool-review and compaction decisions", () => {
		const entries: DecisionLogEntry[] = [
			entry({ decisionKind: "switch", effective: "continue_task" }),
			entry({ decisionKind: "switch", effective: "new_task (degraded: low confidence 0.40 < 0.8)" }),
			entry({ decisionKind: "switch", effective: "cancel_task" }),
			entry({ decisionKind: "tool_review", effective: "retry_tool", latencyMs: 10 }),
			entry({ decisionKind: "tool_review", effective: "change_approach", latencyMs: 11 }),
			entry({ decisionKind: "tool_review", effective: "stop", latencyMs: 12 }),
			entry({ decisionKind: "tool_review", effective: "continue (degraded: unavailable (http_500))", error: "http_500" }),
			entry({ decisionKind: "compaction", effective: "preserved" }),
		]

		const stats = summarizeDecisions(entries)
		expect(stats.total).toBe(8)
		expect(stats.byKind).toEqual({ route: 0, permission: 0, outcome: 0, switch: 3, tool_review: 4, compaction: 1 })
		expect(stats.switch).toEqual({ continueTask: 1, newTask: 1, cancelTask: 1, degraded: 1 })
		expect(stats.toolReview).toEqual({
			continue: 1,
			retryTool: 1,
			changeApproach: 1,
			stop: 1,
			degraded: 1,
		})
		expect(stats.compaction).toEqual({ preserved: 1 })
		expect(stats.errors).toBe(1)
		expect(stats.jev.calls).toBe(3)

		const text = formatDecisionStats(stats)
		expect(text).toContain(
			"JEV stats: 8 decisions (route 0, permission 0, outcome 0, switch 3, tool-review 4, compaction 1)",
		)
		expect(text).toContain("switches: continue 1, new 1, cancel 1, degraded 1")
		expect(text).toContain("tool reviews: continue 1, retry 1, change-approach 1, stop 1, degraded 1")
		expect(text).toContain("compaction: preserved 1")
	})
})
