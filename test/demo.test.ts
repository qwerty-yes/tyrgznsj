import { describe, expect, it } from "vitest"
import { describeSkipReason, formatConfidence, formatDemoSummary } from "../src/demo.ts"

describe("demo summary formatting", () => {
	it("formats confidence with two decimals and omits it when unavailable", () => {
		expect(formatConfidence(0.956)).toBe("（置信 0.96）")
		expect(formatConfidence(0)).toBe("（置信 0.00）")
		expect(formatConfidence(undefined)).toBe("")
	})

	it("builds the demo block with one bullet per triggered decision point", () => {
		const summary = formatDemoSummary([
			"规划策略 → direct（置信 0.96）：直接执行",
			"结果校验 → settle (finish)（action 置信 0.99）：任务完成",
		])
		expect(summary).toBe(
			[
				"[jev demo] 演示模式 · 本次任务触发的决策点：",
				"- 规划策略 → direct（置信 0.96）：直接执行",
				"- 结果校验 → settle (finish)（action 置信 0.99）：任务完成",
			].join("\n"),
		)
	})

	it("maps tier-switch skip reasons to readable explanations", () => {
		expect(describeSkipReason("manual_override")).toBe("手动接管模型，不覆盖")
		expect(describeSkipReason("unresolved_model")).toBe("模型不在可用目录")
		expect(describeSkipReason("auth_not_configured")).toBe("provider 未鉴权")
		expect(describeSkipReason("something_new")).toBe("something_new")
		expect(describeSkipReason(undefined)).toBe("未知原因")
	})
})
