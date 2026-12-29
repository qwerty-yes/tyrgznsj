import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	appendDecisionLog,
	appendWarningLog,
	decisionLogFilename,
	readDecisionLog,
	warningLogFilename,
} from "../src/log.ts"

const tempDirs: string[] = []

afterEach(async () => {
	await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
	tempDirs.length = 0
})

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "opencode-jev-log-"))
	tempDirs.push(dir)
	return dir
}

describe("appendWarningLog", () => {
	it("writes per-session and boot warnings as plain-text lines", async () => {
		const logDir = await tempDir()
		await appendWarningLog(logDir, "session/1", "2026-10-07T00:00:00.000Z", "tier confidence 0.50 < 0.8")
		await appendWarningLog(logDir, undefined, "2026-10-07T00:00:01.000Z", "remote decisions disabled")
		expect(await readFile(join(logDir, warningLogFilename("session/1")), "utf8")).toBe(
			"2026-10-07T00:00:00.000Z [jev] tier confidence 0.50 < 0.8\n",
		)
		expect(await readFile(join(logDir, warningLogFilename()), "utf8")).toBe(
			"2026-10-07T00:00:01.000Z [jev] remote decisions disabled\n",
		)
	})
})

describe("appendDecisionLog", () => {
	it("appends one JSON line per decision and creates the directory", async () => {
		const logDir = join(await tempDir(), "nested", ".opencode-jev")
		await appendDecisionLog(logDir, "session-1", {
			timestamp: "2026-10-07T00:00:00.000Z",
			decisionKind: "route",
			taskId: "t1",
			questions: ["access_mode", "tier"],
			effective: "access=default; tier=normal",
		})
		await appendDecisionLog(logDir, "session-1", {
			timestamp: "2026-10-07T00:00:01.000Z",
			decisionKind: "permission",
			taskId: "t1",
			effective: "allow (builtin read tool)",
		})
		const path = join(logDir, decisionLogFilename("session-1"))
		const content = await readFile(path, "utf8")
		const lines = content.trim().split("\n")
		expect(lines).toHaveLength(2)
		const first = JSON.parse(lines[0]!) as Record<string, unknown>
		expect(first["decisionKind"]).toBe("route")
		expect(first["effective"]).toBe("access=default; tier=normal")
		const second = JSON.parse(lines[1]!) as Record<string, unknown>
		expect(second["taskId"]).toBe("t1")
		if (process.platform !== "win32") {
			expect((await stat(logDir)).mode & 0o777).toBe(0o700)
			expect((await stat(path)).mode & 0o777).toBe(0o600)
		}
	})

	it("never embeds the API key when callers include it in error fields", async () => {
		const logDir = await tempDir()
		await appendDecisionLog(logDir, "session-2", {
			timestamp: "2026-10-07T00:00:00.000Z",
			decisionKind: "outcome",
			taskId: "t2",
			effective: "settle (outcome request failed: http_401)",
			error: "http_401",
		})
		const content = await readFile(join(logDir, decisionLogFilename("session-2")), "utf8")
		expect(content).not.toContain("Bearer")
		expect(content).not.toContain("authorization")
	})

	it("separates decisions by session", async () => {
		const logDir = await tempDir()
		const entry = {
			timestamp: "2026-10-07T00:00:00.000Z",
			decisionKind: "route" as const,
			taskId: "t1",
			effective: "default",
		}
		await appendDecisionLog(logDir, "a", entry)
		await appendDecisionLog(logDir, "b", entry)
		expect(await readFile(join(logDir, decisionLogFilename("a")), "utf8")).toContain("t1")
		expect(await readFile(join(logDir, decisionLogFilename("b")), "utf8")).toContain("t1")
	})
})

describe("readDecisionLog", () => {
	it("returns an empty list when the session has no log yet", async () => {
		expect(await readDecisionLog(await tempDir(), "missing")).toEqual([])
	})

	it("round-trips appended entries and skips malformed lines", async () => {
		const logDir = await tempDir()
		await appendDecisionLog(logDir, "s", {
			timestamp: "2026-10-07T00:00:00.000Z",
			decisionKind: "route",
			taskId: "t1",
			effective: "default, small",
		})
		await appendFile(join(logDir, decisionLogFilename("s")), "not json\n{\"missing\":\"kind\"}\n")
		await appendDecisionLog(logDir, "s", {
			timestamp: "2026-10-07T00:00:01.000Z",
			decisionKind: "outcome",
			taskId: "t1",
			effective: "settle (finish)",
		})
		const entries = await readDecisionLog(logDir, "s")
		expect(entries).toHaveLength(2)
		expect(entries[0]?.effective).toBe("default, small")
		expect(entries[1]?.decisionKind).toBe("outcome")
	})
})
