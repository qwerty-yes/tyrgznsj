/**
 * Decisions ① + ② — access_mode (permission gate), response_pace (preference
 * gate) and reasoning effort tier (docs/design.md §4.1).
 *
 * One JEV request asks all three questions when a user prompt is admitted.
 * Tier mapping stays on the current model and applies a reasoning-effort
 * variant; unsupported variants warn once and skip, never throw. The access
 * mode is a task-level gate; low confidence or failure always falls back to
 * `default`. Response pace falls back to `normal`.
 */

import type { JevClient, JevDecideRequest, JevResponse, JevUsage } from "./client.ts"
import { JevError } from "./client.ts"
import type { JevConfig } from "./config.ts"
import { scrubSecretLiterals, truncateText } from "./evidence.ts"
import {
	accessModeQuestion,
	responsePaceQuestion,
	tierQuestion,
	type AccessMode,
	type ResponsePace,
	type Tier,
} from "./questions.ts"

export interface RouteDecision {
	accessMode: AccessMode
	responsePace: ResponsePace
	/** Tier the router selected; its variant is only applied when `switchTier` is true. */
	tier: Tier
	switchTier: boolean
	accessConfidence: number | undefined
	paceConfidence: number | undefined
	tierConfidence: number | undefined
	/** Downgrade notes for the log (empty when all answers were confident). */
	degradations: string[]
	/** Sanitized reason when the JEV request itself failed. */
	errorReason: string | undefined
	/** Request latency and token usage for the decision log; undefined when the request failed. */
	latencyMs: number | undefined
	usage: JevUsage | undefined
}

/**
 * Ask access_mode + response_pace + tier in one request. Never throws: routing
 * failure degrades to default access, normal pace and keep-current-effort.
 */
export async function decideRoute(
	decide: JevClient["decide"],
	config: JevConfig,
	prompt: string,
	fallbackTier: Tier,
): Promise<RouteDecision> {
	const request: JevDecideRequest = {
		state: { task_prompt: scrubSecretLiterals(truncateText(prompt, 2000), [config.apiKey]) },
		questions: {
			access_mode: accessModeQuestion,
			response_pace: responsePaceQuestion,
			tier: tierQuestion,
		},
	}

	let response: JevResponse
	try {
		response = await decide(request)
	} catch (error) {
		const reason = error instanceof JevError ? error.reason : "transport_or_schema_error"
		return {
			accessMode: "default",
			responsePace: "normal",
			tier: fallbackTier,
			switchTier: false,
			accessConfidence: undefined,
			paceConfidence: undefined,
			tierConfidence: undefined,
			degradations: [`route request failed (${reason}); defaulting to default access, normal pace, keeping current reasoning effort`],
			errorReason: String(reason),
			latencyMs: undefined,
			usage: undefined,
		}
	}

	const accessAnswer = response.answers["access_mode"]
	const paceAnswer = response.answers["response_pace"]
	const tierAnswer = response.answers["tier"]
	const degradations: string[] = []

	let accessMode: AccessMode
	let accessConfidence: number | undefined
	if (accessAnswer?.type === "choice" && accessAnswer.confidence >= config.routeConfidence) {
		accessMode = accessAnswer.choice as AccessMode
		accessConfidence = accessAnswer.confidence
	} else if (accessAnswer?.type === "choice") {
		accessMode = "default"
		accessConfidence = accessAnswer.confidence
		degradations.push(`access_mode confidence ${accessAnswer.confidence.toFixed(2)} < ${config.routeConfidence}; defaulting to default`)
	} else {
		accessMode = "default"
		degradations.push("access_mode answer missing; defaulting to default")
	}

	let responsePace: ResponsePace = "normal"
	let paceConfidence: number | undefined
	if (paceAnswer?.type === "choice" && paceAnswer.confidence >= config.paceConfidence) {
		responsePace = paceAnswer.choice as ResponsePace
		paceConfidence = paceAnswer.confidence
	} else if (paceAnswer?.type === "choice") {
		paceConfidence = paceAnswer.confidence
		degradations.push(`response_pace confidence ${paceAnswer.confidence.toFixed(2)} < ${config.paceConfidence}; defaulting to normal`)
	} else {
		degradations.push("response_pace answer missing; defaulting to normal")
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

	return {
		accessMode,
		responsePace,
		tier,
		switchTier,
		accessConfidence,
		paceConfidence,
		tierConfidence,
		degradations,
		errorReason: undefined,
		latencyMs: response.latencyMs,
		usage: response.usage,
	}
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

/** Shell-style tools whose command is gated by the access-mode direction check. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "shell"])

/**
 * System instruction appended for restricted access modes. `default` returns
 * undefined (no extra instruction). The explicit user request always wins.
 */
export function accessModeInstruction(mode: AccessMode): string | undefined {
	if (mode === "read_only") {
		return `[JEV ACCESS MODE - READ-ONLY]
This task is read-only: do not create, modify or delete files or run commands that write or change state.
Restrictions:
- write-related tools are disabled
- write-related shell commands, redirections and inline script writes are blocked
- read-only shell commands and read/neutral tools are allowed
Deliver the requested reading, analysis, explanation, review or plan as text only. If the user explicitly asks for a change, explain that this task was classified as read-only and ask them to confirm.`
	}
	if (mode === "write_only") {
		return `[JEV ACCESS MODE - WRITE-ONLY]
This task is write-only: do not read existing files or run commands that read state.
Restrictions:
- read-related tools are disabled
- read-related shell commands and inline script reads are blocked
- write commands and write/neutral tools are allowed; writes still go through JEV permission checks
Create or write the requested output directly from the details in the request, using write/edit tools only.`
	}
	return undefined
}

/**
 * System instruction appended for the response pace preference. `normal`
 * returns undefined. Pace only changes answer style/verbosity; it never
 * changes tier, permissions or safety rules. Explicit user format requests win.
 */
export function responsePaceInstruction(pace: ResponsePace): string | undefined {
	if (pace === "urgent") {
		return `[JEV RESPONSE PACE - URGENT]
The user wants a fast, urgent response. Prioritize the fastest useful answer: be concise and direct, lead with the answer or result, keep explanations brief, and skip unnecessary background or verbosity. Still complete the requested deliverable accurately and keep all safety and verification requirements; the user's explicit format instructions always take priority.`
	}
	if (pace === "unhurried") {
		return `[JEV RESPONSE PACE - UNHURRIED]
The user is not in a hurry and prefers a thorough, careful answer. Be complete and detailed: check edge cases, explain important reasoning and steps, and polish the result. Stay accurate and avoid unnecessary padding; the user's explicit format instructions always take priority.`
	}
	return undefined
}
