import { describe, expect, it } from "vitest"
import {
	consumeCorrection,
	correctionsRemaining,
	createTaskState,
	escalateTier,
	newTaskId,
	restoreState,
	withEscalatedTier,
	type JevState,
} from "../src/state.ts"

function sampleState(): JevState {
	return {
		schemaVersion: 1,
		taskId: "t-1",
		originalPrompt: "fix the login bug",
		accessMode: "default",
		responsePace: "normal",
		tier: "normal",
		correctionsUsed: 0,
	}
}

describe("state machine", () => {
	it("creates unique task ids", () => {
		const ids = new Set(Array.from({ length: 100 }, () => newTaskId()))
		expect(ids.size).toBe(100)
	})

	it("createTaskState stores the access mode, response pace, tier and optional reasoning effort variant", () => {
		const state = createTaskState("do it", "read_only", "strong", "max", "unhurried")
		expect(state.accessMode).toBe("read_only")
		expect(state.responsePace).toBe("unhurried")
		expect(state.tier).toBe("strong")
		expect(state.correctionsUsed).toBe(0)
		expect(state.variant).toBe("max")
		expect(createTaskState("x", "default", "small").variant).toBeUndefined()
		expect(createTaskState("x", "default", "small").responsePace).toBe("normal")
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

	it("restores valid persisted state", () => {
		const state = { ...sampleState(), accessMode: "read_only" as const, correctionsUsed: 1 }
		const restored = restoreState(JSON.parse(JSON.stringify(state)))
		expect(restored).toEqual(state)
	})

	it("rejects malformed persisted state", () => {
		expect(restoreState(undefined)).toBeUndefined()
		expect(restoreState(null)).toBeUndefined()
		expect(restoreState({ taskId: "t" })).toBeUndefined()
		expect(restoreState({ ...sampleState(), accessMode: "vibing" })).toBeUndefined()
		expect(restoreState({ ...sampleState(), responsePace: "rushed" })).toBeUndefined()
		expect(restoreState({ ...sampleState(), responsePace: 1 })).toBeUndefined()
		expect(restoreState({ ...sampleState(), responsePace: undefined })?.responsePace).toBe("normal")
		expect(restoreState({ ...sampleState(), tier: "ultra" })).toBeUndefined()
		expect(restoreState({ ...sampleState(), correctionsUsed: -1 })).toBeUndefined()
		expect(restoreState({ ...sampleState(), correctionsUsed: 1.5 })).toBeUndefined()
		expect(restoreState({ ...sampleState(), variant: 42 })).toBeUndefined()
	})
})
