/**
 * Task state machine (docs/design.md §3).
 *
 * One task spans one or more OpenCode model runs:
 *
 *   prompt admitted ── route ──▶ direct | plan_only | planning
 *   planning idle ── JEV outcome ──▶ revise | awaiting_plan_decision | finish
 *   awaiting_plan_decision ── user choice ──▶ executing | planning | stopped
 *   direct/executing/plan_only idle ── JEV outcome ──▶ finish | retry | replan
 *
 * State is kept in memory per session for the plugin process lifetime.
 */

import type { Tier } from "./questions.ts"

export type JevPhase = "direct" | "planning" | "executing" | "plan_only" | "awaiting_plan_decision"

/** Canonical tier union lives in questions.ts; re-exported for state consumers. */
export type JevTier = Tier

export interface JevState {
	schemaVersion: 1
	taskId: string
	originalPrompt: string
	phase: JevPhase
	tier: JevTier
	correctionsUsed: number
	/** Reasoning-effort variant applied to this task, when OpenCode supports it. */
	variant?: string
	/** Scrubbed excerpt of the accepted plan, kept for compaction checkpoints. */
	planExcerpt?: string
}

const PHASES: readonly JevPhase[] = ["direct", "planning", "executing", "plan_only", "awaiting_plan_decision"]
const TIERS: readonly JevTier[] = ["small", "normal", "strong"]

export function newTaskId(): string {
	const random = Math.random().toString(36).slice(2, 8)
	return `t${Date.now().toString(36)}-${random}`
}

export function createTaskState(originalPrompt: string, tier: JevTier, variant?: string): JevState {
	return {
		schemaVersion: 1,
		taskId: newTaskId(),
		originalPrompt,
		phase: "direct",
		tier,
		correctionsUsed: 0,
		...(variant !== undefined ? { variant } : {}),
	}
}

/** Enter a read-only plan phase. */
export function toPlanPhase(state: JevState, strategy: "plan_only" | "plan_ask_execute"): JevState {
	return { ...state, phase: strategy === "plan_only" ? "plan_only" : "planning" }
}

/** Accepted plan delivered; the task now waits for the user's execute/replan/stop choice. */
export function toAwaitingPlanDecisionPhase(state: JevState): JevState {
	return { ...state, phase: "awaiting_plan_decision" }
}

/** User approved the plan → executing transition. */
export function toExecutingPhase(state: JevState): JevState {
	return { ...state, phase: "executing" }
}

/** Drop a stale plan excerpt when the user requests a fresh plan. */
export function withoutPlanExcerpt(state: JevState): JevState {
	const next = { ...state }
	delete next.planExcerpt
	return next
}

/** Degrade to plan_only (used when auto-execution is unavailable). */
export function toPlanOnlyPhase(state: JevState): JevState {
	return { ...state, phase: "plan_only" }
}

export function consumeCorrection(state: JevState): JevState {
	return { ...state, correctionsUsed: state.correctionsUsed + 1 }
}

const MAX_PLAN_EXCERPT_CHARS = 1200

/** Store a bounded plan excerpt for compaction checkpoints. */
export function withPlanExcerpt(state: JevState, plan: string): JevState {
	const excerpt = plan.trim().slice(0, MAX_PLAN_EXCERPT_CHARS)
	return excerpt === "" ? state : { ...state, planExcerpt: excerpt }
}

export function correctionsRemaining(state: JevState, maxCorrections: number): number {
	return Math.max(0, maxCorrections - state.correctionsUsed)
}

/**
 * Step up one model tier for a correction, never going above `maxTier` and
 * never downgrading a tier that is already at or above the cap.
 */
export function escalateTier(tier: JevTier, maxTier: JevTier): JevTier {
	const index = TIERS.indexOf(tier)
	const ceiling = TIERS.indexOf(maxTier)
	if (index < 0 || ceiling <= index) return tier
	return TIERS[Math.min(index + 1, ceiling)]!
}

/** Apply an escalated tier and reasoning-effort variant to the task state. */
export function withEscalatedTier(state: JevState, tier: JevTier, variant?: string): JevState {
	return { ...state, tier, ...(variant !== undefined ? { variant } : {}) }
}

/** Type guard for state restored from plugin storage. */
export function restoreState(data: unknown): JevState | undefined {
	if (typeof data !== "object" || data === null) return undefined
	const raw = data as Record<string, unknown>
	if (raw["schemaVersion"] !== undefined && raw["schemaVersion"] !== 1) return undefined
	if (typeof raw["taskId"] !== "string" || raw["taskId"] === "") return undefined
	if (typeof raw["originalPrompt"] !== "string") return undefined
	if (typeof raw["phase"] !== "string" || !PHASES.includes(raw["phase"] as JevPhase)) return undefined
	if (typeof raw["tier"] !== "string" || !TIERS.includes(raw["tier"] as JevTier)) return undefined
	if (typeof raw["correctionsUsed"] !== "number" || !Number.isInteger(raw["correctionsUsed"]) || raw["correctionsUsed"] < 0) {
		return undefined
	}
	if (raw["variant"] !== undefined && typeof raw["variant"] !== "string") return undefined
	if (raw["planExcerpt"] !== undefined && typeof raw["planExcerpt"] !== "string") return undefined
	return {
		schemaVersion: 1,
		taskId: raw["taskId"],
		originalPrompt: raw["originalPrompt"],
		phase: raw["phase"] as JevPhase,
		tier: raw["tier"] as JevTier,
		correctionsUsed: raw["correctionsUsed"],
		...(raw["variant"] !== undefined ? { variant: raw["variant"] as string } : {}),
		...(raw["planExcerpt"] !== undefined ? { planExcerpt: raw["planExcerpt"] as string } : {}),
	}
}
