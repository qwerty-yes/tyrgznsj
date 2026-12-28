import { describe, expect, it, vi } from "vitest"
import type { JevDecideRequest, JevResponse } from "../src/client.ts"
import { JevError } from "../src/client.ts"
import type { JevConfig } from "../src/config.ts"
import {
	applyTierVariant,
	decideRoute,
	executionInstruction,
	hasPlanEvidence,
	planInstruction,
	planNudgeMessage,
	planPhaseTools,
} from "../src/route.ts"
import { planStrategyQuestion, tierQuestion } from "../src/questions.ts"

const CONFIG: JevConfig = {
	url: "https://decisions.example.com",
	apiKey: "sk-secret-0123456789",
	model: "typesafe/jev-1.13",
	timeoutMs: 3000,
	variants: { small: "low", normal: "high", strong: "max" },
	routeConfidence: 0.8,
	permissionConfidence: 0.9,
	outcomeConfidence: 0.8,
	maxCorrections: 2,
	outcomeGitDiff: true,
	correctionEscalation: true,
	correctionMaxTier: "strong",
	logDir: "/tmp/.opencode-jev",
}

function routeResponse(plan: string, planConf: number, tier: string, tierConf: number): JevResponse {
	return {
		answers: {
			plan_strategy: {
				type: "choice",
				choice: plan,
				confidence: planConf,
				probabilities: { direct: 0, plan_only: 0, plan_then_execute: 1 },
			},
			tier: { type: "choice", choice: tier, confidence: tierConf, probabilities: { small: 0, normal: 0, strong: 1 } },
		},
		model: "typesafe/jev-1.13",
		usage: { cost: 0.00001, input_tokens: 100, output_tokens: 20 },
		latencyMs: 12,
	}
}

describe("decideRoute", () => {
	it("asks both questions in one request", async () => {
		const decide = vi.fn(async (request: JevDecideRequest) => {
			expect(Object.keys(request.questions)).toEqual(["plan_strategy", "tier"])
			expect(request.questions["plan_strategy"]).toBe(planStrategyQuestion)
			expect(request.questions["tier"]).toBe(tierQuestion)
			return routeResponse("plan_then_execute", 0.95, "strong", 0.9)
		})
		const decision = await decideRoute(decide, CONFIG, "refactor the auth module", "normal")
		expect(decision).toMatchObject({ planStrategy: "plan_then_execute", tier: "strong", switchTier: true })
		expect(decision.degradations).toEqual([])
		expect(decision.latencyMs).toBe(12)
		expect(decision.usage).toEqual({ cost: 0.00001, input_tokens: 100, output_tokens: 20 })
	})

	it("degrades to direct when plan confidence is below the threshold", async () => {
		const decision = await decideRoute(
			vi.fn(async () => routeResponse("plan_then_execute", 0.6, "strong", 0.9)),
			CONFIG,
			"task",
			"normal",
		)
		expect(decision.planStrategy).toBe("direct")
		expect(decision.degradations.join(" ")).toContain("confidence")
	})

	it("keeps the current model when tier confidence is below the threshold", async () => {
		const decision = await decideRoute(
			vi.fn(async () => routeResponse("direct", 0.95, "strong", 0.5)),
			CONFIG,
			"task",
			"small",
		)
		expect(decision.switchTier).toBe(false)
		expect(decision.tier).toBe("small")
	})

	it("degrades fully (direct, keep model) when the request throws", async () => {
		const decision = await decideRoute(
			vi.fn(async () => {
				throw new JevError("http_500")
			}),
			CONFIG,
			"task",
			"normal",
		)
		expect(decision.planStrategy).toBe("direct")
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

describe("plan phase tools and instructions", () => {
	it("keeps read-only builtins (incl. shell), drops edit/write and custom tools", () => {
		expect(
			planPhaseTools(["read", "edit", "write", "shell", "grep", "glob", "ls", "mcp_server_tool", "custom-thing"]),
		).toEqual(["read", "shell", "grep", "glob", "ls"])
	})

	it("plan instructions state the read-only restrictions and automatic execution after plan acceptance", () => {
		expect(planInstruction("plan_only")).toContain("Do NOT implement")
		const plan = planInstruction("plan_then_execute")
		expect(plan).toContain("numbered implementation plan")
		expect(plan).toContain("execution continues automatically from the plan")
		expect(plan).not.toContain("user will be asked")
		expect(executionInstruction()).toContain("plan has been accepted")
		expect(executionInstruction()).toContain("full tool set is restored")
	})
})

describe("planning self-healing helpers", () => {
	it("recognises a delivered plan by its header", () => {
		expect(hasPlanEvidence('Plan:\n1. read the file')).toBe(true)
		expect(hasPlanEvidence("Here is the plan: do X")).toBe(true)
		expect(hasPlanEvidence("## 实施计划\n1. 修改 a.ts")).toBe(true)
		expect(hasPlanEvidence("## Plan\nsteps")).toBe(true)
		expect(hasPlanEvidence("计划：先读文件，再修改")).toBe(true)
	})

	it("treats refusals and plain prose as missing a plan", () => {
		expect(hasPlanEvidence("无法完成：当前会话被 OpenCode Sentinel 判定为只读计划阶段。")).toBe(false)
		expect(hasPlanEvidence("I cannot write files in this phase.")).toBe(false)
		expect(hasPlanEvidence("")).toBe(false)
	})

	it("nudge keeps the correction header, the read-only rule and the Plan header", () => {
		const message = planNudgeMessage("t1", 1, 2)
		expect(message).toContain("[jev correction 1/2; task t1]")
		expect(message).toContain("read-only planning phase")
		expect(message).toContain('"Plan:" header')
	})
})
