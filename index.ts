/**
 * OpenCode Sentinel: JEV decision points for OpenCode (V1 plugin API, OpenCode 1.19.x).
 *
 * Four decision points, mapped onto OpenCode's V1 plugin hooks:
 *   1. route       — chat.message: access_mode (permission gate) + tier,
 *                    applying a reasoning-effort variant on the current model
 *   2. access mode — chat.message: read-only / write-only instruction appended
 *                    to `message.system`; enforced by tool.execute.before
 *   3. permission  — tool.execute.before: hard denies, permission gate, JEV
 *                    verdicts (JEV `ask` falls through to OpenCode's native prompt)
 *   4. outcome     — event `session.idle`: judge the finished run, then inject
 *                    a bounded correction and continue the same session
 *
 * State lives in memory per session (the V1 plugin API has no storage hook).
 * The `/jev` command is registered through the config hook.
 */

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { Hooks, Plugin, PluginInput } from "@opencode-ai/plugin"
import type { Message, Part, Permission as OpenCodePermission } from "@opencode-ai/sdk"
import { createJevClient, type JevClient } from "./src/client.ts"
import { defaultLogDir, loadConfig, MAX_CORRECTIONS_HARD_CAP, type JevConfig } from "./src/config.ts"
import { describeSkipReason, formatConfidence, formatDemoSummary } from "./src/demo.ts"
import type { EvidenceContextMessage } from "./src/evidence.ts"
import { appendDecisionLog, appendWarningLog, readDecisionLog, type DecisionLogEntry } from "./src/log.ts"
import { judgeOutcome } from "./src/outcome.ts"
import { adjudicate, BUILTIN_READ_TOOLS, evaluateAccessGate, isHardDenied } from "./src/permission.ts"
import {
	accessModeInstruction,
	applyTierVariant,
	decideRoute,
	responsePaceInstruction,
	SHELL_TOOLS,
	type ModelLike,
} from "./src/route.ts"
import { formatDecisionStats, summarizeDecisions } from "./src/stats.ts"
import {
	consumeCorrection,
	createTaskState,
	escalateTier,
	withEscalatedTier,
	type JevState,
} from "./src/state.ts"

const execFileAsync = promisify(execFile)
/** Prompts the plugin injects itself; they must never be routed as new tasks. */
const PLUGIN_TEXT = /^\[jev\b/i
/** Demo notices are UI-only; they must never appear in the model's context. */
const DEMO_NOTICE_TEXT = /^\[jev demo\]/i
/** Host commands, not user tasks. */
const HOST_COMMAND = /^\/(?:jev|undo|redo)\b/i

/**
 * Tools that need no JEV adjudication outside the plan phases. Everything
 * else (shell, edit/write, network, subagents, MCP tools) is adjudicated.
 */
const LOCAL_ALLOW_TOOLS: ReadonlySet<string> = new Set([
	...BUILTIN_READ_TOOLS,
	"todo",
	"todowrite",
	"todoread",
	"skill",
	"plan",
	"pwd",
])

interface ProviderModelInfo {
	id: string
	variants?: Record<string, unknown>
}

interface ProviderListInfo {
	all: ReadonlyArray<{ id: string; models: Record<string, ProviderModelInfo> }>
	connected: readonly string[]
}

interface SdkResult<T> {
	data?: T
	error?: unknown
}

interface SessionRuntime {
	task: JevState | undefined
	/** Summaries of operations approved in this task (outcome evidence). */
	approvedActions: string[]
	/** Re-entrancy guard: the idle handler may be running a continuation. */
	busy: boolean
	/** A second idle notice arrived while busy; judge again afterwards. */
	idlePending: boolean
	off: boolean
	/** Demo mode: append the decision points triggered by a task after it settles. */
	demo: boolean
	/** Human-readable demo lines collected for the current task. */
	demoEvents: string[]
	/** Permission gate is active only for the first reply of the task. */
	gateActive: boolean
}

async function resultData<T>(call: Promise<SdkResult<T>>): Promise<T | undefined> {
	try {
		const result = await call
		if (result.error !== undefined && result.error !== null) return undefined
		return result.data
	} catch {
		return undefined
	}
}

function textOfParts(parts: readonly Part[]): string {
	const texts: string[] = []
	for (const part of parts) {
		if (part.type === "text" && typeof part.text === "string") texts.push(part.text)
	}
	return texts.join("\n").trim()
}

function asTextPart(text: string): Part {
	return { type: "text", text } as unknown as Part
}

function permissionTool(permission: OpenCodePermission): string {
	const metadata = (permission.metadata ?? {}) as Record<string, unknown>
	const tool = metadata["tool"] ?? metadata["name"]
	return typeof tool === "string" ? tool : permission.type
}

function permissionCommand(permission: OpenCodePermission): string | undefined {
	const metadata = (permission.metadata ?? {}) as Record<string, unknown>
	const command = metadata["command"] ?? metadata["cmd"]
	if (typeof command === "string") return command
	return typeof permission.pattern === "string" ? permission.pattern : undefined
}

const OpenCodeSentinel: Plugin = async ({ client, directory }: PluginInput) => {
	const configResult = loadConfig({ env: process.env })
	const config: JevConfig | undefined = configResult.config
	const warningLogDir = config?.logDir ?? defaultLogDir(process.env)
	// Warnings go to the warning log only; OpenCode prints console output inside the prompt box.
	function logWarning(sessionID: string | undefined, message: string): void {
		void appendWarningLog(warningLogDir, sessionID, new Date().toISOString(), message).catch(() => undefined)
	}
	if (config === undefined) {
		logWarning(undefined, `remote decisions disabled: ${configResult.unavailableReason}`)
	}
	const jev: JevClient | undefined = config !== undefined ? createJevClient(config) : undefined

	const sessions = new Map<string, SessionRuntime>()
	const childSessions = new Map<string, boolean>()
	const warned = new Map<string, Set<string>>()

	function runtime(sessionID: string): SessionRuntime {
		let entry = sessions.get(sessionID)
		if (entry === undefined) {
			entry = {
				task: undefined,
				approvedActions: [],
				busy: false,
				idlePending: false,
				off: false,
				demo: false,
				demoEvents: [],
				gateActive: false,
			}
			sessions.set(sessionID, entry)
		}
		return entry
	}

	function warnOnce(sessionID: string, key: string, message: string): void {
		let keys = warned.get(sessionID)
		if (keys === undefined) {
			keys = new Set()
			warned.set(sessionID, keys)
		}
		if (keys.has(key)) return
		keys.add(key)
		logWarning(sessionID, message)
	}

	function logDecision(sessionID: string, entry: Omit<DecisionLogEntry, "timestamp">): void {
		if (config === undefined) return
		void appendDecisionLog(config.logDir, sessionID, { timestamp: new Date().toISOString(), ...entry }).catch(
			() => undefined,
		)
	}

	/** Demo mode: remember one triggered decision point for the task summary. */
	function recordDemo(entry: SessionRuntime, line: string | undefined): void {
		if (line === undefined || !entry.demo) return
		entry.demoEvents.push(line)
	}

	/** Demo mode: append the collected decision points after a task settles. */
	async function flushDemo(sessionID: string, entry: SessionRuntime): Promise<void> {
		if (!entry.demo || entry.demoEvents.length === 0) return
		const lines = entry.demoEvents
		entry.demoEvents = []
		await notify(sessionID, formatDemoSummary(lines))
	}

	/** Subagent sessions are not governed; they inherit the parent's routing. */
	async function isChildSession(sessionID: string): Promise<boolean> {
		const cached = childSessions.get(sessionID)
		if (cached !== undefined) return cached
		const info = await resultData<{ parentID?: string }>(client.session.get({ path: { id: sessionID } }))
		if (info === undefined) return false
		const child = info.parentID !== undefined
		childSessions.set(sessionID, child)
		return child
	}

	async function gitDiffStat(): Promise<string | undefined> {
		try {
			const { stdout } = await execFileAsync("git", ["diff", "--stat"], {
				cwd: directory,
				timeout: 3000,
				maxBuffer: 1024 * 1024,
			})
			return stdout.trim() || undefined
		} catch {
			return undefined
		}
	}

	/** Tool evidence for the latest run (everything after the last user message). */
	async function latestRunEvidence(sessionID: string): Promise<
		| {
				assistantCount: number
				lastAssistantError: boolean
				evidence: EvidenceContextMessage[]
				assistantText: string
				finalAssistantText: string
				currentModelRef: string | undefined
		  }
		| undefined
	> {
		const messages = await resultData<Array<{ info: Message; parts: Part[] }>>(
			client.session.messages({ path: { id: sessionID } }),
		)
		if (messages === undefined) return undefined

		const ordered = [...messages].sort((a, b) => a.info.time.created - b.info.time.created)
		let start = 0
		for (let index = ordered.length - 1; index >= 0; index -= 1) {
			if (ordered[index]?.info.role === "user") {
				start = index + 1
				break
			}
		}
		const run = ordered.slice(start)

		const evidence: EvidenceContextMessage[] = []
		let assistantCount = 0
		let lastAssistantError = false
		let assistantText = ""
		let finalAssistantText = ""
		let currentModelRef: string | undefined
		for (const item of run) {
			if (item.info.role !== "assistant") continue
			assistantCount += 1
			lastAssistantError = item.info.error !== undefined
			const info = item.info as { providerID?: unknown; modelID?: unknown }
			if (typeof info.providerID === "string" && typeof info.modelID === "string") {
				currentModelRef = `${info.providerID}:${info.modelID}`
			}
			let itemText = ""
			for (const part of item.parts) {
				if (part.type === "text" && typeof part.text === "string") {
					assistantText += `${part.text}\n`
					itemText += `${part.text}\n`
				}
				if (part.type !== "tool") continue
				const input = (part.state.input ?? {}) as Record<string, unknown>
				evidence.push({
					role: "assistant",
					content: [{ type: "toolCall", id: part.callID, name: part.tool, arguments: input }],
				})
				const toolState = part.state
				const completed = toolState.status === "completed"
				evidence.push({
					role: "toolResult",
					toolName: part.tool,
					toolCallId: part.callID,
					content:
						toolState.status === "completed"
							? toolState.output
							: toolState.status === "error"
								? toolState.error
								: "tool did not complete",
					isError: !completed,
				})
			}
			if (itemText.trim() !== "") finalAssistantText = itemText
		}
		return { assistantCount, lastAssistantError, evidence, assistantText, finalAssistantText, currentModelRef }
	}

	function appendSystemInstruction(output: { message: { system?: string } }, instruction: string): void {
		output.message.system =
			output.message.system !== undefined && output.message.system !== ""
				? `${output.message.system}\n\n${instruction}`
				: instruction
	}

	/** Inject access-mode and response-pace instructions (decision 2); default/normal add nothing. */
	function applyTaskInstructions(state: JevState, output: { message: { system?: string } }): void {
		const accessInstruction = accessModeInstruction(state.accessMode)
		if (accessInstruction !== undefined) appendSystemInstruction(output, accessInstruction)
		const paceInstruction = responsePaceInstruction(state.responsePace)
		if (paceInstruction !== undefined) appendSystemInstruction(output, paceInstruction)
	}

	/** Catalogue of configured models from the host, including reasoning-effort variants. */
	async function providerModels(): Promise<ModelLike[]> {
		const list = await resultData<ProviderListInfo>(client.provider.list())
		const available: ModelLike[] = []
		if (list !== undefined) {
			for (const provider of list.all) {
				for (const model of Object.values(provider.models)) {
					available.push({
						providerID: provider.id,
						id: model.id,
						...(model.variants !== undefined ? { variants: model.variants } : {}),
					})
				}
			}
		}
		return available
	}

	/**
	 * Outcome-driven corrections escalate the task's reasoning effort tier by one
	 * step (small→normal→strong), capped by OPENCODE_JEV_CORRECTION_MAX_TIER.
	 * The model stays unchanged; only its variant is raised for the correction.
	 */
	async function escalateOnCorrection(
		sessionID: string,
		state: JevState,
		currentRef: string | undefined,
	): Promise<{ state: JevState; escalated: boolean }> {
		if (config === undefined || !config.correctionEscalation) return { state, escalated: false }
		const nextTier = escalateTier(state.tier, config.correctionMaxTier)
		if (nextTier === state.tier) return { state, escalated: false }
		const available = await providerModels()
		const colon = currentRef?.indexOf(":") ?? -1
		const currentModel =
			colon > 0 && currentRef !== undefined
				? available.find((m) => m.providerID === currentRef.slice(0, colon) && m.id === currentRef.slice(colon + 1))
				: undefined
		let next = state
		const result = applyTierVariant({
			variant: config.variants[nextTier],
			model: currentModel,
			setVariant: (value) => {
				next = withEscalatedTier(state, nextTier, value)
			},
			warn: (key, message) => warnOnce(sessionID, key, message),
		})
		if (!result.applied || result.variant === undefined) return { state, escalated: false }
		return { state: next, escalated: true }
	}

	/** Continue the session with a plugin prompt using the task's reasoning effort. */
	async function injectPrompt(sessionID: string, text: string, state: JevState): Promise<boolean> {
		try {
			const result = await client.session.prompt({
				path: { id: sessionID },
				body: {
					...(state.variant !== undefined ? { variant: state.variant } : {}),
					parts: [{ type: "text", text }],
				} as any,
			})
			if (result.error !== undefined && result.error !== null) {
				logWarning(sessionID, `failed to continue the session: ${String(result.error)}`)
				return false
			}
			return true
		} catch (error) {
			logWarning(sessionID, `failed to continue the session: ${String(error)}`)
			return false
		}
	}

	/** Surface a plugin notice without asking the model to reply. */
	async function notify(sessionID: string, text: string): Promise<void> {
		const message = PLUGIN_TEXT.test(text) ? text : `[jev] ${text}`
		try {
			await client.session.prompt({
				path: { id: sessionID },
				body: { parts: [{ type: "text", text: message }], noReply: true },
			})
		} catch {
			logWarning(sessionID, text)
		}
	}

	/** `/jev stats`: aggregate this session's decision log plus live task state. */
	async function sessionStats(sessionID: string, entry: SessionRuntime): Promise<string> {
		if (config === undefined) {
			return `[jev] JEV stats: remote decisions unavailable (${configResult.unavailableReason}); no decision log is being written.`
		}
		const entries = await readDecisionLog(config.logDir, sessionID)
		const stats = summarizeDecisions(entries)
		const footer = [`session ${sessionID}`]
		if (entry.task !== undefined) {
			footer.push(
				`task ${entry.task.taskId} (access ${entry.task.accessMode}, pace ${entry.task.responsePace}, tier ${entry.task.tier}, corrections ${entry.task.correctionsUsed}/${config.maxCorrections})`,
			)
		} else {
			footer.push("no active task")
		}
		if (entry.off) footer.push("sentinel off")
		return formatDecisionStats(stats, footer.join(" | "))
	}

	/** Decision 4: judge the run that just went idle and act on the verdict. */
	async function handleIdle(sessionID: string): Promise<void> {
		const entry = runtime(sessionID)
		if (entry.off) return
		// The permission gate covers only the reply that just finished; any
		// continuation (outcome correction) runs without the access restriction.
		entry.gateActive = false
		if (entry.busy) {
			entry.idlePending = true
			return
		}
		if (entry.task === undefined && entry.demo && entry.demoEvents.length > 0) {
			await flushDemo(sessionID, entry)
			return
		}
		if (entry.task === undefined || config === undefined || jev === undefined) return

		entry.busy = true
		try {
			for (;;) {
				const state: JevState | undefined = entry.task
				if (state === undefined || entry.off) return
				const taskId: string = state.taskId

				const run = await latestRunEvidence(sessionID)
				if (run === undefined || run.assistantCount === 0 || run.lastAssistantError) {
					const sameTask = entry.task?.taskId === taskId
					if (sameTask) {
						entry.task = undefined
						await flushDemo(sessionID, entry)
					}
					return
				}

				let outcomeLog: Omit<DecisionLogEntry, "timestamp"> | undefined
				const verdict = await judgeOutcome(
					{
						taskId: state.taskId,
						originalPrompt: state.originalPrompt,
						accessMode: state.accessMode,
						correctionsUsed: state.correctionsUsed,
						contextMessages: run.evidence,
						assistantResponse: run.finalAssistantText || run.assistantText,
						approvedActions: entry.approvedActions,
					},
					{
						config,
						decide: jev.decide,
						getGitDiffStat: gitDiffStat,
						onLog: (line) => {
							logDecision(sessionID, line)
							if (line.decisionKind === "outcome") outcomeLog = line
						},
					},
				)

				// A new user prompt may have replaced the task while JEV was thinking.
				if (entry.task?.taskId !== taskId) return

				const actionConfidence = outcomeLog?.answers?.["action"]?.confidence
				const outcomeDemo = `结果校验 → ${outcomeLog?.effective ?? "no outcome decision"}${
					actionConfidence !== undefined ? `（action 置信 ${actionConfidence.toFixed(2)}）` : ""
				}`

				if (verdict.kind === "settle") {
					const settleEffect: Record<string, string> = {
						finish: "任务完成",
						low_confidence: "置信不足，直接收尾（不纠正）",
						unavailable: "JEV 不可用，直接收尾",
						invalid_answers: "返回无效答案，直接收尾",
						context_too_large: "上下文超出上限，直接收尾",
					}
					recordDemo(entry, `${outcomeDemo}：${settleEffect[verdict.reason] ?? "直接收尾"}`)
					entry.task = undefined
					await flushDemo(sessionID, entry)
					return
				}

				if (verdict.kind === "budget_exhausted") {
					logWarning(sessionID, verdict.message)
					recordDemo(entry, `${outcomeDemo}：纠正预算耗尽，停止纠正`)
					void notify(sessionID, verdict.message)
					entry.task = undefined
					await flushDemo(sessionID, entry)
					return
				}

				const counted = consumeCorrection(state)
				const escalation = await escalateOnCorrection(sessionID, counted, run.currentModelRef)
				const next = escalation.state
				entry.task = next
				if (entry.task?.taskId !== taskId) return
				recordDemo(entry, `${outcomeDemo}：注入纠正并继续（第 ${next.correctionsUsed}/${config.maxCorrections} 次）`)
				if (escalation.escalated) {
					recordDemo(
						entry,
						`模型档位 → ${next.tier}：纠正时自动升级（${state.tier} → ${next.tier}），思考强度提升为 ${next.variant ?? config.variants[next.tier]}`,
					)
				}
				const correctionPrompt = escalation.escalated
					? `${verdict.message}\nModel tier was escalated from ${state.tier} to ${next.tier} for this correction (reasoning effort: ${next.variant ?? config.variants[next.tier]}).`
					: verdict.message
				if (!(await injectPrompt(sessionID, correctionPrompt, next))) {
					entry.task = undefined
					await flushDemo(sessionID, entry)
					return
				}
				// Loop: judge the corrected run.
			}
		} catch (error) {
			logWarning(sessionID, `outcome judgment failed: ${String(error)}`)
			const hadTask = entry.task !== undefined
			if (hadTask) entry.task = undefined
			if (hadTask) await flushDemo(sessionID, entry)
		} finally {
			entry.busy = false
			if (entry.idlePending) {
				entry.idlePending = false
				void handleIdle(sessionID)
			}
		}
	}

	const hooks: Hooks = {
		// The `/jev` command is injected here; command.execute.before replaces its prompt.
		async config(cfg) {
			try {
				const commands = (cfg.command ??= {})
				if (commands["jev"] === undefined) {
					commands["jev"] = {
						description: "Show status/stats or toggle OpenCode Sentinel and demo mode for this session",
						template: "OpenCode Sentinel status.",
					}
				}
			} catch {
				// Command registration is best-effort.
			}
		},

		// ── Decisions 1 + 2: route (access mode + tier) ───────────────────────
		async "chat.message"(input, output) {
			const sessionID = input.sessionID
			const entry = runtime(sessionID)
			if (entry.off) return

			const text = textOfParts(output.parts)
			if (text === "" || HOST_COMMAND.test(text) || PLUGIN_TEXT.test(text)) return
			if (await isChildSession(sessionID)) return

			const previous = entry.task

			// A new task starts with a fresh demo transcript.
			entry.demoEvents = []

			const incoming = input.model ?? output.message.model
			const currentVariant = input.variant ?? (output.message as { variant?: string }).variant
			const state = createTaskState(text, "default", previous?.tier ?? "normal", currentVariant)
			let routeLogged = false

			if (config !== undefined && jev !== undefined) {
				const decision = await decideRoute(jev.decide, config, text, previous?.tier ?? "normal")
				state.accessMode = decision.accessMode
				state.responsePace = decision.responsePace
				state.tier = decision.tier
				logDecision(sessionID, {
					decisionKind: "route",
					taskId: state.taskId,
					questions: ["access_mode", "response_pace", "tier"],
					effective: `${decision.accessMode}, ${decision.switchTier ? decision.tier : `${decision.tier} (kept current effort)`}, ${decision.responsePace}`,
					...(decision.errorReason !== undefined ? { error: decision.errorReason } : {}),
					...(decision.latencyMs !== undefined ? { latencyMs: decision.latencyMs } : {}),
					...(decision.usage !== undefined ? { usage: decision.usage } : {}),
				})
				routeLogged = true
				for (const note of decision.degradations) warnOnce(sessionID, note, note)

				if (decision.errorReason !== undefined) {
					recordDemo(entry, `权限门 → default（JEV 不可用：${decision.errorReason}，降级）：可读可写（默认）`)
					recordDemo(entry, `偏好门 → normal（JEV 不可用：${decision.errorReason}，降级）：正常节奏`)
					recordDemo(entry, "模型档位 → 保持当前模型与思考强度（JEV 不可用，降级）")
				} else {
					const accessDegraded = decision.degradations.some((note) => note.startsWith("access_mode"))
					const paceDegraded = decision.degradations.some((note) => note.startsWith("response_pace"))
					const tierDegraded = decision.degradations.some((note) => note.startsWith("tier"))
					const accessEffect =
						decision.accessMode === "default"
							? "可读可写（默认）"
							: decision.accessMode === "read_only"
								? "仅允许读取，禁止修改"
								: "仅允许写入，禁止读取"
					recordDemo(
						entry,
						`权限门 → ${decision.accessMode}${formatConfidence(decision.accessConfidence)}${
							accessDegraded ? "，置信不足降级为 default" : ""
						}：${accessEffect}`,
					)
					const paceEffect =
						decision.responsePace === "normal"
							? "正常节奏"
							: decision.responsePace === "urgent"
								? "急切：优先给最快可用的简洁回答"
								: "不着急：完整细致、充分验证"
					recordDemo(
						entry,
						`偏好门 → ${decision.responsePace}${formatConfidence(decision.paceConfidence)}${
							paceDegraded ? "，置信不足降级为 normal" : ""
						}：${paceEffect}`,
					)

					if (decision.switchTier) {
						const targetVariant = config.variants[decision.tier]
						const available = await providerModels()
						const currentModel =
							incoming === undefined
								? undefined
								: available.find((model) => model.providerID === incoming.providerID && model.id === incoming.modelID)
						const result = applyTierVariant({
							variant: targetVariant,
							model: currentModel,
							setVariant: (variant) => {
								;(output.message as { variant?: string }).variant = variant
							},
							warn: (key, message) => warnOnce(sessionID, key, message),
						})
						if (result.applied && result.variant !== undefined) {
							state.variant = result.variant
							const effortAction =
								currentVariant === result.variant
									? `保持当前思考强度 ${result.variant}`
									: `切换为思考强度 ${result.variant}`
							recordDemo(
								entry,
								`模型档位 → ${decision.tier}${formatConfidence(decision.tierConfidence)}：${effortAction}`,
							)
						} else {
							recordDemo(
								entry,
								`模型档位 → ${decision.tier}${formatConfidence(decision.tierConfidence)}：未应用思考强度 ${targetVariant}（${describeSkipReason(result.skippedReason)}），保持当前思考强度`,
							)
						}
					} else {
						recordDemo(
							entry,
							`模型档位 → 保持当前思考强度（JEV 建议 ${decision.tier}${formatConfidence(decision.tierConfidence)}${
								tierDegraded ? "，置信不足" : ""
							}）`,
						)
					}
				}
			}

			if (!routeLogged) {
				logDecision(sessionID, {
					decisionKind: "route",
					taskId: state.taskId,
					questions: ["access_mode", "response_pace", "tier"],
					effective: "default, keep current reasoning effort (remote decisions unavailable)",
				})
			}

			entry.task = state
			entry.approvedActions = []
			entry.gateActive = true

			applyTaskInstructions(state, output)
		},

		// Apply the task's reasoning-effort variant to the actual model request.
		// OpenCode does not derive chat.params.options from output.message.variant,
		// so the variant's option fragment must be merged here.
		async "chat.params"(input, output) {
			const entry = sessions.get(input.sessionID)
			if (entry === undefined || entry.off || entry.task?.variant === undefined) return
			const variant = entry.task.variant
			const variants = (input.model as { variants?: Record<string, Record<string, unknown>> }).variants
			if (variants === undefined) {
				output.options.reasoningEffort = variant
				return
			}
			const fragment = variants[variant]
			if (fragment === undefined) return
			Object.assign(output.options, fragment)
		},

		// ── Decision 3a: defensive status hook (not invoked on 1.19.x) ───────
		async "permission.ask"(input, output) {
			const entry = sessions.get(input.sessionID)
			if (entry === undefined || entry.off || entry.task === undefined) return
			const state = entry.task
			const tool = permissionTool(input)
			const command = permissionCommand(input)

			if (SHELL_TOOLS.has(tool) && command !== undefined && isHardDenied(command)) {
				output.status = "deny"
				return
			}
			if (state.accessMode === "default" || !entry.gateActive) return
			const gate = evaluateAccessGate(
				{ toolName: tool, input: command !== undefined ? { command } : {} },
				state.accessMode,
			)
			if (gate.decision === "block") output.status = "deny"
		},

		// ── Decision 3b: hard denies, permission gate, JEV adjudication ───────
		async "tool.execute.before"(input, output) {
			const entry = runtime(input.sessionID)
			if (entry.off) return
			const state = entry.task
			if (state === undefined) return

			const args = (output.args ?? {}) as Record<string, unknown>
			const command = typeof args["command"] === "string" ? args["command"] : undefined

			// Hard-deny patterns always run before the permission gate.
			if (SHELL_TOOLS.has(input.tool) && command !== undefined && isHardDenied(command)) {
				logDecision(input.sessionID, {
					decisionKind: "permission",
					taskId: state.taskId,
					questions: ["action"],
					effective: "block (hard_deny)",
				})
				recordDemo(entry, `工具权限 → ${input.tool}：block (hard_deny)，危险命令本地硬拒绝`)
				throw new Error(
					`JEV: command matches a hard-deny pattern and will not execute: ${command.slice(0, 200)}`,
				)
			}

			const gate = entry.gateActive
				? evaluateAccessGate({ toolName: input.tool, input: args }, state.accessMode)
				: ({ decision: "pass" } as const)
			if (gate.decision === "block") {
				logDecision(input.sessionID, {
					decisionKind: "permission",
					taskId: state.taskId,
					questions: ["action"],
					effective: "block (permission_gate)",
				})
				const gateEffect = state.accessMode === "read_only" ? "只读权限门拦截" : "只写权限门拦截"
				recordDemo(entry, `工具权限 → ${input.tool}：block (permission_gate)，${gateEffect}`)
				const guidance =
					state.accessMode === "read_only"
						? "Do not edit or write files in this read-only task. Deliver the requested analysis, explanation or plan as text."
						: "Do not read existing files in this write-only task. Create or write the requested output directly."
				throw new Error(`${gate.reason ?? "JEV: blocked by the task permission gate"}. ${guidance}`)
			}
			if (gate.decision === "allow") return

			if (LOCAL_ALLOW_TOOLS.has(input.tool)) return

			let permissionLog: Omit<DecisionLogEntry, "timestamp"> | undefined
			const verdict = await adjudicate(
				{ toolName: input.tool, input: args },
				{
					taskId: state.taskId,
					accessMode: state.accessMode,
					originalPrompt: state.originalPrompt,
					approvedActions: entry.approvedActions,
				},
				{
					permissionConfidence: config?.permissionConfidence ?? 0.9,
					secretLiterals: config !== undefined ? [config.apiKey] : [],
					decide: jev?.decide,
					taskApprovedExact: new Set(),
					taskApprovedTools: new Set(),
					onLog: (line) => {
						logDecision(input.sessionID, line)
						if (line.decisionKind === "permission") permissionLog = line
					},
				},
			)
			const permissionEffective =
				permissionLog?.effective ?? (verdict.block ? "block" : verdict.ask ? "ask (human)" : "allow")
			const permissionConfidence = permissionLog?.answers?.["action"]?.confidence
			const permissionEffect = permissionEffective.startsWith("block")
				? "拦截"
				: permissionEffective.startsWith("ask")
					? "未自动放行，交由 OpenCode 权限处理"
					: "放行执行"
			recordDemo(
				entry,
				`工具权限 → ${input.tool}：${permissionEffective}${
					permissionConfidence !== undefined ? `（置信 ${permissionConfidence.toFixed(2)}）` : ""
				}，${permissionEffect}`,
			)

			if (verdict.block) {
				throw new Error(verdict.reason ?? "Blocked by JEV")
			}
			// `ask` falls through: the tool's own permission request prompts the user.
			const summary = `${input.tool} ${JSON.stringify(args)}`.slice(0, 200)
			if (!entry.approvedActions.includes(summary)) {
				entry.approvedActions.push(summary)
				if (entry.approvedActions.length > 20) entry.approvedActions.shift()
			}
		},

		// Keep UI-only demo notices out of the LLM context so the model cannot
		// imitate them and print duplicate demo blocks in later replies. Also
		// clear task instructions stored on earlier user messages: OpenCode
		// includes every user message's `system` field in later requests, which
		// would otherwise make an old read_only / write_only / pace instruction
		// leak into new tasks.
		async "experimental.chat.messages.transform"(_input, output) {
			const messages = output.messages.filter((message) => {
				if (message.info.role !== "user") return true
				const text = message.parts
					.filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
					.map((part) => part.text)
					.join("\n")
					.trim()
				return !DEMO_NOTICE_TEXT.test(text)
			})
			let lastUserIndex = -1
			for (let index = 0; index < messages.length; index++) {
				const message = messages[index]
				if (message !== undefined && message.info.role === "user") lastUserIndex = index
			}
			for (let index = 0; index < messages.length; index++) {
				const message = messages[index]
				if (message !== undefined && message.info.role === "user" && index !== lastUserIndex) {
					message.info.system = undefined
				}
			}
			output.messages.splice(0, output.messages.length, ...messages)
		},

		// ── Decision 4: settle boundary ───────────────────────────────────────
		async event({ event }) {
			if (event.type !== "session.idle") return
			if (!sessions.has(event.properties.sessionID)) return
			await handleIdle(event.properties.sessionID)
		},

		// ── /jev command body ─────────────────────────────────────────────────
		async "command.execute.before"(input, output) {
			if (input.command !== "jev") return
			const entry = runtime(input.sessionID)
			const argument = (input.arguments ?? "").trim().toLowerCase()

			let status: string
			if (argument === "off") {
				entry.off = true
				entry.task = undefined
				entry.approvedActions = []
				entry.demoEvents = []
				entry.gateActive = false
				status = "[jev] JEV: disabled for this session. Run /jev on to re-enable."
			} else if (argument === "on") {
				entry.off = false
				status = "[jev] JEV: enabled for this session."
			} else if (argument === "demo" || argument === "demo on" || argument === "demo off") {
				const enable = argument === "demo" ? !entry.demo : argument === "demo on"
				entry.demo = enable
				entry.demoEvents = []
				status = enable
					? "[jev] JEV demo mode: on. After each task settles, a [jev demo] block lists the decision points it triggered. Run /jev demo off to disable."
					: "[jev] JEV demo mode: off."
			} else if (argument === "stats") {
				status = await sessionStats(input.sessionID, entry)
			} else if (entry.task !== undefined) {
				const maxCorrections = config?.maxCorrections ?? MAX_CORRECTIONS_HARD_CAP
				status = `[jev] JEV: task ${entry.task.taskId} | access ${entry.task.accessMode} | pace ${entry.task.responsePace} | tier ${entry.task.tier} | corrections ${entry.task.correctionsUsed}/${maxCorrections}${entry.off ? " | sentinel off" : ""}${entry.demo ? " | demo on" : ""}${config === undefined ? " | remote decisions unavailable" : ""}`
			} else if (config === undefined) {
				status = `[jev] JEV: remote decisions unavailable (${configResult.unavailableReason}).`
			} else {
				status = `[jev] JEV: idle; no task state for this session.${entry.off ? " OpenCode Sentinel is off." : ""}${entry.demo ? " Demo mode is on." : ""}`
			}

			// OpenCode 1.19.x passes `{ parts: nt }` as output, then sends the original
			// `nt` array: the array must be mutated in place (reassignment is ignored).
			output.parts.splice(
				0,
				output.parts.length,
				asTextPart(status),
				asTextPart("Reply with the [jev] line(s) above verbatim. Do not call any tools."),
			)
		},
	}

	return hooks
}

export default OpenCodeSentinel
