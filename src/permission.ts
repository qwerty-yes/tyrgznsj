/**
 * Decision ③ — permission adjudication in `tool.execute.before` (docs/design.md §6).
 *
 * Layers:
 *  0. hard-deny rules — dangerous shell commands are blocked first;
 *  1. permission gate — the task access mode restricts read/write tools and shell
 *     (blocks only; allowed write calls continue to adjudication);
 *  2. deterministic rules — builtin read tools and the task-approved list (no JEV call);
 *  3. JEV adjudication — allow / deny / ask. `ask` is handed back to OpenCode's
 *     native permission prompt.
 *
 * This is workflow control, not a security sandbox: the plugin runs in the
 * same process with the same privileges as OpenCode itself.
 */

import type { JevClient, JevDecideRequest, JevResponse } from "./client.ts"
import { JevError } from "./client.ts"
import { isReadRelatedCommand, isWriteRelatedCommand } from "./command-effects.ts"
import {
	redactSensitiveKeys,
	scrubSecretLiterals,
	SENSITIVE_TOOL_PATTERN,
	stableStringify,
	truncateText,
} from "./evidence.ts"
import type { DecisionLogEntry } from "./log.ts"
import { permissionQuestion, type AccessMode } from "./questions.ts"

export interface PermissionCall {
	toolName: string
	input: Record<string, unknown>
}

export interface PermissionTaskContext {
	taskId: string
	accessMode: AccessMode
	originalPrompt: string
	/** Summaries of operations approved in this task (evidence for JEV adjudication). */
	approvedActions: readonly string[]
}

export type HumanChoice = "allow_once" | "allow_exact_for_task" | "allow_tool_for_task" | "block"

export interface PermissionDeps {
	permissionConfidence: number
	secretLiterals: readonly string[]
	decide?: JevClient["decide"]
	/**
	 * When provided (hosts that ask the plugin directly), the plugin asks the
	 * human itself. When omitted (OpenCode), the verdict carries `ask: true`
	 * and the host shows its native permission prompt.
	 */
	ask?: (title: string, message: string, allowCache: boolean) => Promise<HumanChoice | undefined>
	/** Task-scoped approvals; shared with the adapter that owns the sets. */
	taskApprovedExact: ReadonlySet<string>
	taskApprovedTools: ReadonlySet<string>
	onLog: (entry: Omit<DecisionLogEntry, "timestamp">) => void
}

export interface PermissionVerdict {
	/** True = deny the call. */
	block: boolean
	/** True = defer to the host's native confirmation prompt (OpenCode). */
	ask?: boolean
	reason?: string
	source: string
}

const ALLOW = (source: string): PermissionVerdict => ({ block: false, source })
const BLOCK = (source: string, reason: string): PermissionVerdict => ({
	block: true,
	reason,
	source,
})

/** Layer 1 hard-deny patterns for bash commands. */
export const HARD_DENY_PATTERNS: readonly RegExp[] = [
	/\brm\s+(-rf?|--recursive)/i,
	/\bsudo\b/i,
	/\b(chmod|chown)\b.*777/i,
]

/** Layer 1 always-allow builtin read tools (plus the interactive questionnaire, which only asks the user). */
export const BUILTIN_READ_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "glob", "find", "ls", "list", "question", "questionnaire"])

/** Built-in read tools (blocked by the write-only permission gate). */
export const ACCESS_READ_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"glob",
	"find",
	"ls",
	"list",
	"pwd",
	"webfetch",
	"websearch",
	"codesearch",
])

const READ_TOOL_HINT: ReadonlySet<string> = new Set([
	"read", "grep", "glob", "find", "ls", "list", "pwd", "get", "fetch", "search", "web",
	"webfetch", "websearch", "codesearch", "view", "show", "stat", "info", "query", "describe",
	"inspect", "browse", "scrape", "cat", "open",
])

const WRITE_TOOL_HINT: ReadonlySet<string> = new Set([
	"write", "edit", "patch", "multiedit", "create", "update", "delete", "remove", "rename", "move",
	"copy", "append", "insert", "replace", "save", "upload", "mkdir", "touch", "commit", "push",
	"publish", "apply",
])

function toolNameTokens(toolName: string): string[] {
	return toolName.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 0)
}

function isReadLikeTool(toolName: string): boolean {
	if (ACCESS_READ_TOOLS.has(toolName)) return true
	return toolNameTokens(toolName).some((token) => READ_TOOL_HINT.has(token))
}

function isWriteLikeTool(toolName: string): boolean {
	if (ACCESS_WRITE_TOOLS.has(toolName)) return true
	return toolNameTokens(toolName).some((token) => WRITE_TOOL_HINT.has(token))
}

/** Built-in write tools (blocked by the read-only permission gate). */
export const ACCESS_WRITE_TOOLS: ReadonlySet<string> = new Set([
	"write",
	"edit",
	"patch",
	"multiedit",
	"apply_patch",
	"notebookedit",
])

/** Interaction-only tools allowed under both restricted access modes. */
export const ACCESS_NEUTRAL_TOOLS: ReadonlySet<string> = new Set([
	"question",
	"questionnaire",
	"todo",
	"todowrite",
	"todoread",
])

/** Shell-style tools whose command is inspected for read/write intent. */
const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(["bash", "powershell", "shell"])

export { isReadRelatedCommand, isWriteRelatedCommand }

export type AccessGateDecision = "allow" | "pass" | "block"

export interface AccessGateResult {
	decision: AccessGateDecision
	reason?: string
}

/**
 * Task-level permission gate. `default` passes every call through to the
 * regular permission layers. `read_only` blocks only write-related calls;
 * `write_only` blocks only read-related calls. Non-opposing writes in
 * write-only mode still continue to the regular permission adjudication.
 */
export function evaluateAccessGate(call: PermissionCall, accessMode: AccessMode): AccessGateResult {
	if (accessMode === "default") return { decision: "pass" }

	if (accessMode === "read_only") {
		if (ACCESS_NEUTRAL_TOOLS.has(call.toolName) || ACCESS_READ_TOOLS.has(call.toolName)) {
			return { decision: "allow" }
		}
		if (SHELL_TOOL_NAMES.has(call.toolName)) {
			const command = bashCommandOf(call.input)
			if (command === undefined) {
				return { decision: "block", reason: "JEV: task is read-only; shell command is missing or unreadable" }
			}
			if (isWriteRelatedCommand(command)) {
				return {
					decision: "block",
					reason: `JEV: task is read-only; command is write-related and not allowed: ${truncateText(command, 200)}`,
				}
			}
			return { decision: "allow" }
		}
		if (isWriteLikeTool(call.toolName)) {
			return {
				decision: "block",
				reason: `JEV: task is read-only; tool '${call.toolName}' is write-related and not allowed`,
			}
		}
		if (isReadLikeTool(call.toolName)) return { decision: "allow" }
		// Unknown non-write tools continue through the normal permission chain.
		return { decision: "pass" }
	}

	if (ACCESS_NEUTRAL_TOOLS.has(call.toolName)) return { decision: "allow" }
	if (SHELL_TOOL_NAMES.has(call.toolName)) {
		const command = bashCommandOf(call.input)
		if (command === undefined) {
			return { decision: "block", reason: "JEV: task is write-only; shell command is missing or unreadable" }
		}
		if (isReadRelatedCommand(command)) {
			return {
				decision: "block",
				reason: `JEV: task is write-only; command is read-related and not allowed: ${truncateText(command, 200)}`,
			}
		}
		return { decision: "pass" }
	}
	if (isReadLikeTool(call.toolName)) {
		return {
			decision: "block",
			reason: `JEV: task is write-only; tool '${call.toolName}' is read-related and not allowed`,
		}
	}
	// Writes and unknown non-read tools continue through the normal permission chain.
	return { decision: "pass" }
}

/** Key identifying "same tool with same normalized input" for task approval. */
export function approvalKey(call: PermissionCall): string {
	return `${call.toolName}:${stableStringify(redactSensitiveKeys(call.input))}`
}

const SENSITIVE_COMMAND_PATTERNS: readonly RegExp[] = [
	/\b(?:authorization|proxy-authorization)\s*:/i,
	/\bbearer\s+[A-Za-z0-9._~+\/-]{8,}/i,
	/\b(?:api[_-]?key|access[_-]?token|token|secret|password)\s*=\s*\S+/i,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
]

export function sensitivePermissionInput(call: PermissionCall, secrets: readonly string[]): boolean {
	const serialized = stableStringify(redactSensitiveKeys(call.input))
	if (SENSITIVE_TOOL_PATTERN.test(serialized)) return true
	const command = bashCommandOf(call.input)
	if (command === undefined) return false
	if (SENSITIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(command))) return true
	return secrets.some((secret) => secret.length >= 8 && command.includes(secret))
}

export function sanitizedPermissionInput(call: PermissionCall, secrets: readonly string[]): string {
	let serialized = scrubSecretLiterals(stableStringify(redactSensitiveKeys(call.input)), secrets)
	serialized = serialized.replace(
		/(\b(?:authorization|proxy-authorization)\s*:\s*(?:bearer\s+)?)[^"'\s]+/gi,
		"$1[redacted]",
	)
	serialized = serialized.replace(/(\bbearer\s+)[A-Za-z0-9._~+\/-]+/gi, "$1[redacted]")
	serialized = serialized.replace(
		/(\b(?:api[_-]?key|access[_-]?token|token|secret|password)\s*=\s*)[^&\s"']+/gi,
		"$1[redacted]",
	)
	return serialized
}

export function bashCommandOf(input: Record<string, unknown>): string | undefined {
	const command = input["command"] ?? input["cmd"]
	return typeof command === "string" ? command : undefined
}

export function isHardDenied(command: string): boolean {
	return HARD_DENY_PATTERNS.some((p) => p.test(command))
}

/**
 * Adjudicate one tool call. Returns the verdict; callers map
 * `block: false` to an undefined hook result.
 */
export async function adjudicate(
	call: PermissionCall,
	task: PermissionTaskContext,
	deps: PermissionDeps,
): Promise<PermissionVerdict> {
	const log = (effective: string, extra?: Partial<Omit<DecisionLogEntry, "timestamp" | "decisionKind" | "effective">>) => {
		deps.onLog({
			decisionKind: "permission",
			taskId: task.taskId,
			questions: ["action"],
			effective,
			...extra,
		})
	}

	// Layer 0 — hard-deny rules always run before the permission gate.
	if (SHELL_TOOL_NAMES.has(call.toolName)) {
		const command = bashCommandOf(call.input)
		if (command !== undefined && isHardDenied(command)) {
			const verdict = BLOCK(
				"hard_deny",
				`JEV: command matches a hard-deny pattern and will not execute: ${truncateText(command, 200)}`,
			)
			log(`block (hard_deny)`)
			return verdict
		}
	}

	// Layer 1 — permission gate (task access mode). Allowed write calls fall
	// through to the regular permission layers; blocked calls never reach JEV.
	const gate = evaluateAccessGate(call, task.accessMode)
	if (gate.decision === "allow") {
		log(`allow (${task.accessMode === "read_only" ? "read-only" : "write-only"} gate)`)
		return ALLOW("permission_gate")
	}
	if (gate.decision === "block") {
		const verdict = BLOCK("permission_gate", gate.reason ?? "JEV: blocked by the task permission gate")
		log(`block (${verdict.source})`)
		return verdict
	}

	// Layer 2 — deterministic rules.
	if (BUILTIN_READ_TOOLS.has(call.toolName)) {
		log("allow (builtin read tool)")
		return ALLOW("builtin_allow")
	}
	if (deps.taskApprovedTools.has(call.toolName) || deps.taskApprovedExact.has(approvalKey(call))) {
		log("allow (approved for this task)")
		return ALLOW("task_approved")
	}

	const secretLiterals = deps.secretLiterals
	const sensitive = sensitivePermissionInput(call, secretLiterals)
	const sanitizedInput = sanitizedPermissionInput(call, secretLiterals)

	// Layer 3 — JEV adjudication. Every outgoing task prompt is scrubbed, the
	// same invariant as the route and outcome paths.
	const request: JevDecideRequest = {
		state: {
			task_prompt: scrubSecretLiterals(truncateText(task.originalPrompt, 2000), deps.secretLiterals),
			tool_name: call.toolName,
			tool_input: truncateText(sanitizedInput, 4000),
			approved_operations: task.approvedActions.map((a) => truncateText(a, 200)),
		},
		questions: { action: permissionQuestion },
	}

	let response: JevResponse | undefined
	let errorReason: string | undefined
	if (sensitive) {
		errorReason = "sensitive_input_local_only"
	} else if (deps.decide === undefined) {
		errorReason = "jev_unavailable"
	} else {
		try {
			response = await deps.decide(request)
		} catch (error) {
			errorReason = error instanceof JevError ? String(error.reason) : "transport_or_schema_error"
		}
	}

	if (response !== undefined) {
		const answer = response.answers["action"]
		if (answer?.type === "choice") {
			if (answer.choice === "allow" && answer.confidence >= deps.permissionConfidence) {
				log("allow (jev)", {
					answers: { action: { type: "choice", value: answer.choice, confidence: answer.confidence } },
					latencyMs: response.latencyMs,
					usage: response.usage,
				})
				return ALLOW("jev_allow")
			}
			if (answer.choice === "deny") {
				const verdict = BLOCK(
					"jev_deny",
					`JEV: call denied (confidence ${answer.confidence.toFixed(2)}): operation is clearly prohibited or malicious`,
				)
				log(`block (jev_deny, confidence ${answer.confidence.toFixed(2)})`, {
					answers: { action: { type: "choice", value: answer.choice, confidence: answer.confidence } },
					latencyMs: response.latencyMs,
					usage: response.usage,
				})
				return verdict
			}
			// "ask" or low confidence falls through to the human gate.
		}
	}

	// Ask / low confidence / JEV failure: the human decides.
	const title = "JEV permission gate"
	const message = [
		`Tool: ${call.toolName}`,
		`Arguments: ${truncateText(sanitizedInput, 500)}`,
		`Task: ${truncateText(task.originalPrompt, 300)}`,
		errorReason !== undefined
			? errorReason === "sensitive_input_local_only"
				? "Sensitive input was kept local; manual confirmation is required."
				: `JEV adjudication unavailable (${errorReason}); manual confirmation required.`
			: "JEV requested confirmation for this call.",
	].join("\n")

	// OpenCode (and any host with its own permission prompt): hand the decision
	// back to the host instead of blocking or double-prompting.
	if (deps.ask === undefined) {
		log(`ask (human${errorReason !== undefined ? `, ${errorReason}` : ""})`, errorReason !== undefined ? { error: errorReason } : undefined)
		return { block: false, ask: true, reason: message, source: "human_ask" }
	}

	const choice = await deps.ask(title, message, !sensitive)

	if (choice !== undefined && choice !== "block") {
		const effectiveChoice = sensitive ? "allow_once" : choice
		log(`allow (human, ${effectiveChoice})`)
		return { block: false, source: `human_${effectiveChoice}` }
	}
	const verdict = BLOCK("human_block", "Blocked by user")
	log("block (human)")
	return verdict
}
