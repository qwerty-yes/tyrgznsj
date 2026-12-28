/**
 * Decisions ① + ② — plan_strategy and reasoning effort tier (docs/design.md §4.1).
 *
 * One JEV request asks both questions when a user prompt is admitted. Tier
 * mapping stays on the current model and applies a reasoning-effort variant;
 * unsupported variants warn once and skip, never throw.
 */

import type { JevClient, JevDecideRequest, JevResponse, JevUsage } from "./client.ts"
import { JevError } from "./client.ts"
import type { JevConfig } from "./config.ts"
import { scrubSecretLiterals, truncateText } from "./evidence.ts"
import { planStrategyQuestion, tierQuestion, type PlanStrategy, type Tier } from "./questions.ts"

export interface RouteDecision {
	planStrategy: PlanStrategy
	/** Tier the router selected; its variant is only applied when `switchTier` is true. */
	tier: Tier
	switchTier: boolean
	planConfidence: number | undefined
	tierConfidence: number | undefined
	/** Downgrade notes for the log (empty when both answers were confident). */
	degradations: string[]
	/** Sanitized reason when the JEV request itself failed. */
	errorReason: string | undefined
	/** Request latency and token usage for the decision log; undefined when the request failed. */
	latencyMs: number | undefined
	usage: JevUsage | undefined
}

/**
 * Ask plan_strategy + tier in one request. Never throws: routing failure
 * degrades to direct + keep-current-effort (routing is an optimization, not a
 * gate — fail-closed applies to permissions only).
 */
export async function decideRoute(
	decide: JevClient["decide"],
	config: JevConfig,
	prompt: string,
	fallbackTier: Tier,
): Promise<RouteDecision> {
	const request: JevDecideRequest = {
		state: { task_prompt: scrubSecretLiterals(truncateText(prompt, 2000), [config.apiKey]) },
		questions: { plan_strategy: planStrategyQuestion, tier: tierQuestion },
	}

	let response: JevResponse
	try {
		response = await decide(request)
	} catch (error) {
		const reason = error instanceof JevError ? error.reason : "transport_or_schema_error"
		return {
			planStrategy: "direct",
			tier: fallbackTier,
			switchTier: false,
			planConfidence: undefined,
			tierConfidence: undefined,
			degradations: [`route request failed (${reason}); defaulting to direct, keeping current reasoning effort`],
			errorReason: String(reason),
			latencyMs: undefined,
			usage: undefined,
		}
	}

	const planAnswer = response.answers["plan_strategy"]
	const tierAnswer = response.answers["tier"]
	const degradations: string[] = []

	let planStrategy: PlanStrategy
	let planConfidence: number | undefined
	if (planAnswer?.type === "choice" && planAnswer.confidence >= config.routeConfidence) {
		planStrategy = planAnswer.choice as PlanStrategy
		planConfidence = planAnswer.confidence
	} else if (planAnswer?.type === "choice") {
		planStrategy = "direct"
		planConfidence = planAnswer.confidence
		degradations.push(`plan_strategy confidence ${planAnswer.confidence.toFixed(2)} < ${config.routeConfidence}; defaulting to direct`)
	} else {
		planStrategy = "direct"
		degradations.push("plan_strategy answer missing; defaulting to direct")
	}

	let tier: Tier = fallbackTier
	let switchTier = false
	let tierConfidence: number | undefined
	if (tierAnswer?.type === "choice" && tierAnswer.confidence >= config.routeConfidence) {
		tier = tierAnswer.choice as Tier
		switchTier = true
		tierConfidence = tierAnswer.confidence
	} else if (tierAnswer?.type === "choice") {
		tierConfidence = tierAnswer.confidence
		degradations.push(`tier confidence ${tierAnswer.confidence.toFixed(2)} < ${config.routeConfidence}; keeping current reasoning effort`)
	} else {
		degradations.push("tier answer missing; keeping current reasoning effort")
	}

	return { planStrategy, tier, switchTier, planConfidence, tierConfidence, degradations, errorReason: undefined, latencyMs: response.latencyMs, usage: response.usage }
}

/** Structural subset of OpenCode's model metadata that effort routing needs. */
export interface ModelLike {
	readonly providerID: string
	readonly id: string
	readonly variants?: Readonly<Record<string, unknown>>
}

export interface TierVariantInput {
	/** Configured reasoning-effort variant, e.g. `low`, `high`, `max`. */
	variant: string
	/** Resolved metadata for the current model, when the catalogue is available. */
	model: ModelLike | undefined
	/** Applies the variant to the message or prompt being created. */
	setVariant: (variant: string) => void
	/** Deduplicated warning callback; the plugin makes it warn-once. */
	warn: (key: string, message: string) => void
}

export interface TierVariantResult {
	applied: boolean
	variant: string | undefined
	skippedReason: string | undefined
}

/**
 * Apply the routed reasoning-effort variant to the current model. The model
 * itself is never changed; unsupported variants skip with a warning instead of
 * passing an unknown variant to OpenCode.
 */
export function applyTierVariant(input: TierVariantInput): TierVariantResult {
	const variant = input.variant.trim()
	if (variant === "" || /\s/.test(variant)) {
		input.warn("tier-variant", "jev: reasoning effort variant is empty or invalid; keeping current reasoning effort")
		return { applied: false, variant: undefined, skippedReason: "invalid_variant" }
	}

	const model = input.model
	if (model?.variants !== undefined && !Object.prototype.hasOwnProperty.call(model.variants, variant)) {
		input.warn(
			`tier-variant:${model.providerID}:${model.id}:${variant}`,
			`jev: model ${model.providerID}/${model.id} does not support reasoning effort variant ${variant}; keeping current reasoning effort`,
		)
		return { applied: false, variant: undefined, skippedReason: "variant_not_supported" }
	}

	input.setVariant(variant)
	return { applied: true, variant, skippedReason: undefined }
}

/** Shell-style tools whose command is gated by the read-only allowlist. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "shell"])

/** Built-in tools that survive the read-only plan phase (shell gated separately). */
export const PLAN_PHASE_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"glob",
	"find",
	"ls",
	"list",
	"webfetch",
	"websearch",
	"question",
	"questionnaire",
	"pwd",
	"bash",
	"powershell",
	"shell",
])

/** Custom/MCP tools are dropped; edit/write dropped; shell kept for read-only allowlist use. */
export function planPhaseTools(activeTools: readonly string[]): string[] {
	return activeTools.filter((name) => PLAN_PHASE_TOOLS.has(name))
}

export function planInstruction(strategy: "plan_only" | "plan_ask_execute"): string {
	if (strategy === "plan_only") {
		return `[JEV PLAN-ONLY PHASE - READ-ONLY]
The requested deliverable for this task is a plan, analysis, or review - not an implementation.
Restrictions:
- edit and write tools are disabled
- shell is restricted to an allowlist of read-only commands
- custom tools are disabled
Deliver the complete requested plan or analysis. Do NOT implement any changes.`
	}
	return `[JEV PLAN PHASE - READ-ONLY]
This task was routed through a read-only planning phase before execution.
Restrictions:
- edit and write tools are disabled
- shell is restricted to an allowlist of read-only commands
- custom tools are disabled
First produce a concise, numbered implementation plan under a "Plan:" header: files to touch, ordered steps, risks, and how each step will be verified.
Do NOT make any changes in this phase. When the plan is delivered, stop and wait: the user will be asked whether to execute it, revise it, or stop without executing. Do not claim that execution has started.`
}

export type PlanDecisionChoice = "execute" | "replan" | "stop"

/** Proactive prompt posted after a plan is accepted; the user's next reply is parsed by parsePlanDecision. */
export function planDecisionPrompt(): string {
	return [
		"[jev plan] 计划已生成，请选择下一步（直接回复编号或关键词）：",
		"1. 执行计划（1 / 执行 / execute）",
		"2. 重新规划（2 / 重新规划 / replan，可在后面附上修改意见）",
		"3. 结束，不执行（3 / 结束 / stop）",
	].join("\n")
}

export function planRevisionInstruction(): string {
	return `[JEV PLAN REVISION]
The user chose to revise the plan instead of executing it.
Produce an updated numbered implementation plan under a "Plan:" header that addresses the feedback in the user's message above.
Still read-only: do not make any changes in this phase. When the revised plan is delivered, the user will again be asked whether to execute it, revise it, or stop.`
}

export function planStopInstruction(): string {
	return `[JEV PLAN STOPPED]
The user chose to end the plan without executing it.
Do not call any tools and do not make any changes. Reply briefly confirming that the task was stopped and nothing was executed.`
}

/** Parse the user's reply to planDecisionPrompt. Returns undefined when the reply is unrelated. */
export function parsePlanDecision(text: string): PlanDecisionChoice | undefined {
	let body = text
		.trim()
		.replace(/^[\s"'`“”‘’]+/, "")
		.replace(/^(?:请|麻烦|先|我要|我选|选择|那就)\s*/, "")
		.trim()
	let leadingAffirmative = false
	const lead = body.match(/^(?:好的|好|可以|行|ok|okay)(?:[\s,，.。!！:：-]+|$)/i)
	if (lead !== null) {
		leadingAffirmative = true
		body = body.slice(lead[0].length).trim()
	}
	if (body !== "") {
		if (/^(?:3(?:\s*[.)、:：]|\s|$)|(?:stop|cancel|abort|end|no)\b|结束|不执行|不用|算了|取消|停止)/i.test(body)) {
			return "stop"
		}
		if (/^(?:2(?:\s*[.)、:：]|\s|$)|(?:re-?plan|revise|rework)\b|重新规划|重规划|重新计划|再规划|调整计划|修改计划)/i.test(body)) {
			return "replan"
		}
		if (/^(?:1(?:\s*[.)、:：]|\s|$)|(?:execute|run|go|proceed|yes|ok|okay|y)\b|执行|开始|继续|确认|可以|好的|好|行)/i.test(body)) {
			return "execute"
		}
		return undefined
	}
	return leadingAffirmative ? "execute" : undefined
}

export function executionInstruction(): string {
	return `[JEV EXECUTION PHASE]
The user approved the plan and the read-only planning phase is complete; the full tool set is restored.
Execute the plan above now, in this session:
- follow the numbered plan in order
- verify each step the way the plan promised
- when finished, summarize what was done and how it was verified`
}

/**
 * Whether assistant text delivered something that reads as a plan. Used by the
 * planning self-healing guard: without a plan there is nothing to validate and
 * nothing to execute, so the model is nudged instead of being rejected.
 */
export function hasPlanEvidence(text: string): boolean {
	return /(?:\bplan\b|计划)\s*[:：]/i.test(text) || /(?:^|\n)\s*#{1,6}\s.*(?:\bplan\b|计划)/i.test(text)
}

/** Deterministic nudge injected when a planning run ends without a plan. */
export function planNudgeMessage(taskId: string, correctionsUsed: number, maxCorrections: number): string {
	return [
		`[jev correction ${correctionsUsed}/${maxCorrections}; task ${taskId}] planning-phase guard`,
		"You are still in the read-only planning phase. The last run ended without a plan; edit/write and mutating shell calls are blocked and cannot succeed.",
		'Reply now with a concise, numbered implementation plan as plain text under a "Plan:" header: files to touch, ordered steps, risks, and how each step will be verified.',
		"Do not call edit, write, or mutating shell commands in this phase.",
	].join("\n")
}
