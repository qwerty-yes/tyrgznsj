import { describe, expect, it } from "vitest"
import { buildCompactionCheckpoint } from "../src/compaction.ts"
import type { JevState } from "../src/state.ts"

function sampleState(overrides: Partial<JevState> = {}): JevState {
	return {
		schemaVersion: 1,
		taskId: "t-1",
		originalPrompt: "fix the login bug",
		phase: "executing",
		tier: "normal",
		correctionsUsed: 1,
		...overrides,
	}
}

describe("buildCompactionCheckpoint", () => {
	it("includes task facts, the original request and active-task constraints", () => {
		const checkpoint = buildCompactionCheckpoint({
			state: sampleState(),
			approvedActions: [],
			maxCorrections: 2,
		})
		expect(checkpoint).toContain("[JEV CHECKPOINT - preserve across compaction]")
		expect(checkpoint).toContain("task: t-1 | phase: executing | tier: normal | corrections: 1/2")
		expect(checkpoint).toContain("original_request: fix the login bug")
		expect(checkpoint).toContain("constraints: task is still active")
		expect(checkpoint).toContain("survive compaction")
		expect(checkpoint).not.toContain("plan_to_preserve")
		expect(checkpoint).not.toContain("approved_actions")
	})

	it("includes the plan excerpt and recent approved actions", () => {
		const checkpoint = buildCompactionCheckpoint({
			state: sampleState({ phase: "planning", planExcerpt: "Plan:\n1. touch a.ts\n2. run tests" }),
			approvedActions: ["read {}", "bash {\"command\":\"git status\"}"],
			maxCorrections: 2,
		})
		expect(checkpoint).toContain("phase: planning")
		expect(checkpoint).toContain("plan_to_preserve: Plan:\n1. touch a.ts\n2. run tests")
		expect(checkpoint).toContain("approved_actions: read {}; bash {\"command\":\"git status\"}")
		expect(checkpoint).toContain("read-only planning phase is still active")
	})

	it("keeps only the latest 8 approved actions and bounds each field", () => {
		const actions = Array.from({ length: 12 }, (_, index) => `action-${index} ${"x".repeat(200)}`)
		const checkpoint = buildCompactionCheckpoint({
			state: sampleState({
				phase: "plan_only",
				originalPrompt: `secret sk-secret-0123456789 ${"p".repeat(1500)}`,
				planExcerpt: `plan sk-secret-0123456789 ${"q".repeat(3000)}`,
			}),
			approvedActions: actions,
			maxCorrections: 2,
			secretLiterals: ["sk-secret-0123456789"],
		})
		expect(checkpoint).not.toContain("sk-secret-0123456789")
		expect(checkpoint).not.toContain("action-3 ")
		expect(checkpoint).toContain("action-4 ")
		expect(checkpoint).toContain("action-11 ")
		expect(checkpoint).toContain("read-only planning phase is still active")
		expect(checkpoint).toContain("…[truncated]")
	})
})
