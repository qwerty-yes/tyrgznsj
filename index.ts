/**
 * OpenCode Sentinel: JEV decision points for OpenCode (V1 plugin API, OpenCode 1.19.x).
 *
 * Seven decision points, mapped onto OpenCode's V1 plugin hooks:
 *   1. route       — chat.message: plan_strategy + model tier, by rewriting
 *                    `output.message.model` for this run (no session-wide switch)
 *   2. plan phase  — chat.message: read-only instruction in `message.system` +
 *                    `message.tools`; enforced by tool.execute.before
 *   3. permission  — tool.execute.before: phase gate, hard denies, JEV verdicts
 *                    (JEV `ask` falls through to OpenCode's native prompt)
 *   4. outcome     — event `session.idle`: judge the finished run, then inject
 *                    a bounded correction and continue the same session
 *   5. task switch — chat.message: with an active task, decide whether the new
 *                    message continues it (keeping phase/plan/budget), replaces
 *                    it, or cancels it
 *   6. tool review — tool.execute.after: failed/suspicious tool output gets a
 *                    JEV next-step hint appended in the same run
 *   7. compaction  — experimental.session.compacting: append a governance
 *                    checkpoint so task state, plan and budget survive compaction
 *
 * State lives in memory per session (the V1 plugin API has no storage hook).
 * The `/jev` command is registered through the config hook.
 */

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { Hooks, Plugin, PluginInput } from "@opencode-ai/plugin"
import type { Message, Part, Permission as OpenCodePermission } from "@opencode-ai/sdk"
import { createJevClient, type JevClient } from "./src/client.ts"
import { buildCompactionCheckpoint } from "./src/compaction.ts"
import { defaultLogDir, loadConfig, MAX_CORRECTIONS_HARD_CAP, type JevConfig } from "./src/config.ts"
import { describeSkipReason, formatConfidence, formatDemoSummary } from "./src/demo.ts"
import type { EvidenceContextMessage } from "./src/evidence.ts"
import { appendDecisionLog, appendWarningLog, readDecisionLog, type DecisionLogEntry } from "./src/log.ts"
import { judgeOutcome } from "./src/outcome.ts"
import { adjudicate, BUILTIN_READ_TOOLS, isHardDenied, isSafeCommand } from "./src/permission.ts"
import {
	applyTierSwitch,
	decideRoute,
	executionInstruction,
	hasPlanEvidence,
	planInstruction,
	planNudgeMessage,
	planPhaseTools,
	SHELL_TOOLS,
	type ModelLike,
} from "./src/route.ts"
import { formatDecisionStats, summarizeDecisions } from "./src/stats.ts"
import {
	consumeCorrection,
	continueTaskState,
	createTaskState,
	escalateTier,
	toExecutingPhase,
	toPlanOnlyPhase,
	toPlanPhase,
	withEscalatedTier,
	withPlanExcerpt,
	type JevState,
} from "./src/state.ts"
import { decideTaskSwitch } from "./src/switch.ts"
import {
	decideToolReview,
	MAX_TOOL_REVIEWS_PER_RUN,
	sanitizeToolOutput,
	toolExitCode,
	toolResultNeedsReview,
	toolReviewGuidance,
} from "./src/toolReview.ts"

const execFileAsync = promisify(execFile)
/** Prompts the plugin injects itself; they must never be routed as new tasks. */
const PLUGIN_TEXT = /^\[jev\b/i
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
	modalities?: { input?: readonly string[] }
	limit?: { context?: number }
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
	/** Tool call ids already reviewed in this user turn (dedupe hook retries). */
	reviewedToolCalls: Set<string>
	/** JEV tool-review requests made in this user turn (bounded per run). */
	toolReviewCount: number
	/** `tool:choice` summaries of non-continue reviews in this user turn. */
	toolReviews: string[]
	/** Demo mode: append the decision points triggered by a task after it settles. */
	demo: boolean
	/** Human-readable demo lines collected for the current task. */
	demoEvents: string[]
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

function partsRequireImage(parts: readonly Part[]): boolean {
	for (const part of parts) {
		if (part.type === "file" && typeof part.mime === "string" && part.mime.startsWith("image/")) return true
	}
	return false
}

function asTextPart(text: string): Part {
	return { type: "text", text } as unknown as Part
}

/** Parse the stored `${provider}:${modelId}` back into a prompt model ref. */
function modelRefOf(state: JevState): { providerID: string; modelID: string } | undefined {
	const ref = state.lastSetModelId
	if (ref === undefined) return undefined
	const colon = ref.indexOf(":")
	if (colon <= 0 || colon === ref.length - 1) return undefined
	return { providerID: ref.slice(0, colon), modelID: ref.slice(colon + 1) }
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
				reviewedToolCalls: new Set(),
				toolReviewCount: 0,
				toolReviews: [],
				demo: false,
				demoEvents: [],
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

	/** Tool map for the read-only plan phases (best effort; inert on 1.19.x). */
	async function planToolMap(): Promise<Record<string, boolean> | undefined> {
		const ids = await resultData<string[]>(client.tool.ids())
		if (ids === undefined) return undefined
		const keep = new Set(planPhaseTools(ids))
		const map: Record<string, boolean> = {}
		for (const id of ids) map[id] = keep.has(id)
		return map
	}

	/** Inject the read-only plan instruction (decision 2) for planning phases. */
	async function applyPlanInstructions(
		state: JevState,
		output: { message: { system?: string; tools?: Record<string, boolean> } },
	): Promise<void> {
		if (state.phase !== "planning" && state.phase !== "plan_only") return
		const instruction = planInstruction(state.phase === "plan_only" ? "plan_only" : "plan_then_execute")
		output.message.system =
			output.message.system !== undefined && output.message.system !== ""
				? `${output.message.system}\n\n${instruction}`
				: instruction
		// Informational on 1.19.x; enforcement is tool.execute.before.
		const tools = await planToolMap()
		if (tools !== undefined) output.message.tools = tools
	}

	/** Catalogue of configured models plus connected providers, from the host. */
	async function providerModels(): Promise<{ available: ModelLike[]; connected: Set<string> }> {
		const list = await resultData<ProviderListInfo>(client.provider.list())
		const available: ModelLike[] = []
		const connected = new Set(list?.connected ?? [])
		if (list !== undefined) {
			for (const provider of list.all) {
				for (const model of Object.values(provider.models)) {
					available.push({
						providerID: provider.id,
						id: model.id,
						capabilities: { input: model.modalities?.input ?? ["text"] },
						limit: { context: model.limit?.context },
					})
				}
			}
		}
		return { available, connected }
	}

	/**
	 * Outcome-driven corrections escalate the task's model tier by one step
	 * (small→normal→strong), capped by OPENCODE_JEV_CORRECTION_MAX_TIER and
	 * respecting manual-override / catalogue / auth guards.
	 */
	async function escalateOnCorrection(
		sessionID: string,
		state: JevState,
		currentRef: string | undefined,
	): Promise<{ state: JevState; escalated: boolean }> {
		if (config === undefined || !config.correctionEscalation) return { state, escalated: false }
		const nextTier = escalateTier(state.tier, config.correctionMaxTier)
		if (nextTier === state.tier) return { state, escalated: false }
		const { available, connected } = await providerModels()
		const result = await applyTierSwitch({
			targetRef: config.models[nextTier],
			currentRef: currentRef ?? state.lastSetModelId,
			lastSetModelId: state.lastSetModelId,
			available,
			setModel: async (model) => connected.has(model.providerID),
			warn: (key, message) => warnOnce(sessionID, key, message),
		})
		if (!result.switched || result.modelRef === undefined) return { state, escalated: false }
		return { state: withEscalatedTier(state, nextTier, result.modelRef), escalated: true }
	}

	/** Continue the session with a plugin prompt, on the task's routed model. */
	async function injectPrompt(sessionID: string, text: string, state: JevState): Promise<boolean> {
		const model = modelRefOf(state)
		try {
			const result = await client.session.prompt({
				path: { id: sessionID },
				body: {
					...(model !== undefined ? { model } : {}),
					parts: [{ type: "text", text }],
				},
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
				`task ${entry.task.taskId} (phase ${entry.task.phase}, tier ${entry.task.tier}, corrections ${entry.task.correctionsUsed}/${config.maxCorrections})`,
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

				// Planning self-healing: a planning run that delivered no plan
				// (e.g. it tried to write, got blocked, and gave up) is nudged back
				// onto the read-only plan instruction before the outcome judge runs.
				if (state.phase === "planning" && !hasPlanEvidence(run.assistantText)) {
					if (state.correctionsUsed < config.maxCorrections) {
						const next = consumeCorrection(state)
						entry.task = next
						logDecision(sessionID, {
							decisionKind: "outcome",
							taskId,
							correctionPhase: "planning",
							questions: ["action"],
							effective: "correction (plan missing)",
						})
						recordDemo(
							entry,
							`结果校验 → correction (plan missing)：规划未交付，注入纠正并继续（第 ${next.correctionsUsed}/${config.maxCorrections} 次）`,
						)
						const nudge = planNudgeMessage(taskId, next.correctionsUsed, config.maxCorrections)
						if (!(await injectPrompt(sessionID, nudge, next))) {
							entry.task = undefined
							await flushDemo(sessionID, entry)
							return
						}
						// The nudged run has finished; judge the new run.
						continue
					}
					logWarning(sessionID, "plan was not delivered and corrections budget is exhausted")
					logDecision(sessionID, {
						decisionKind: "outcome",
						taskId,
						correctionPhase: "planning",
						questions: ["action"],
						effective: "settle (corrections budget exhausted)",
					})
					recordDemo(
						entry,
						"结果校验 → settle (corrections budget exhausted)：规划未交付，纠正预算耗尽",
					)
					void notify(
						sessionID,
						`Plan was not delivered and the corrections budget is exhausted (${state.correctionsUsed}/${config.maxCorrections}); execution did not start.`,
					)
					entry.task = undefined
					await flushDemo(sessionID, entry)
					return
				}

				let outcomeLog: Omit<DecisionLogEntry, "timestamp"> | undefined
				const verdict = await judgeOutcome(
					{
						taskId: state.taskId,
						originalPrompt: state.originalPrompt,
						phase: state.phase,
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
					if (state.phase === "planning" && verdict.reason === "finish") {
						if (config.planAutoExecute) {
							recordDemo(entry, `${outcomeDemo}：计划通过，自动转入执行阶段`)
							const next = toExecutingPhase(withPlanExcerpt(state, run.assistantText))
							entry.task = next
							if (!(await injectPrompt(sessionID, executionInstruction(), next))) {
								entry.task = undefined
								await flushDemo(sessionID, entry)
								return
							}
							// The injected run has finished; judge the execution next.
							continue
						}
						recordDemo(entry, `${outcomeDemo}：计划已交付（自动执行已关闭）`)
						logWarning(sessionID, "plan delivered; OPENCODE_JEV_PLAN_AUTO_EXECUTE=false, not executing")
						void notify(sessionID, "Plan delivered; auto-execution is disabled (OPENCODE_JEV_PLAN_AUTO_EXECUTE=false).")
						entry.task = undefined
						await flushDemo(sessionID, entry)
						return
					}
					if (state.phase === "planning") {
						const why: Record<string, string> = {
							low_confidence: "the plan was not accepted with sufficient confidence",
							unavailable: "the outcome judge was unavailable",
							invalid_answers: "the outcome judge returned invalid answers",
							context_too_large: "the decision context was too large to validate the plan",
						}
						recordDemo(entry, `${outcomeDemo}：计划未通过，执行未开始`)
						void notify(
							sessionID,
							`Plan was not accepted (${why[verdict.reason] ?? verdict.reason}); execution did not start.`,
						)
					} else {
						const settleEffect: Record<string, string> = {
							finish: "任务完成",
							low_confidence: "置信不足，直接收尾（不纠正）",
							unavailable: "JEV 不可用，直接收尾",
							invalid_answers: "返回无效答案，直接收尾",
							context_too_large: "上下文超出上限，直接收尾",
						}
						recordDemo(entry, `${outcomeDemo}：${settleEffect[verdict.reason] ?? "直接收尾"}`)
					}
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
						`模型档位 → ${next.tier}：纠正时自动升级（${state.tier} → ${next.tier}），切换为 ${next.lastSetModelId ?? config.models[next.tier]}`,
					)
				}
				const correctionPrompt = escalation.escalated
					? `${verdict.message}\nModel tier was escalated from ${state.tier} to ${next.tier} for this correction.`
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

		// ── Decisions 1 + 2 + 5: route, tier, read-only plan phase, task switch ──
		async "chat.message"(input, output) {
			const sessionID = input.sessionID
			const entry = runtime(sessionID)
			if (entry.off) return

			const text = textOfParts(output.parts)
			if (text === "" || HOST_COMMAND.test(text) || PLUGIN_TEXT.test(text)) return
			if (await isChildSession(sessionID)) return

			// A new user turn starts a fresh tool-review budget.
			entry.reviewedToolCalls.clear()
			entry.toolReviewCount = 0
			entry.toolReviews = []

			const previous = entry.task
			let pendingSwitchDemo: string | undefined
			if (previous !== undefined && config !== undefined && jev !== undefined) {
				const relation = await decideTaskSwitch(
					jev.decide,
					config,
					{
						taskId: previous.taskId,
						phase: previous.phase,
						originalPrompt: previous.originalPrompt,
						correctionsUsed: previous.correctionsUsed,
					},
					text,
				)
				logDecision(sessionID, {
					decisionKind: "switch",
					taskId: previous.taskId,
					questions: ["task_relation"],
					effective:
						relation.degradedReason !== undefined
							? `${relation.relation} (degraded: ${relation.degradedReason})`
							: relation.relation,
					...(relation.degradedReason === undefined && relation.confidence !== undefined
						? {
								answers: {
									task_relation: { type: "choice", value: relation.relation, confidence: relation.confidence },
								},
							}
						: {}),
					...(relation.errorReason !== undefined ? { error: relation.errorReason } : {}),
					...(relation.latencyMs !== undefined ? { latencyMs: relation.latencyMs } : {}),
					...(relation.usage !== undefined ? { usage: relation.usage } : {}),
				})
				const relationText =
					relation.degradedReason !== undefined
						? `new_task（降级：${relation.degradedReason}）`
						: `${relation.relation}${formatConfidence(relation.confidence)}`

				// A concurrent idle settlement may have cleared or replaced the task.
				if (entry.task?.taskId === previous.taskId && relation.degradedReason === undefined) {
					if (relation.relation === "cancel_task") {
						recordDemo(entry, `任务切换 → ${relationText}：取消当前任务`)
						entry.task = undefined
						entry.approvedActions = []
						return
					}
					if (relation.relation === "continue_task") {
						recordDemo(entry, `任务切换 → ${relationText}：续接当前任务，保留阶段/计划/纠正预算`)
						const continued = continueTaskState(previous, text)
						if (continued.lastSetModelId !== undefined) {
							const { available, connected } = await providerModels()
							const incoming = input.model ?? output.message.model
							const currentRef =
								incoming !== undefined ? `${incoming.providerID}:${incoming.modelID}` : undefined
							const restored = await applyTierSwitch({
								targetRef: config.models[continued.tier],
								currentRef,
								lastSetModelId: continued.lastSetModelId,
								available,
								requiresImage: partsRequireImage(output.parts),
								setModel: async (model) => {
									if (!connected.has(model.providerID)) return false
									output.message.model = { providerID: model.providerID, modelID: model.id }
									return true
								},
								warn: (key, message) => warnOnce(sessionID, key, message),
							})
							if (restored.switched && restored.modelRef !== undefined) {
								continued.lastSetModelId = restored.modelRef
								recordDemo(entry, `模型档位 → ${continued.tier}：续接时恢复模型 ${restored.modelRef}`)
							}
						}
						entry.task = continued
						await applyPlanInstructions(continued, output)
						return
					}
				}
				pendingSwitchDemo = `任务切换 → ${relationText}：按新任务处理`
			}

			// A new task starts with a fresh demo transcript.
			entry.demoEvents = []
			recordDemo(entry, pendingSwitchDemo)

			let state = createTaskState(text, previous?.tier ?? "normal", previous?.lastSetModelId)
			let routeLogged = false

			if (config !== undefined && jev !== undefined) {
				const decision = await decideRoute(jev.decide, config, text, previous?.tier ?? "normal")
				state.tier = decision.tier
				state.lastSetModelId = previous?.lastSetModelId
				logDecision(sessionID, {
					decisionKind: "route",
					taskId: state.taskId,
					questions: ["plan_strategy", "tier"],
					effective: `${decision.planStrategy}, ${decision.switchTier ? decision.tier : `${decision.tier} (kept current model)`}`,
					...(decision.errorReason !== undefined ? { error: decision.errorReason } : {}),
					...(decision.latencyMs !== undefined ? { latencyMs: decision.latencyMs } : {}),
					...(decision.usage !== undefined ? { usage: decision.usage } : {}),
				})
				routeLogged = true
				for (const note of decision.degradations) warnOnce(sessionID, note, note)

				if (decision.errorReason !== undefined) {
					recordDemo(entry, `规划策略 → direct（JEV 不可用：${decision.errorReason}，降级）：直接执行`)
					recordDemo(entry, "模型档位 → 保持当前模型（JEV 不可用，降级）")
				} else {
					const planDegraded = decision.degradations.some((note) => note.startsWith("plan_strategy"))
					const tierDegraded = decision.degradations.some((note) => note.startsWith("tier"))
					const planEffect =
						decision.planStrategy === "direct"
							? "直接执行"
							: decision.planStrategy === "plan_only"
								? "进入只读计划阶段（禁止修改）"
								: "先只读规划，通过后自动执行"
					recordDemo(
						entry,
						`规划策略 → ${decision.planStrategy}${formatConfidence(decision.planConfidence)}${
							planDegraded ? "，置信不足降级为 direct" : ""
						}：${planEffect}`,
					)

					if (decision.switchTier) {
						const { available, connected } = await providerModels()
						const incoming = input.model ?? output.message.model
						const currentRef = incoming !== undefined ? `${incoming.providerID}:${incoming.modelID}` : undefined
						const result = await applyTierSwitch({
							targetRef: config.models[decision.tier],
							currentRef,
							lastSetModelId: previous?.lastSetModelId,
							available,
							requiresImage: partsRequireImage(output.parts),
							setModel: async (model) => {
								if (!connected.has(model.providerID)) return false
								output.message.model = { providerID: model.providerID, modelID: model.id }
								return true
							},
							warn: (key, message) => warnOnce(sessionID, key, message),
						})
						if (result.switched && result.modelRef !== undefined) {
							state.lastSetModelId = result.modelRef
							const modelAction = currentRef === result.modelRef ? `保持 ${result.modelRef}` : `切换到 ${result.modelRef}`
							recordDemo(
								entry,
								`模型档位 → ${decision.tier}${formatConfidence(decision.tierConfidence)}：${modelAction}`,
							)
						} else {
							recordDemo(
								entry,
								`模型档位 → ${decision.tier}${formatConfidence(decision.tierConfidence)}：未切换（${describeSkipReason(result.skippedReason)}），保持当前模型`,
							)
						}
					} else {
						recordDemo(
							entry,
							`模型档位 → 保持当前模型（JEV 建议 ${decision.tier}${formatConfidence(decision.tierConfidence)}${
								tierDegraded ? "，置信不足" : ""
							}）`,
						)
					}

					if (decision.planStrategy !== "direct") {
						state = toPlanPhase(state, decision.planStrategy)
					}
				}
			}

			if (!routeLogged) {
				logDecision(sessionID, {
					decisionKind: "route",
					taskId: state.taskId,
					questions: ["plan_strategy", "tier"],
					effective: "direct, keep current model (remote decisions unavailable)",
				})
			}

			entry.task = state
			entry.approvedActions = []

			await applyPlanInstructions(state, output)
		},

		// ── Decision 3a: defensive status hook (not invoked on 1.19.x) ───────
		async "permission.ask"(input, output) {
			const entry = sessions.get(input.sessionID)
			if (entry === undefined || entry.off || entry.task === undefined) return
			const state = entry.task
			const tool = permissionTool(input)
			const command = permissionCommand(input)

			if (state.phase === "planning" || state.phase === "plan_only") {
				if (SHELL_TOOLS.has(tool)) {
					if (command !== undefined && isSafeCommand(command)) return
					output.status = "deny"
					return
				}
				if (!planPhaseTools([tool]).includes(tool)) output.status = "deny"
				return
			}
			if (SHELL_TOOLS.has(tool) && command !== undefined && isHardDenied(command)) {
				output.status = "deny"
			}
		},

		// ── Decision 3b: phase gate, hard denies, JEV adjudication ───────────
		async "tool.execute.before"(input, output) {
			const entry = runtime(input.sessionID)
			if (entry.off) return
			const state = entry.task
			if (state === undefined) return

			const args = (output.args ?? {}) as Record<string, unknown>
			const command = typeof args["command"] === "string" ? args["command"] : undefined
			const planPhase = state.phase === "planning" || state.phase === "plan_only"

			if (planPhase) {
				const guidance =
					state.phase === "plan_only"
						? "Do not edit or write files in this plan-only phase. Deliver the requested plan or analysis as text."
						: 'Do not edit or write files. Reply with your numbered plan as text starting with "Plan:" - edit/write tools unlock after the plan is accepted.'
				if (SHELL_TOOLS.has(input.tool)) {
					if (command !== undefined && isSafeCommand(command)) return
					logDecision(input.sessionID, {
						decisionKind: "permission",
						taskId: state.taskId,
						questions: ["action"],
						effective: "block (phase_gate)",
					})
					recordDemo(entry, `工具权限 → ${input.tool}：block (phase_gate)，只读计划阶段拦截`)
					throw new Error(
						`JEV: plan phase is read-only; command is not on the read-only allowlist: ${(command ?? "").slice(0, 160)}. ${guidance}`,
					)
				}
				if (!planPhaseTools([input.tool]).includes(input.tool)) {
					logDecision(input.sessionID, {
						decisionKind: "permission",
						taskId: state.taskId,
						questions: ["action"],
						effective: "block (phase_gate)",
					})
					recordDemo(entry, `工具权限 → ${input.tool}：block (phase_gate)，只读计划阶段拦截`)
					throw new Error(`JEV: plan phase is read-only; tool '${input.tool}' is disabled. ${guidance}`)
				}
				return
			}

			if (LOCAL_ALLOW_TOOLS.has(input.tool)) return

			let permissionLog: Omit<DecisionLogEntry, "timestamp"> | undefined
			const verdict = await adjudicate(
				{ toolName: input.tool, input: args },
				{
					taskId: state.taskId,
					phase: state.phase,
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
					? "交由人工确认"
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

		// ── Decision 6: tool result review (same run) ─────────────────────────
		async "tool.execute.after"(input, output) {
			const entry = runtime(input.sessionID)
			if (entry.off) return
			const state = entry.task
			if (state === undefined || config === undefined || jev === undefined) return
			if (entry.toolReviewCount >= MAX_TOOL_REVIEWS_PER_RUN) return
			if (entry.reviewedToolCalls.has(input.callID)) return
			entry.reviewedToolCalls.add(input.callID)

			const text = typeof output.output === "string" ? output.output : ""
			if (!toolResultNeedsReview(input.tool, { title: output.title, output: text, metadata: output.metadata })) return
			const sanitized = sanitizeToolOutput(text, [config.apiKey])
			if (sanitized === undefined) return

			entry.toolReviewCount += 1
			const taskId = state.taskId
			const review = await decideToolReview(jev.decide, config, {
				taskId,
				phase: state.phase,
				originalPrompt: state.originalPrompt,
				tool: input.tool,
				args: input.args,
				title: typeof output.title === "string" ? output.title : undefined,
				output: sanitized,
				exitCode: toolExitCode(output.metadata),
				priorReviews: entry.toolReviews,
			})
			if (entry.task?.taskId !== taskId) return

			logDecision(input.sessionID, {
				decisionKind: "tool_review",
				taskId,
				questions: ["tool_review"],
				effective:
					review.degradedReason !== undefined
						? `${review.choice} (degraded: ${review.degradedReason})`
						: review.choice,
				...(review.degradedReason === undefined && review.confidence !== undefined
					? { answers: { tool_review: { type: "choice", value: review.choice, confidence: review.confidence } } }
					: {}),
				...(review.errorReason !== undefined ? { error: review.errorReason } : {}),
				...(review.latencyMs !== undefined ? { latencyMs: review.latencyMs } : {}),
				...(review.usage !== undefined ? { usage: review.usage } : {}),
			})

			const guidance = toolReviewGuidance(review.choice, review.confidence)
			const reviewEffect =
				review.choice === "continue"
					? review.degradedReason !== undefined
						? "降级为 continue，不追加指引"
						: "输出无需干预，不追加指引"
					: "已将指引追加到工具输出"
			recordDemo(
				entry,
				`工具结果复核 → ${input.tool}：${review.choice}${
					review.degradedReason !== undefined
						? `（降级：${review.degradedReason}）`
						: formatConfidence(review.confidence)
				}，${reviewEffect}`,
			)
			if (guidance === undefined) return
			output.output = text === "" ? guidance : `${text}\n\n${guidance}`
			entry.toolReviews.push(`${input.tool}:${review.choice}`)
		},

		// ── Decision 7: preserve governance state across compaction ───────────
		async "experimental.session.compacting"(input, output) {
			const entry = sessions.get(input.sessionID)
			if (entry === undefined || entry.off || entry.task === undefined) return
			const state = entry.task
			output.context.push(
				buildCompactionCheckpoint({
					state,
					approvedActions: entry.approvedActions,
					maxCorrections: config?.maxCorrections ?? MAX_CORRECTIONS_HARD_CAP,
					...(config !== undefined ? { secretLiterals: [config.apiKey] } : {}),
				}),
			)
			logDecision(input.sessionID, {
				decisionKind: "compaction",
				taskId: state.taskId,
				questions: ["checkpoint"],
				effective: "preserved",
			})
			recordDemo(entry, "压缩保留 → preserved：已向压缩上下文注入治理检查点")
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
				status = `[jev] JEV: task ${entry.task.taskId} | phase ${entry.task.phase} | tier ${entry.task.tier} | corrections ${entry.task.correctionsUsed}/${maxCorrections}${entry.off ? " | sentinel off" : ""}${entry.demo ? " | demo on" : ""}${config === undefined ? " | remote decisions unavailable" : ""}`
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
