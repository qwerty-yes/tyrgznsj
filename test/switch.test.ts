import { describe, expect, it, vi } from "vitest"
import type { JevConfig } from "../src/config.ts"
import { JevError, type JevDecideRequest, type JevResponse } from "../src/client.ts"
import { taskRelationQuestion } from "../src/questions.ts"
import { decideTaskSwitch, type ActiveTaskSummary } from "../src/switch.ts"

const CONFIG: JevConfig = {
	url: "https://decisions.example.com",
	apiKey: "sk-secret-0123456789",
	model: "typesafe/jev-1.13",
	timeoutMs: 3000,
	models: { small: "acme:small-model", normal: "acme:normal-model", strong: "acme:strong-model" },
	routeConfidence: 0.8,
	permissionConfidence: 0.9,
	outcomeConfidence: 0.8,
	maxCorrections: 2,
	outcomeGitDiff: false,
	planAutoExecute: true,
	correctionEscalation: true,
	correctionMaxTier: "strong",
	logDir: "/tmp/.opencode-jev",
}

const ACTIVE: ActiveTaskSummary = {
	taskId: "t-1",
	phase: "planning",
	originalPrompt: "refactor the auth module",
	correctionsUsed: 1,
}

function relationResponse(choice: string, confidence: number): JevResponse {
	return {
		answers: {
			task_relation: {
				type: "choice",
				choice,
				confidence,
				probabilities: { continue_task: 0, new_task: 0, cancel_task: 0, [choice]: 1 },
			},
		},
		model: "typesafe/jev-1.13",
		usage: { cost: 0.00001, input_tokens: 100, output_tokens: 20 },
		latencyMs: 12,
	}
}

describe("decideTaskSwitch", () => {
	it("asks task_relation with the active task summary and the new message", async () => {
		const decide = vi.fn(async (request: JevDecideRequest) => {
			expect(Object.keys(request.questions)).toEqual(["task_relation"])
			expect(request.questions["task_relation"]).toBe(taskRelationQuestion)
			expect(request.state).toEqual({
				active_task: {
					task_id: "t-1",
					phase: "planning",
					corrections_used: 1,
					original_prompt: "refactor the auth module",
				},
				new_message: "also handle refresh tokens",
			})
			return relationResponse("continue_task", 0.94)
		})
		const decision = await decideTaskSwitch(decide, CONFIG, ACTIVE, "also handle refresh tokens")
		expect(decision).toMatchObject({
			relation: "continue_task",
			confidence: 0.94,
			degradedReason: undefined,
			errorReason: undefined,
			latencyMs: 12,
		})
		expect(decision.usage).toEqual({ cost: 0.00001, input_tokens: 100, output_tokens: 20 })
	})

	it("accepts confident new_task and cancel_task answers", async () => {
		const newTask = await decideTaskSwitch(
			vi.fn(async () => relationResponse("new_task", 0.9)),
			CONFIG,
			ACTIVE,
			"write a haiku",
		)
		expect(newTask.relation).toBe("new_task")
		expect(newTask.degradedReason).toBeUndefined()

		const cancel = await decideTaskSwitch(
			vi.fn(async () => relationResponse("cancel_task", 0.99)),
			CONFIG,
			ACTIVE,
			"stop, cancel this",
		)
		expect(cancel.relation).toBe("cancel_task")
		expect(cancel.degradedReason).toBeUndefined()
	})

	it("degrades to new_task when confidence is below the route threshold", async () => {
		const decision = await decideTaskSwitch(
			vi.fn(async () => relationResponse("continue_task", 0.5)),
			CONFIG,
			ACTIVE,
			"maybe continue",
		)
		expect(decision.relation).toBe("new_task")
		expect(decision.confidence).toBe(0.5)
		expect(decision.degradedReason).toBe("low confidence 0.50 < 0.8")
		expect(decision.latencyMs).toBe(12)
	})

	it("degrades to new_task when the request fails", async () => {
		const decision = await decideTaskSwitch(
			vi.fn(async () => {
				throw new JevError("http_500")
			}),
			CONFIG,
			ACTIVE,
			"follow up",
		)
		expect(decision.relation).toBe("new_task")
		expect(decision.degradedReason).toBe("unavailable (http_500)")
		expect(decision.errorReason).toBe("http_500")
	})

	it("degrades to new_task when the answer is missing", async () => {
		const decision = await decideTaskSwitch(
			vi.fn(async () => ({ answers: {}, model: "m", usage: undefined, latencyMs: 5 }) as JevResponse),
			CONFIG,
			ACTIVE,
			"follow up",
		)
		expect(decision.relation).toBe("new_task")
		expect(decision.degradedReason).toBe("answer missing")
		expect(decision.latencyMs).toBe(5)
	})

	it("scrubs the configured API key and truncates oversized text", async () => {
		const decide = vi.fn(async (request: JevDecideRequest) => {
			const state = request.state as { active_task: { original_prompt: string }; new_message: string }
			expect(state.active_task.original_prompt).not.toContain("sk-secret-0123456789")
			expect(state.active_task.original_prompt).toContain("[redacted]")
			expect(state.active_task.original_prompt.length).toBeLessThanOrEqual(1200 + "…[truncated]".length)
			expect(state.new_message).not.toContain("sk-secret-0123456789")
			expect(state.new_message.length).toBeLessThanOrEqual(1200 + "…[truncated]".length)
			return relationResponse("new_task", 0.9)
		})
		await decideTaskSwitch(
			decide,
			CONFIG,
			{ ...ACTIVE, originalPrompt: `use sk-secret-0123456789 ${"x".repeat(3000)}` },
			`also sk-secret-0123456789 ${"y".repeat(3000)}`,
		)
	})
})
