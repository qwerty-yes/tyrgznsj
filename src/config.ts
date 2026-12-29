/**
 * Configuration for the OpenCode plugin: environment variables only.
 *
 * Validation is split in two (docs/design.md §12):
 * - load time: strings and numbers only. Invalid config => degraded mode with
 *   a single server-log notice; permissions remain fail-closed.
 * - first route: tier variant support (see src/route.ts) — the model
 *   catalogue is resolved from the running OpenCode server.
 */

import { homedir } from "node:os"
import { posix, win32 } from "node:path"
import type { Tier } from "./questions.ts"

export interface JevVariants {
	small: string
	normal: string
	strong: string
}

export interface JevConfig {
	url: string
	apiKey: string
	model: string
	timeoutMs: number
	variants: JevVariants
	routeConfidence: number
	paceConfidence: number
	permissionConfidence: number
	outcomeConfidence: number
	/** Hard-capped at MAX_CORRECTIONS_HARD_CAP. */
	maxCorrections: number
	outcomeGitDiff: boolean
	/** Escalate the model tier on outcome-driven retry/replan corrections. */
	correctionEscalation: boolean
	/** Highest tier an escalation step may reach. */
	correctionMaxTier: Tier
	logDir: string
}

export interface ConfigResult {
	/** Present only when configuration is valid and enabled. */
	config: JevConfig | undefined
	/** Human-readable reason remote decisions are unavailable. */
	unavailableReason: string | undefined
}

export interface LoadConfigOptions {
	env: Record<string, string | undefined>
	platform?: NodeJS.Platform
	homeDir?: string
}

export const ENV_PREFIX = "OPENCODE_JEV_"

export const DEFAULT_JEV_URL = "https://openrouter.ai/api/alpha/decisions"
export const DEFAULT_JEV_MODEL = "typesafe/jev-1.13"
export const DEFAULT_TIMEOUT_MS = 3000
export const MIN_TIMEOUT_MS = 1
export const MAX_TIMEOUT_MS = 60000
export const MAX_CORRECTIONS_HARD_CAP = 2

function unavailable(reason: string): ConfigResult {
	return { config: undefined, unavailableReason: reason }
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
	if (value === undefined) return fallback
	const normalized = value.trim().toLowerCase()
	if (["1", "true", "yes", "on"].includes(normalized)) return true
	if (["0", "false", "no", "off"].includes(normalized)) return false
	return fallback
}

export function isJevEnvEnabled(env: Record<string, string | undefined>): boolean {
	return parseBoolean(env[`${ENV_PREFIX}ENABLED`], true)
}

export function defaultLogDir(
	env: Record<string, string | undefined>,
	platform: NodeJS.Platform = process.platform,
	homeDir: string = homedir(),
): string {
	const explicit = env[`${ENV_PREFIX}LOG_DIR`]?.trim()
	if (explicit) return explicit
	// Build paths for the target platform, not the host running the tests.
	const join = platform === "win32" ? win32.join : posix.join
	const xdg = env["XDG_STATE_HOME"]?.trim()
	if (xdg) return join(xdg, "opencode-jev")
	if (platform === "darwin") return join(homeDir, "Library", "Application Support", "opencode-jev")
	if (platform === "win32") {
		const localAppData = env["LOCALAPPDATA"]?.trim()
		if (localAppData) return join(localAppData, "opencode-jev")
	}
	return join(homeDir, ".local", "state", "opencode-jev")
}

/** undefined = unset, NaN = set but not a finite number. */
function parseNumber(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return undefined
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : Number.NaN
}

export const DEFAULT_VARIANTS: JevVariants = { small: "low", normal: "high", strong: "max" }

function loadVariants(env: Record<string, string | undefined>): JevVariants | undefined {
	const entries: [keyof JevVariants, string | undefined][] = [
		["small", env[`${ENV_PREFIX}VARIANT_SMALL`]],
		["normal", env[`${ENV_PREFIX}VARIANT_NORMAL`]],
		["strong", env[`${ENV_PREFIX}VARIANT_STRONG`]],
	]
	const variants = { ...DEFAULT_VARIANTS }
	for (const [tier, value] of entries) {
		if (value === undefined || value.trim() === "") continue
		const variant = value.trim()
		if (/\s/.test(variant)) return undefined
		variants[tier] = variant
	}
	return variants
}

export function loadConfig(options: LoadConfigOptions): ConfigResult {
	const { env } = options

	if (!isJevEnvEnabled(env)) return unavailable(`jev: disabled by ${ENV_PREFIX}ENABLED`)

	const apiKey = env[`${ENV_PREFIX}API_KEY`]?.trim()
	if (apiKey === undefined || apiKey === "") {
		return unavailable(`jev: ${ENV_PREFIX}API_KEY is not set; remote decisions are unavailable`)
	}

	const url = env[`${ENV_PREFIX}URL`]?.trim() || DEFAULT_JEV_URL
	let parsedUrl: URL
	try {
		parsedUrl = new URL(url)
	} catch {
		return unavailable(`jev: ${ENV_PREFIX}URL is not a valid URL; remote decisions are unavailable`)
	}
	if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
		return unavailable(`jev: ${ENV_PREFIX}URL must be http(s); remote decisions are unavailable`)
	}

	const timeoutRaw = parseNumber(env[`${ENV_PREFIX}TIMEOUT_MS`]) ?? DEFAULT_TIMEOUT_MS
	if (Number.isNaN(timeoutRaw) || !Number.isInteger(timeoutRaw) || timeoutRaw < MIN_TIMEOUT_MS || timeoutRaw > MAX_TIMEOUT_MS) {
		return unavailable(`jev: ${ENV_PREFIX}TIMEOUT_MS must be an integer in [${MIN_TIMEOUT_MS}, ${MAX_TIMEOUT_MS}]`)
	}

	const variants = loadVariants(env)
	if (variants === undefined) {
		return unavailable(`jev: ${ENV_PREFIX}VARIANT_SMALL/NORMAL/STRONG must not contain whitespace`)
	}

	const routeConfidence = parseNumber(env[`${ENV_PREFIX}ROUTE_CONFIDENCE`]) ?? 0.5
	if (Number.isNaN(routeConfidence) || routeConfidence < 0 || routeConfidence > 1) {
		return unavailable(`jev: ${ENV_PREFIX}ROUTE_CONFIDENCE must be within [0, 1]`)
	}
	const paceConfidence = parseNumber(env[`${ENV_PREFIX}PACE_CONFIDENCE`]) ?? 0.8
	if (Number.isNaN(paceConfidence) || paceConfidence < 0 || paceConfidence > 1) {
		return unavailable(`jev: ${ENV_PREFIX}PACE_CONFIDENCE must be within [0, 1]`)
	}
	const permissionConfidence = parseNumber(env[`${ENV_PREFIX}PERMISSION_CONFIDENCE`]) ?? 0.9
	if (Number.isNaN(permissionConfidence) || permissionConfidence < 0 || permissionConfidence > 1) {
		return unavailable(`jev: ${ENV_PREFIX}PERMISSION_CONFIDENCE must be within [0, 1]`)
	}
	const outcomeConfidence = parseNumber(env[`${ENV_PREFIX}OUTCOME_CONFIDENCE`]) ?? 0.8
	if (Number.isNaN(outcomeConfidence) || outcomeConfidence < 0 || outcomeConfidence > 1) {
		return unavailable(`jev: ${ENV_PREFIX}OUTCOME_CONFIDENCE must be within [0, 1]`)
	}

	const correctionsRaw = parseNumber(env[`${ENV_PREFIX}MAX_CORRECTIONS`]) ?? MAX_CORRECTIONS_HARD_CAP
	if (Number.isNaN(correctionsRaw) || !Number.isInteger(correctionsRaw) || correctionsRaw < 0) {
		return unavailable(`jev: ${ENV_PREFIX}MAX_CORRECTIONS must be an integer >= 0`)
	}
	// Hard cap: never allow more than 2 automatic corrections per task.
	const maxCorrections = Math.min(correctionsRaw, MAX_CORRECTIONS_HARD_CAP)

	const correctionMaxTierRaw = (env[`${ENV_PREFIX}CORRECTION_MAX_TIER`]?.trim().toLowerCase() ?? "") || "strong"
	if (correctionMaxTierRaw !== "small" && correctionMaxTierRaw !== "normal" && correctionMaxTierRaw !== "strong") {
		return unavailable(`jev: ${ENV_PREFIX}CORRECTION_MAX_TIER must be one of small, normal, strong`)
	}
	const correctionMaxTier: Tier = correctionMaxTierRaw

	return {
		config: {
			url,
			apiKey,
			model: env[`${ENV_PREFIX}MODEL`]?.trim() || DEFAULT_JEV_MODEL,
			timeoutMs: timeoutRaw,
			variants,
			routeConfidence,
			paceConfidence,
			permissionConfidence,
			outcomeConfidence,
			maxCorrections,
			outcomeGitDiff: parseBoolean(env[`${ENV_PREFIX}OUTCOME_GIT_DIFF`], false),
			correctionEscalation: parseBoolean(env[`${ENV_PREFIX}CORRECTION_ESCALATION`], true),
			correctionMaxTier,
			logDir: defaultLogDir(env, options.platform, options.homeDir),
		},
		unavailableReason: undefined,
	}
}
