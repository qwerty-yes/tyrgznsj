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
			"权限门 → read_only（置信 0.96）：仅允许读取，禁止修改",
			"结果校验 → settle (finish)（action 置信 0.99）：任务完成",
		])
		expect(summary).toBe(
			[
				"[jev demo] 演示模式 · 本次任务触发的决策点：",
				"- 权限门 → read_only（置信 0.96）：仅允许读取，禁止修改",
				"- 结果校验 → settle (finish)（action 置信 0.99）：任务完成",
			].join("\n"),
		)
	})

	it("maps tier variant skip reasons to readable explanations", () => {
		expect(describeSkipReason("invalid_variant")).toBe("思考强度名称无效")
		expect(describeSkipReason("variant_not_supported")).toBe("当前模型不支持该思考强度")
		expect(describeSkipReason("something_new")).toBe("something_new")
		expect(describeSkipReason(undefined)).toBe("未知原因")
	})
})
