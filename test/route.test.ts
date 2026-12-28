import { describe, expect, it, vi } from "vitest"
import type { JevDecideRequest, JevResponse } from "../src/client.ts"
import { JevError } from "../src/client.ts"
import type { JevConfig } from "../src/config.ts"
import {
	applyTierVariant,
	decideRoute,
	executionInstruction,
	hasPlanEvidence,
	parsePlanDecision,
	planDecisionPrompt,
	planInstruction,
	planNudgeMessage,
	planPhaseTools,
	planRevisionInstruction,
	planStopInstruction,
	type PlanDecisionChoice,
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
				probabilities: { direct: 0, plan_only: 0, plan_ask_execute: 1 },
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
			return routeResponse("plan_ask_execute", 0.95, "strong", 0.9)
		})
		const decision = await decideRoute(decide, CONFIG, "refactor the auth module", "normal")
		expect(decision).toMatchObject({ planStrategy: "plan_ask_execute", tier: "strong", switchTier: true })
		expect(decision.degradations).toEqual([])
		expect(decision.latencyMs).toBe(12)
		expect(decision.usage).toEqual({ cost: 0.00001, input_tokens: 100, output_tokens: 20 })
	})

	it("degrades to direct when plan confidence is below the threshold", async () => {
		const decision = await decideRoute(
			vi.fn(async () => routeResponse("plan_ask_execute", 0.6, "strong", 0.9)),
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

	it("plan instructions state the read-only restrictions and the ask-before-execute flow", () => {
		expect(planInstruction("plan_only")).toContain("Do NOT implement")
		const ask = planInstruction("plan_ask_execute")
		expect(ask).toContain("numbered implementation plan")
		expect(ask).toContain("user will be asked whether to execute it, revise it, or stop")
		expect(ask).not.toContain("continues automatically")
		expect(executionInstruction()).toContain("user approved the plan")
		expect(executionInstruction()).toContain("full tool set is restored")
	})

	it("plan decision prompt lists execute / replan / stop choices", () => {
		const prompt = planDecisionPrompt()
		expect(prompt).toContain("[jev plan]")
		expect(prompt).toContain("1. 执行计划")
		expect(prompt).toContain("2. 重新规划")
		expect(prompt).toContain("3. 结束，不执行")
	})

	it("revision and stop instructions frame the user choice", () => {
		expect(planRevisionInstruction()).toContain("[JEV PLAN REVISION]")
		expect(planRevisionInstruction()).toContain("Still read-only")
		expect(planStopInstruction()).toContain("[JEV PLAN STOPPED]")
		expect(planStopInstruction()).toContain("Do not call any tools")
	})
})

describe("parsePlanDecision", () => {
	const cases: Array<[string, PlanDecisionChoice | undefined]> = [
		["1", "execute"],
		["1.", "execute"],
		["1. 执行计划", "execute"],
		["execute", "execute"],
		["yes", "execute"],
		["执行", "execute"],
		["执行计划", "execute"],
		["开始吧", "execute"],
		["好的", "execute"],
		["好的，执行", "execute"],
		["请执行", "execute"],
		["ok", "execute"],
		["2", "replan"],
		["2. 简化步骤", "replan"],
		["replan", "replan"],
		["重新规划", "replan"],
		["重新规划：改用纯 CSS", "replan"],
		["调整计划", "replan"],
		["好的，重新规划", "replan"],
		["3", "stop"],
		["3. 结束", "stop"],
		["stop", "stop"],
		["结束", "stop"],
		["结束，不执行", "stop"],
		["不执行", "stop"],
		["取消", "stop"],
		["no", "stop"],
		["好的，结束", "stop"],
		["帮我看看 README", undefined],
		["hello", undefined],
		["30", undefined],
		["", undefined],
	]
	it.each(cases)("parses %j as %j", (text, expected) => {
		expect(parsePlanDecision(text)).toBe(expected)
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
