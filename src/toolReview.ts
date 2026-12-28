/**
 * Decision ⑥ — tool result review in `tool.execute.after` (docs/design.md §15.2).
 *
 * Local deterministic rules decide whether a tool result looks failed or
 * suspicious; only then is JEV asked for guidance (continue / retry_tool /
 * change_approach / stop), which is appended to the tool output so the model
 * sees it immediately in the same run.
 */

import type { JevClient, JevDecideRequest, JevResponse, JevUsage } from "./client.ts"
import { JevError } from "./client.ts"
import type { JevConfig } from "./config.ts"
import {
	redactSensitiveKeys,
	scrubSecretLiterals,
	SENSITIVE_CONTENT_PATTERN,
	stableStringify,
	truncateText,
} from "./evidence.ts"
import { toolReviewQuestion, type ToolReviewChoice } from "./questions.ts"

export const MAX_TOOL_REVIEWS_PER_RUN = 4

export interface ToolResultView {
	title?: string
	output: string
	metadata?: unknown
}

/** Read-only/UI tools whose failures are self-explanatory and never reviewed. */
const SKIP_REVIEW_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"glob",
	"find",
	"ls",
	"list",
	"todo",
	"todowrite",
	"todoread",
	"question",
	"questionnaire",
	"skill",
	"plan",
	"pwd",
])

const FAILURE_PATTERNS: readonly RegExp[] = [
	/\bexit (?:code|status)\s*[1-9]\d*\b/i,
	/\bcommand failed\b/i,
	/(?:^|\n)\s*(?:error|fatal|panic|exception|traceback)\b/i,
	/\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|ImportError|ModuleNotFoundError|ENOENT|EACCES|EPERM)\b/,
	/\bcommand not found\b|\bis not recognized as an internal or external command\b/i,
	/\b(?:tests?|commands?)\s+failed\b|\b\d+\s+failed\b/i,
]

export function toolExitCode(metadata: unknown): number | undefined {
	if (typeof metadata !== "object" || metadata === null) return undefined
	const raw = metadata as Record<string, unknown>
	for (const key of ["exitCode", "exit_code", "exit"]) {
		const value = raw[key]
		if (typeof value === "number" && Number.isFinite(value)) return value
	}
	return undefined
}

/** Deterministic prefilter: only suspicious/failed tool results are sent to JEV. */
export function toolResultNeedsReview(tool: string, output: ToolResultView): boolean {
	if (SKIP_REVIEW_TOOLS.has(tool)) return false
	const exitCode = toolExitCode(output.metadata)
	if (exitCode !== undefined && exitCode !== 0) return true
	const text = `${output.title ?? ""}\n${output.output}`
	return FAILURE_PATTERNS.some((pattern) => pattern.test(text))
}

/** Returns undefined when the output contains credentials and must not leave the process. */
export function sanitizeToolOutput(output: string, secretLiterals: readonly string[]): string | undefined {
	if (SENSITIVE_CONTENT_PATTERN.test(output)) return undefined
	return truncateText(scrubSecretLiterals(output, secretLiterals), 1200)
}

export interface ToolReviewInput {
	taskId: string
	phase: string
	originalPrompt: string
	tool: string
	args: unknown
	title: string | undefined
	/** Already sanitized by {@link sanitizeToolOutput}. */
	output: string
	exitCode: number | undefined
	priorReviews: readonly string[]
}

export interface ToolReviewDecision {
	choice: ToolReviewChoice
	confidence: number | undefined
	/** Set when the request failed or confidence was low; choice then falls back to continue. */
	degradedReason: string | undefined
	errorReason: string | undefined
	latencyMs: number | undefined
	usage: JevUsage | undefined
}

export async function decideToolReview(
	decide: JevClient["decide"],
	config: JevConfig,
	input: ToolReviewInput,
): Promise<ToolReviewDecision> {
	const argsText = truncateText(
		scrubSecretLiterals(stableStringify(redactSensitiveKeys(input.args)), [config.apiKey]),
		600,
	)
	const request: JevDecideRequest = {
		state: {
			active_task: {
				task_id: input.taskId,
				phase: input.phase,
				original_prompt: scrubSecretLiterals(truncateText(input.originalPrompt, 800), [config.apiKey]),
			},
			tool_result: {
				tool: input.tool,
				arguments: argsText,
				title:
					input.title !== undefined
						? truncateText(scrubSecretLiterals(input.title, [config.apiKey]), 160)
						: undefined,
				output: input.output,
				...(input.exitCode !== undefined ? { exit_code: input.exitCode } : {}),
				prior_reviews: input.priorReviews.slice(-MAX_TOOL_REVIEWS_PER_RUN),
			},
		},
		questions: { tool_review: toolReviewQuestion },
	}

	let response: JevResponse
	try {
		response = await decide(request)
	} catch (error) {
		const reason = error instanceof JevError ? error.reason : "transport_or_schema_error"
		return {
			choice: "continue",
			confidence: undefined,
			degradedReason: `unavailable (${reason})`,
			errorReason: String(reason),
			latencyMs: undefined,
			usage: undefined,
		}
	}

	const threshold = config.outcomeConfidence
	const answer = response.answers["tool_review"]
	if (answer?.type === "choice") {
		if (answer.confidence >= threshold) {
			return {
				choice: answer.choice as ToolReviewChoice,
				confidence: answer.confidence,
				degradedReason: undefined,
				errorReason: undefined,
				latencyMs: response.latencyMs,
				usage: response.usage,
			}
		}
		return {
			choice: "continue",
			confidence: answer.confidence,
			degradedReason: `low confidence ${answer.confidence.toFixed(2)} < ${threshold}`,
			errorReason: undefined,
			latencyMs: response.latencyMs,
			usage: response.usage,
		}
	}

	return {
		choice: "continue",
		confidence: undefined,
		degradedReason: "answer missing",
		errorReason: undefined,
		latencyMs: response.latencyMs,
		usage: response.usage,
	}
}

/** Guidance appended to the tool output; undefined means leave the output untouched. */
export function toolReviewGuidance(choice: ToolReviewChoice, confidence: number | undefined): string | undefined {
	if (choice === "continue") return undefined
	const conf = confidence !== undefined ? ` (confidence ${confidence.toFixed(2)})` : ""
	if (choice === "retry_tool") {
		return `[jev tool review: retry_tool${conf}] This tool result looks like a local or transient failure. Inspect the error, fix the input or environment if needed, and retry this tool once before changing approach.`
	}
	if (choice === "change_approach") {
		return `[jev tool review: change_approach${conf}] Repeating this tool or approach is unlikely to succeed. Stop retrying it; revise the approach and explain briefly what you are changing.`
	}
	return `[jev tool review: stop${conf}] This failure may be unrecoverable or unsafe. Do not keep retrying; report the blocker and what is needed to the user.`
}
