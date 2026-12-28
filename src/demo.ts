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

/** Map a tier-switch skip reason to a short Chinese explanation for demos. */
export function describeSkipReason(reason: string | undefined): string {
	switch (reason) {
		case "manual_override":
			return "手动接管模型，不覆盖"
		case "unresolved_model":
			return "模型不在可用目录"
		case "context_too_large":
			return "上下文超出模型窗口"
		case "image_not_supported":
			return "档位模型不支持图片输入"
		case "auth_not_configured":
			return "provider 未鉴权"
		case "invalid_target_ref":
			return "档位模型格式错误"
		default:
			return reason ?? "未知原因"
	}
}
