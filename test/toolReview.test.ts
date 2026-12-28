import { describe, expect, it, vi } from "vitest"
import type { JevConfig } from "../src/config.ts"
import { JevError, type JevDecideRequest, type JevResponse } from "../src/client.ts"
import { toolReviewQuestion } from "../src/questions.ts"
import {
	decideToolReview,
	MAX_TOOL_REVIEWS_PER_RUN,
	sanitizeToolOutput,
	toolExitCode,
	toolResultNeedsReview,
	toolReviewGuidance,
	type ToolReviewInput,
} from "../src/toolReview.ts"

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

function reviewResponse(choice: string, confidence: number): JevResponse {
	return {
		answers: {
			tool_review: {
				type: "choice",
				choice,
				confidence,
				probabilities: { continue: 0, retry_tool: 0, change_approach: 0, stop: 0, [choice]: 1 },
			},
		},
		model: "typesafe/jev-1.13",
		usage: { input_tokens: 50, output_tokens: 10 },
		latencyMs: 15,
	}
}

function reviewInput(overrides: Partial<ToolReviewInput> = {}): ToolReviewInput {
	return {
		taskId: "t-1",
		phase: "executing",
		originalPrompt: "fix the failing tests",
		tool: "bash",
		args: { command: "npm test" },
		title: "Run tests",
		output: "Tests failed: 3 failed",
		exitCode: 1,
		priorReviews: [],
		...overrides,
	}
}

describe("toolExitCode", () => {
	it("reads exit codes from metadata under common keys", () => {
		expect(toolExitCode({ exitCode: 1 })).toBe(1)
		expect(toolExitCode({ exit_code: 0 })).toBe(0)
		expect(toolExitCode({ exit: 2 })).toBe(2)
	})

	it("returns undefined for missing or non-numeric metadata", () => {
		expect(toolExitCode(undefined)).toBeUndefined()
		expect(toolExitCode(null)).toBeUndefined()
		expect(toolExitCode("x")).toBeUndefined()
		expect(toolExitCode({ exitCode: "1" })).toBeUndefined()
		expect(toolExitCode({ exitCode: Number.NaN })).toBeUndefined()
	})
})

describe("toolResultNeedsReview", () => {
	it("skips read-only and UI tools even when their output looks like an error", () => {
		expect(toolResultNeedsReview("read", { output: "Error: ENOENT no such file" })).toBe(false)
		expect(toolResultNeedsReview("grep", { output: "exit code 2" })).toBe(false)
		expect(toolResultNeedsReview("todowrite", { output: "Error" })).toBe(false)
	})

	it("flags non-zero exit codes", () => {
		expect(toolResultNeedsReview("bash", { output: "all good", metadata: { exitCode: 1 } })).toBe(true)
		expect(toolResultNeedsReview("bash", { output: "all good", metadata: { exitCode: 0 } })).toBe(false)
	})

	it("flags failure patterns in the output or title", () => {
		expect(toolResultNeedsReview("bash", { output: "Command failed: tsc" })).toBe(true)
		expect(toolResultNeedsReview("bash", { output: "line 1\nError: cannot resolve module" })).toBe(true)
		expect(toolResultNeedsReview("bash", { output: "TypeError: x is not a function" })).toBe(true)
		expect(toolResultNeedsReview("bash", { output: "sh: foo: command not found" })).toBe(true)
		expect(toolResultNeedsReview("bash", { output: "3 failed" })).toBe(true)
		expect(toolResultNeedsReview("bash", { title: "Error running build", output: "details" })).toBe(true)
	})

	it("does not flag clean output", () => {
		expect(toolResultNeedsReview("bash", { output: "Build succeeded in 2s", metadata: { exitCode: 0 } })).toBe(
			false,
		)
		expect(toolResultNeedsReview("edit", { output: "Edit applied successfully" })).toBe(false)
	})
})

describe("sanitizeToolOutput", () => {
	it("drops output that contains credential material", () => {
		expect(sanitizeToolOutput("-----BEGIN RSA PRIVATE KEY-----\nabc", [])).toBeUndefined()
		expect(sanitizeToolOutput("Authorization: Bearer abcdefgh12345678", [])).toBeUndefined()
	})

	it("scrubs configured secret literals and truncates long output", () => {
		const scrubbed = sanitizeToolOutput("failed with sk-secret-0123456789", ["sk-secret-0123456789"])
		expect(scrubbed).toBe("failed with [redacted]")
		const long = sanitizeToolOutput("e".repeat(2000), [])
		expect(long?.length).toBe(1200 + "…[truncated]".length)
		expect(long?.endsWith("…[truncated]")).toBe(true)
	})
})

describe("decideToolReview", () => {
	it("asks tool_review with redacted arguments and the sanitized result", async () => {
		const decide = vi.fn(async (request: JevDecideRequest) => {
			expect(Object.keys(request.questions)).toEqual(["tool_review"])
			expect(request.questions["tool_review"]).toBe(toolReviewQuestion)
			expect(request.state).toEqual({
				active_task: {
					task_id: "t-1",
					phase: "executing",
					original_prompt: "fix the failing tests",
				},
				tool_result: {
					tool: "bash",
					arguments: '{"apiKey":"[redacted]","command":"npm test"}',
					title: "Run tests",
					output: "Tests failed: 3 failed",
					exit_code: 1,
					prior_reviews: [],
				},
			})
			return reviewResponse("retry_tool", 0.91)
		})
		const decision = await decideToolReview(
			decide,
			CONFIG,
			reviewInput({ args: { command: "npm test", apiKey: "sk-secret-0123456789" } }),
		)
		expect(decision).toMatchObject({
			choice: "retry_tool",
			confidence: 0.91,
			degradedReason: undefined,
			latencyMs: 15,
		})
		expect(decision.usage).toEqual({ input_tokens: 50, output_tokens: 10 })
	})

	it("omits exit_code when unknown and forwards prior reviews", async () => {
		const decide = vi.fn(async (request: JevDecideRequest) => {
			const state = request.state as { tool_result: Record<string, unknown> }
			expect(state.tool_result["exit_code"]).toBeUndefined()
			expect(state.tool_result["prior_reviews"]).toEqual(["bash:retry_tool"])
			return reviewResponse("change_approach", 0.9)
		})
		const decision = await decideToolReview(
			decide,
			CONFIG,
			reviewInput({ exitCode: undefined, priorReviews: ["bash:retry_tool"] }),
		)
		expect(decision.choice).toBe("change_approach")
	})

	it("degrades to continue when confidence is low, the request fails or the answer is missing", async () => {
		const low = await decideToolReview(
			vi.fn(async () => reviewResponse("stop", 0.4)),
			CONFIG,
			reviewInput(),
		)
		expect(low.choice).toBe("continue")
		expect(low.degradedReason).toBe("low confidence 0.40 < 0.8")
		expect(low.confidence).toBe(0.4)

		const failed = await decideToolReview(
			vi.fn(async () => {
				throw new JevError("http_503")
			}),
			CONFIG,
			reviewInput(),
		)
		expect(failed.choice).toBe("continue")
		expect(failed.degradedReason).toBe("unavailable (http_503)")
		expect(failed.errorReason).toBe("http_503")

		const missing = await decideToolReview(
			vi.fn(async () => ({ answers: {}, model: "m", usage: undefined, latencyMs: 4 }) as JevResponse),
			CONFIG,
			reviewInput(),
		)
		expect(missing.choice).toBe("continue")
		expect(missing.degradedReason).toBe("answer missing")
	})
})

describe("toolReviewGuidance", () => {
	it("returns undefined for continue", () => {
		expect(toolReviewGuidance("continue", 0.9)).toBeUndefined()
		expect(toolReviewGuidance("continue", undefined)).toBeUndefined()
	})

	it("describes retry, change-approach and stop guidance with confidence", () => {
		const retry = toolReviewGuidance("retry_tool", 0.91)
		expect(retry).toContain("[jev tool review: retry_tool (confidence 0.91)]")
		expect(retry).toContain("retry this tool once")

		const change = toolReviewGuidance("change_approach", 0.85)
		expect(change).toContain("[jev tool review: change_approach (confidence 0.85)]")
		expect(change).toContain("revise the approach")

		const stop = toolReviewGuidance("stop", undefined)
		expect(stop).toContain("[jev tool review: stop]")
		expect(stop).toContain("report the blocker")
	})

	it("exposes the per-run review budget", () => {
		expect(MAX_TOOL_REVIEWS_PER_RUN).toBe(4)
	})
})
