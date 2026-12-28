import { describe, expect, it } from "vitest"
import {
	consumeCorrection,
	correctionsRemaining,
	createTaskState,
	escalateTier,
	newTaskId,
	restoreState,
	toAwaitingPlanDecisionPhase,
	toExecutingPhase,
	toPlanOnlyPhase,
	toPlanPhase,
	withEscalatedTier,
	withPlanExcerpt,
	withoutPlanExcerpt,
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

	it("createTaskState starts in direct with the given tier and optional reasoning effort variant", () => {
		const state = createTaskState("do it", "strong", "max")
		expect(state.phase).toBe("direct")
		expect(state.tier).toBe("strong")
		expect(state.correctionsUsed).toBe(0)
		expect(state.variant).toBe("max")
		expect(createTaskState("x", "small").variant).toBeUndefined()
	})

	it("transitions direct → planning/plan_only", () => {
		const base = sampleState()
		expect(toPlanPhase(base, "plan_ask_execute").phase).toBe("planning")
		expect(toPlanPhase(base, "plan_only").phase).toBe("plan_only")
	})

	it("transitions planning → awaiting decision → executing and preserves task identity", () => {
		const planning = toPlanPhase(sampleState(), "plan_ask_execute")
		const awaiting = toAwaitingPlanDecisionPhase(planning)
		expect(awaiting.phase).toBe("awaiting_plan_decision")
		expect(awaiting.taskId).toBe(planning.taskId)
		const executing = toExecutingPhase(awaiting)
		expect(executing.phase).toBe("executing")
		expect(executing.taskId).toBe(planning.taskId)
	})

	it("withoutPlanExcerpt drops a stale plan when the user asks to replan", () => {
		const state = withPlanExcerpt(toAwaitingPlanDecisionPhase(sampleState()), "Plan: old")
		expect(withoutPlanExcerpt(state).planExcerpt).toBeUndefined()
		expect(state.planExcerpt).toBe("Plan: old")
	})

	it("degrades planning to plan_only", () => {
		const planning = toPlanPhase(sampleState(), "plan_ask_execute")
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

	it("withEscalatedTier updates the tier and reasoning effort variant", () => {
		const next = withEscalatedTier(sampleState(), "strong", "max")
		expect(next.tier).toBe("strong")
		expect(next.variant).toBe("max")
		expect(next.taskId).toBe("t-1")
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
			...toPlanPhase({ ...sampleState(), correctionsUsed: 1 }, "plan_ask_execute"),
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
		expect(restoreState({ ...sampleState(), variant: 42 })).toBeUndefined()
		expect(restoreState({ ...sampleState(), planExcerpt: 42 })).toBeUndefined()
	})
})
