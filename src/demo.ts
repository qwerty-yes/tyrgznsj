/**
 * Demo mode: turn the decision points triggered by a task into a compact,
 * human-readable block that is appended after the task settles.
 *
 * Pure formatting help lives here; the plugin records the lines at each
 * decision site and flushes them with a noReply notice.
 */

/** Format a confidence value as a demo suffix, or "" when unavailable. */
export function formatConfidence(confidence: number | undefined): string {
	return confidence !== undefined ? `（置信 ${confidence.toFixed(2)}）` : ""
}

/** Build the demo summary block shown after a task settles. */
export function formatDemoSummary(lines: readonly string[]): string {
	return ["[jev demo] 演示模式 · 本次任务触发的决策点：", ...lines.map((line) => `- ${line}`)].join("\n")
}

/** Map a reasoning-effort variant skip reason to a short Chinese explanation for demos. */
export function describeSkipReason(reason: string | undefined): string {
	switch (reason) {
		case "invalid_variant":
			return "思考强度名称无效"
		case "variant_not_supported":
			return "当前模型不支持该思考强度"
		default:
			return reason ?? "未知原因"
	}
}
