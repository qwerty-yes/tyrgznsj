import { describe, expect, it } from "vitest"
import {
	consumeCorrection,
	continueTaskState,
	correctionsRemaining,
	createTaskState,
	escalateTier,
	newTaskId,
	restoreState,
	toExecutingPhase,
	toPlanOnlyPhase,
	toPlanPhase,
	withEscalatedTier,
	withPlanExcerpt,
	type JevState,
} from "../src/state.ts"

function sampleState(): JevState {
	return {
		schemaVersion: 1,
		taskId: "t-1",
		originalPrompt: "fix the login bug",
		phase: "direct",
		tier: "normal",
		correctionsUsed: 0,
	}
}

describe("state machine", () => {
	it("creates unique task ids", () => {
		const ids = new Set(Array.from({ length: 100 }, () => newTaskId()))
		expect(ids.size).toBe(100)
	})

	it("createTaskState starts in direct with the given tier and optional model ref", () => {
		const state = createTaskState("do it", "strong", "anthropic:claude-opus")
		expect(state.phase).toBe("direct")
		expect(state.tier).toBe("strong")
		expect(state.correctionsUsed).toBe(0)
		expect(state.lastSetModelId).toBe("anthropic:claude-opus")
		expect(createTaskState("x", "small").lastSetModelId).toBeUndefined()
	})

	it("transitions direct → planning/plan_only", () => {
		const base = sampleState()
		expect(toPlanPhase(base, "plan_then_execute").phase).toBe("planning")
		expect(toPlanPhase(base, "plan_only").phase).toBe("plan_only")
	})

	it("transitions planning → executing and preserves task identity", () => {
		const planning = toPlanPhase(sampleState(), "plan_then_execute")
		const executing = toExecutingPhase(planning)
		expect(executing.phase).toBe("executing")
		expect(executing.taskId).toBe(planning.taskId)
	})

	it("degrades planning to plan_only", () => {
		const planning = toPlanPhase(sampleState(), "plan_then_execute")
		expect(toPlanOnlyPhase(planning).phase).toBe("plan_only")
	})

	it("consumes corrections and reports the remaining budget", () => {
		let state = sampleState()
		expect(correctionsRemaining(state, 2)).toBe(2)
		state = consumeCorrection(state)
		expect(state.correctionsUsed).toBe(1)
		expect(correctionsRemaining(state, 2)).toBe(1)
		state = consumeCorrection(state)
		expect(correctionsRemaining(state, 2)).toBe(0)
	})

	it("escalates one tier per correction and never exceeds the cap", () => {
		expect(escalateTier("small", "strong")).toBe("normal")
		expect(escalateTier("normal", "strong")).toBe("strong")
		expect(escalateTier("strong", "strong")).toBe("strong")
		expect(escalateTier("small", "normal")).toBe("normal")
		expect(escalateTier("normal", "normal")).toBe("normal")
		expect(escalateTier("strong", "normal")).toBe("strong")
		expect(escalateTier("small", "small")).toBe("small")
	})

	it("withEscalatedTier updates the tier and remembered model reference", () => {
		const next = withEscalatedTier(sampleState(), "strong", "mock:strong")
		expect(next.tier).toBe("strong")
		expect(next.lastSetModelId).toBe("mock:strong")
		expect(next.taskId).toBe("t-1")
	})

	it("continueTaskState appends a follow-up and keeps identity, phase, budget and plan", () => {
		const base: JevState = {
			...toPlanPhase({ ...sampleState(), correctionsUsed: 1 }, "plan_then_execute"),
			lastSetModelId: "mock:normal",
			planExcerpt: "Plan: 1. do it",
		}
		const continued = continueTaskState(base, "also add tests")
		expect(continued.taskId).toBe(base.taskId)
		expect(continued.phase).toBe("planning")
		expect(continued.tier).toBe(base.tier)
		expect(continued.correctionsUsed).toBe(1)
		expect(continued.lastSetModelId).toBe("mock:normal")
		expect(continued.planExcerpt).toBe("Plan: 1. do it")
		expect(continued.originalPrompt).toBe("fix the login bug\nFollow-up: also add tests")

		const long = continueTaskState(base, "y".repeat(5000))
		expect(long.originalPrompt.length).toBe(4000)
	})

	it("withPlanExcerpt trims, bounds and ignores empty plans", () => {
		const base = sampleState()
		expect(withPlanExcerpt(base, "   ")).toBe(base)
		expect(withPlanExcerpt(base, "  Plan: 1. step  ").planExcerpt).toBe("Plan: 1. step")
		const long = withPlanExcerpt(base, "p".repeat(2000))
		expect(long.planExcerpt?.length).toBe(1200)
	})

	it("restores valid persisted state", () => {
		const state = {
			...toPlanPhase({ ...sampleState(), correctionsUsed: 1 }, "plan_then_execute"),
			planExcerpt: "Plan: 1. do it",
		}
		const restored = restoreState(JSON.parse(JSON.stringify(state)))
		expect(restored).toEqual(state)
	})

	it("rejects malformed persisted state", () => {
		expect(restoreState(undefined)).toBeUndefined()
		expect(restoreState(null)).toBeUndefined()
		expect(restoreState({ taskId: "t" })).toBeUndefined()
		expect(restoreState({ ...sampleState(), phase: "vibing" })).toBeUndefined()
		expect(restoreState({ ...sampleState(), tier: "ultra" })).toBeUndefined()
		expect(restoreState({ ...sampleState(), correctionsUsed: -1 })).toBeUndefined()
		expect(restoreState({ ...sampleState(), correctionsUsed: 1.5 })).toBeUndefined()
		expect(restoreState({ ...sampleState(), lastSetModelId: 42 })).toBeUndefined()
		expect(restoreState({ ...sampleState(), planExcerpt: 42 })).toBeUndefined()
	})
})
