import { describe, expect, it, vi } from "vitest"
import type { JevDecideRequest, JevResponse } from "../src/client.ts"
import { JevError } from "../src/client.ts"
import type { JevConfig } from "../src/config.ts"
import { accessModeInstruction, applyTierVariant, decideRoute, responsePaceInstruction } from "../src/route.ts"
import { accessModeQuestion, responsePaceQuestion, tierQuestion } from "../src/questions.ts"

const CONFIG: JevConfig = {
	url: "https://decisions.example.com",
	apiKey: "sk-secret-0123456789",
	model: "typesafe/jev-1.13",
	timeoutMs: 3000,
	variants: { small: "low", normal: "high", strong: "max" },
	routeConfidence: 0.8,
	paceConfidence: 0.8,
	permissionConfidence: 0.9,
	outcomeConfidence: 0.8,
	maxCorrections: 2,
	outcomeGitDiff: true,
	correctionEscalation: true,
	correctionMaxTier: "strong",
	logDir: "/tmp/.opencode-jev",
}

function routeResponse(
	access: string,
	accessConf: number,
	tier: string,
	tierConf: number,
	pace: string = "normal",
	paceConf: number = 0.95,
): JevResponse {
	return {
		answers: {
			access_mode: {
				type: "choice",
				choice: access,
				confidence: accessConf,
				probabilities: { default: 0, read_only: 0, write_only: 1 },
			},
			response_pace: {
				type: "choice",
				choice: pace,
				confidence: paceConf,
				probabilities: { normal: 0, urgent: 0, unhurried: 1 },
			},
			tier: { type: "choice", choice: tier, confidence: tierConf, probabilities: { small: 0, normal: 0, strong: 1 } },
		},
		model: "typesafe/jev-1.13",
		usage: { cost: 0.00001, input_tokens: 100, output_tokens: 20 },
		latencyMs: 12,
	}
}

describe("decideRoute", () => {
	it("asks all three questions in one request", async () => {
		const decide = vi.fn(async (request: JevDecideRequest) => {
			expect(Object.keys(request.questions)).toEqual(["access_mode", "response_pace", "tier"])
			expect(request.questions["access_mode"]).toBe(accessModeQuestion)
			expect(request.questions["response_pace"]).toBe(responsePaceQuestion)
			expect(request.questions["tier"]).toBe(tierQuestion)
			return routeResponse("read_only", 0.95, "strong", 0.9, "urgent", 0.92)
		})
		const decision = await decideRoute(decide, CONFIG, "review the auth module", "normal")
		expect(decision).toMatchObject({ accessMode: "read_only", responsePace: "urgent", tier: "strong", switchTier: true })
		expect(decision.accessConfidence).toBe(0.95)
		expect(decision.paceConfidence).toBe(0.92)
		expect(decision.degradations).toEqual([])
		expect(decision.latencyMs).toBe(12)
		expect(decision.usage).toEqual({ cost: 0.00001, input_tokens: 100, output_tokens: 20 })
	})

	it("degrades to default when access_mode confidence is below the threshold", async () => {
		const decision = await decideRoute(
			vi.fn(async () => routeResponse("write_only", 0.6, "strong", 0.9)),
			CONFIG,
			"task",
			"normal",
		)
		expect(decision.accessMode).toBe("default")
		expect(decision.degradations.join(" ")).toContain("access_mode confidence")
	})

	it("defaults to default access when the access_mode answer is missing", async () => {
		const response = routeResponse("read_only", 0.95, "normal", 0.95)
		delete response.answers["access_mode"]
		const decision = await decideRoute(vi.fn(async () => response), CONFIG, "task", "normal")
		expect(decision.accessMode).toBe("default")
		expect(decision.degradations.join(" ")).toContain("access_mode answer missing")
	})

	it("degrades response pace to normal when its confidence is below the threshold", async () => {
		const decision = await decideRoute(
			vi.fn(async () => routeResponse("default", 0.95, "normal", 0.95, "unhurried", 0.6)),
			CONFIG,
			"task",
			"normal",
		)
		expect(decision.responsePace).toBe("normal")
		expect(decision.paceConfidence).toBe(0.6)
		expect(decision.degradations.join(" ")).toContain("response_pace confidence")
	})

	it("defaults response pace to normal when the answer is missing", async () => {
		const response = routeResponse("default", 0.95, "normal", 0.95, "urgent")
		delete response.answers["response_pace"]
		const decision = await decideRoute(vi.fn(async () => response), CONFIG, "task", "normal")
		expect(decision.responsePace).toBe("normal")
		expect(decision.degradations.join(" ")).toContain("response_pace answer missing")
	})

	it("keeps the current model when tier confidence is below the threshold", async () => {
		const decision = await decideRoute(
			vi.fn(async () => routeResponse("default", 0.95, "strong", 0.5)),
			CONFIG,
			"task",
			"small",
		)
		expect(decision.switchTier).toBe(false)
		expect(decision.tier).toBe("small")
	})

	it("degrades fully (default, keep model) when the request throws", async () => {
		const decision = await decideRoute(
			vi.fn(async () => {
				throw new JevError("http_500")
			}),
			CONFIG,
			"task",
			"normal",
		)
		expect(decision.accessMode).toBe("default")
		expect(decision.responsePace).toBe("normal")
		expect(decision.switchTier).toBe(false)
		expect(decision.errorReason).toBe("http_500")
		expect(decision.latencyMs).toBeUndefined()
		expect(decision.usage).toBeUndefined()
	})
})

type TierVariantArgs = Parameters<typeof applyTierVariant>[0]

function tierVariantInput(overrides: Partial<TierVariantArgs> = {}): TierVariantArgs & { setVariant: ReturnType<typeof vi.fn> } {
	const setVariant = vi.fn((_variant: string) => {})
	return {
		variant: "max",
		model: { providerID: "acme", id: "chat-model", variants: { low: {}, high: {}, max: {} } },
		setVariant,
		warn: vi.fn(),
		...overrides,
	} as TierVariantArgs & { setVariant: ReturnType<typeof vi.fn> }
}

describe("applyTierVariant", () => {
	it("applies the configured reasoning effort to the current model", () => {
		const input = tierVariantInput()
		const result = applyTierVariant(input)
		expect(result).toEqual({ applied: true, variant: "max", skippedReason: undefined })
		expect(input.setVariant).toHaveBeenCalledWith("max")
		expect(input.warn).not.toHaveBeenCalled()
	})

	it("applies the variant when the catalogue does not describe model variants", () => {
		const input = tierVariantInput({ model: { providerID: "acme", id: "chat-model" } })
		expect(applyTierVariant(input).applied).toBe(true)
		expect(input.setVariant).toHaveBeenCalledWith("max")
	})

	it("skips with one warning when the current model does not support the variant", () => {
		const input = tierVariantInput({
			model: { providerID: "acme", id: "chat-model", variants: { low: {}, high: {} } },
		})
		const result = applyTierVariant(input)
		expect(result.applied).toBe(false)
		expect(result.skippedReason).toBe("variant_not_supported")
		expect(input.setVariant).not.toHaveBeenCalled()
		expect(input.warn).toHaveBeenCalledTimes(1)
	})

	it("rejects empty or whitespace variants", () => {
		expect(applyTierVariant(tierVariantInput({ variant: "  " })).skippedReason).toBe("invalid_variant")
		expect(applyTierVariant(tierVariantInput({ variant: "lo w" })).skippedReason).toBe("invalid_variant")
	})
})

describe("accessModeInstruction", () => {
	it("adds no instruction for the default access mode", () => {
		expect(accessModeInstruction("default")).toBeUndefined()
	})

	it("states read-only restrictions for read_only", () => {
		const instruction = accessModeInstruction("read_only")
		expect(instruction).toContain("[JEV ACCESS MODE - READ-ONLY]")
		expect(instruction).toContain("write-related tools are disabled")
		expect(instruction).toContain("read-only shell commands")
		expect(instruction).toContain("as text only")
	})

	it("states write-only restrictions for write_only", () => {
		const instruction = accessModeInstruction("write_only")
		expect(instruction).toContain("[JEV ACCESS MODE - WRITE-ONLY]")
		expect(instruction).toContain("read-related tools are disabled")
		expect(instruction).toContain("write commands")
		expect(instruction).toContain("do not read existing files")
	})
})

describe("responsePaceInstruction", () => {
	it("adds no instruction for normal pace", () => {
		expect(responsePaceInstruction("normal")).toBeUndefined()
	})

	it("asks for a concise, fastest useful answer when urgent without weakening safeguards", () => {
		const instruction = responsePaceInstruction("urgent")
		expect(instruction).toContain("[JEV RESPONSE PACE - URGENT]")
		expect(instruction).toContain("concise")
		expect(instruction).toContain("fastest useful")
		expect(instruction).toContain("safety and verification")
		expect(instruction).toContain("explicit format instructions")
	})

	it("asks for a thorough, careful answer when unhurried", () => {
		const instruction = responsePaceInstruction("unhurried")
		expect(instruction).toContain("[JEV RESPONSE PACE - UNHURRIED]")
		expect(instruction).toContain("thorough")
		expect(instruction).toContain("explicit format instructions")
	})
})
