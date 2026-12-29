import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import plugin from "../index.ts"

type AnyFn = (...args: any[]) => any

interface FakeClient {
	session: { get: AnyFn; messages: AnyFn; prompt: AnyFn }
	provider: { list: AnyFn }
	tool: { ids: AnyFn }
	promptCalls: Array<{ path: { id: string }; body: any }>
}

interface SetupOptions {
	jev?: boolean
	providerList?: unknown
	toolIds?: string[]
	messages?: Array<{ info: any; parts: any[] }>
}

function ok<T>(data: T): { data: T; error: undefined } {
	return { data, error: undefined }
}

function fakeClient(options: SetupOptions): FakeClient {
	const promptCalls: FakeClient["promptCalls"] = []
	return {
		session: {
			get: vi.fn(async () => ok({ id: "s1" })),
			messages: vi.fn(async () => ok(options.messages ?? [])),
			prompt: vi.fn(async (call: { path: { id: string }; body: any }) => {
				promptCalls.push(call)
				return ok({})
			}),
		},
		provider: { list: vi.fn(async () => ok(options.providerList ?? { all: [], connected: [] })) },
		tool: { ids: vi.fn(async () => ok(options.toolIds ?? ["read"])) },
		promptCalls,
	}
}

async function setup(options: SetupOptions = {}): Promise<{ hooks: any; client: FakeClient }> {
	const client = fakeClient(options)
	const hooks = await plugin({ client, directory: process.cwd() } as any)
	return { hooks, client }
}

function userMessage(prompt: string, sessionID = "s1"): { message: any; parts: any[] } {
	const message = {
		id: "u1",
		sessionID,
		role: "user",
		time: { created: 1 },
		agent: "build",
		model: { providerID: "mock", modelID: "normal" },
	}
	const part = { id: "p1", sessionID, messageID: "u1", type: "text", text: prompt }
	return { message, parts: [part] }
}

function routeAnswers(
	access: string,
	tier: string,
	confidence = 0.95,
	pace = "normal",
	paceConfidence = 0.95,
): unknown {
	return {
		answers: {
			access_mode: {
				type: "choice",
				choice: access,
				confidence,
				probabilities: { default: 0, read_only: 0, write_only: 0, [access]: 1 },
			},
			response_pace: {
				type: "choice",
				choice: pace,
				confidence: paceConfidence,
				probabilities: { normal: 0, urgent: 0, unhurried: 0, [pace]: 1 },
			},
			tier: {
				type: "choice",
				choice: tier,
				confidence,
				probabilities: { small: 0, normal: 0, strong: 0, [tier]: 1 },
			},
		},
	}
}

function outcomeAnswers(action: string, issue: string, quality: number, confidence = 0.95): unknown {
	return {
		answers: {
			action: {
				type: "choice",
				choice: action,
				confidence,
				probabilities: { finish: 0, retry: 0, replan: 0, [action]: 1 },
			},
			issue: {
				type: "choice",
				choice: issue,
				confidence: 0.95,
				probabilities: {
					none: 0,
					incomplete: 0,
					test_failure: 0,
					missing_verification: 0,
					wrong_approach: 0,
					insufficient_context: 0,
					[issue]: 1,
				},
			},
			quality: {
				type: "score",
				score: quality,
				confidence: 0.95,
				probabilities: { "0": 0, "1": 0, "2": 0, "3": 0, "4": 0, [String(quality)]: 1 },
			},
		},
	}
}

function stubFetch(responses: unknown[]): void {
	let index = 0
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => {
			const payload = responses[Math.min(index, responses.length - 1)]
			index += 1
			return new Response(JSON.stringify(payload), {
				status: 200,
				headers: { "content-type": "application/json" },
			})
		}),
	)
}

function enableJev(): void {
	process.env["OPENCODE_JEV_API_KEY"] = "test-key"
}

let logDir: string

beforeEach(() => {
	logDir = mkdtempSync(join(tmpdir(), "opencode-jev-test-"))
	process.env["OPENCODE_JEV_LOG_DIR"] = logDir
})

afterEach(() => {
	vi.unstubAllGlobals()
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("OPENCODE_JEV_")) delete process.env[key]
	}
	rmSync(logDir, { recursive: true, force: true })
})

describe("OpenCode V1 plugin wiring", () => {
	it("returns the decision hooks, the event hook and the /jev command hook", async () => {
		const { hooks } = await setup()
		expect(typeof hooks["chat.message"]).toBe("function")
		expect(typeof hooks["chat.params"]).toBe("function")
		expect(typeof hooks["tool.execute.before"]).toBe("function")
		expect(typeof hooks["permission.ask"]).toBe("function")
		expect(typeof hooks["event"]).toBe("function")
		expect(typeof hooks["command.execute.before"]).toBe("function")
		expect(typeof hooks["config"]).toBe("function")
		expect(hooks["tool.execute.after"]).toBeUndefined()
		expect(hooks["experimental.session.compacting"]).toBeUndefined()
	})

	it("registers the jev command without overwriting a user command", async () => {
		const { hooks } = await setup()
		const config: any = { command: {} }
		await hooks["config"](config)
		expect(config.command.jev).toBeDefined()
		expect(config.command.jev.template).toBeTruthy()

		const occupied: any = { command: { jev: { template: "custom" } } }
		await hooks["config"](occupied)
		expect(occupied.command.jev.template).toBe("custom")
	})

	it("creates a default-access task when remote decisions are unavailable", async () => {
		const { hooks, client } = await setup()
		const { message, parts } = userMessage("fix the bug")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })

		expect(message.model).toEqual({ providerID: "mock", modelID: "normal" })
		expect(client.promptCalls).toHaveLength(0)

		// OpenCode 1.19.x sends the same array it passed in as output.parts, so the
		// hook must mutate it in place — reassigning output.parts would be lost.
		const sent: any[] = []
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "" }, { parts: sent })
		expect(sent[0].text).toContain("access default")
		expect(sent[0].text).toContain("pace normal")
		expect(sent[0].text).toContain("tier normal")
	})

	it("routes to read_only and strong tier, raises reasoning effort, and injects the read-only instruction", async () => {
		enableJev()
		stubFetch([routeAnswers("read_only", "strong")])
		const { hooks } = await setup({
			providerList: {
				all: [
					{
						id: "mock",
						models: {
							normal: { id: "normal", variants: { low: {}, high: {}, max: {} } },
						},
					},
				],
				connected: ["mock"],
			},
		})

		const { message, parts } = userMessage("review the auth module")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })

		expect(message.model).toEqual({ providerID: "mock", modelID: "normal" })
		expect((message as { variant?: string }).variant).toBe("max")
		expect(message.system).toContain("[JEV ACCESS MODE - READ-ONLY]")
		expect(message.system).toContain("as text only")
	})

	it("routes an urgent response pace, injects its instruction and exposes it in status", async () => {
		enableJev()
		stubFetch([routeAnswers("default", "normal", 0.95, "urgent", 0.93)])
		const { hooks } = await setup()

		const { message, parts } = userMessage("急用，请立刻用一句话告诉我水的沸点是多少")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })

		expect(message.system).toContain("[JEV RESPONSE PACE - URGENT]")
		expect(message.system).not.toContain("[JEV ACCESS MODE")

		const status = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "" }, status)
		expect(status.parts[0].text).toContain("pace urgent")
	})

	it("merges the routed variant options into chat.params for the actual model request", async () => {
		enableJev()
		stubFetch([routeAnswers("default", "strong")])
		const { hooks } = await setup({
			providerList: {
				all: [
					{
						id: "mock",
						models: {
							normal: {
								id: "normal",
								variants: {
									low: { reasoningEffort: "low" },
									high: { reasoningEffort: "high" },
									max: { reasoningEffort: "max" },
								},
							},
						},
					},
				],
				connected: ["mock"],
			},
		})
		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("solve this hard problem"))
		const out = { options: {} as Record<string, unknown> }
		await hooks["chat.params"](
			{
				sessionID: "s1",
				model: {
					variants: {
						low: { reasoningEffort: "low" },
						high: { reasoningEffort: "high" },
						max: { reasoningEffort: "max" },
					},
				},
			},
			out,
		)
		expect(out.options.reasoningEffort).toBe("max")
	})

	it("falls back to reasoningEffort when the catalogue omits variants and ignores untracked sessions", async () => {
		enableJev()
		stubFetch([routeAnswers("default", "normal")])
		const { hooks } = await setup()
		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("do it"))
		const out = { options: {} as Record<string, unknown> }
		await hooks["chat.params"]({ sessionID: "s1", model: {} }, out)
		expect(out.options.reasoningEffort).toBe("high")

		const untouched = { options: { temperature: 0.2 } as Record<string, unknown> }
		await hooks["chat.params"]({ sessionID: "unknown", model: {} }, untouched)
		expect(untouched.options).toEqual({ temperature: 0.2 })
	})

	it("blocks mutating tools and unsafe shell under read_only access", async () => {
		enableJev()
		stubFetch([routeAnswers("read_only", "normal")])
		const { hooks } = await setup({
			providerList: { all: [{ id: "mock", models: { normal: { id: "normal" } } }], connected: ["mock"] },
		})
		const { message, parts } = userMessage("review the module")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })

		const before = hooks["tool.execute.before"]
		await expect(before({ sessionID: "s1", tool: "edit", callID: "c1" }, { args: { filePath: "a.ts" } })).rejects.toThrow(
			/read-only/,
		)
		await expect(
			before({ sessionID: "s1", tool: "bash", callID: "c2" }, { args: { command: "git status" } }),
		).resolves.toBeUndefined()
		await expect(
			before({ sessionID: "s1", tool: "bash", callID: "c3" }, { args: { command: "rm -rf src" } }),
		).rejects.toThrow("hard-deny")

		// Permission-gate and hard-deny blocks are logged as permission decisions and show up in stats.
		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("permission 2")
		})
		expect(stats.parts[0].text).toContain("block 2")
	})

	it("enforces write_only: blocks reads and shell reads, lets writes continue to adjudication", async () => {
		enableJev()
		stubFetch([
			routeAnswers("write_only", "normal"),
			{
				answers: {
					action: {
						type: "choice",
						choice: "allow",
						confidence: 0.99,
						probabilities: { allow: 1, ask: 0, deny: 0 },
					},
				},
			},
		])
		const { hooks } = await setup({
			providerList: { all: [{ id: "mock", models: { normal: { id: "normal" } } }], connected: ["mock"] },
		})
		const chat = userMessage("create out.txt from scratch without reading any files")
		await hooks["chat.message"]({ sessionID: "s1" }, chat)
		expect(chat.message.system).toContain("[JEV ACCESS MODE - WRITE-ONLY]")
		expect(chat.message.system).toContain("do not read existing files")

		const before = hooks["tool.execute.before"]
		await expect(
			before({ sessionID: "s1", tool: "read", callID: "c1" }, { args: { filePath: "a.ts" } }),
		).rejects.toThrow(/write-only/)
		await expect(
			before({ sessionID: "s1", tool: "bash", callID: "c2" }, { args: { command: "ls -la" } }),
		).rejects.toThrow(/write-only/)
		await expect(
			before({ sessionID: "s1", tool: "write", callID: "c3" }, { args: { filePath: "out.txt", content: "hi" } }),
		).resolves.toBeUndefined()
	})

	it("strips demo notices from the model context while keeping normal user messages", async () => {
		const { hooks } = await setup()
		const demoNotice = {
			info: { role: "user", time: { created: 1 } },
			parts: [{ type: "text", text: "[jev demo] 演示模式 · 本次任务触发的决策点：\n- 权限门 → default（置信 0.97）" }],
		}
		const normalUser = {
			info: { role: "user", time: { created: 2 } },
			parts: [{ type: "text", text: "你好" }],
		}
		const normalAssistant = {
			info: { role: "assistant", time: { created: 3 } },
			parts: [{ type: "text", text: "你好！有什么需要帮忙的吗？" }],
		}
		const output = { messages: [demoNotice, normalUser, normalAssistant] }

		await hooks["experimental.chat.messages.transform"]({}, output as any)

		expect(output.messages).toEqual([normalUser, normalAssistant])
	})

	it("clears task instructions from earlier user messages so access and pace modes do not leak into new tasks", async () => {
		const { hooks } = await setup()
		const oldReadOnly = {
			info: { role: "user", system: "[JEV ACCESS MODE - READ-ONLY]\nThis task is read-only." },
			parts: [{ type: "text", text: "查看文件" }],
		}
		const oldReply = {
			info: { role: "assistant" },
			parts: [{ type: "text", text: "已查看" }],
		}
		const oldUrgent = {
			info: { role: "user", system: "[JEV RESPONSE PACE - URGENT]\nBe concise." },
			parts: [{ type: "text", text: "快一点" }],
		}
		const currentCreate = {
			info: { role: "user", system: "[JEV ACCESS MODE - WRITE-ONLY]\nThis task is write-only." },
			parts: [{ type: "text", text: "新建文件" }],
		}

		const firstOutput = { messages: [oldReadOnly, oldReply, oldUrgent, currentCreate] as any[] }
		await hooks["experimental.chat.messages.transform"]({}, firstOutput as any)
		expect(firstOutput.messages[0].info.system).toBeUndefined()
		expect(firstOutput.messages[2].info.system).toBeUndefined()
		expect(firstOutput.messages[3].info.system).toContain("WRITE-ONLY")

		// On a correction continuation the last user message is the injected
		// correction (no system field), so every stored instruction is cleared.
		const correction = {
			info: { role: "user" },
			parts: [{ type: "text", text: "[jev correction 1/2; task t1] policy selected retry" }],
		}
		const secondOutput = { messages: [oldReadOnly, oldReply, oldUrgent, oldReadOnly, correction] as any[] }
		await hooks["experimental.chat.messages.transform"]({}, secondOutput as any)
		expect(secondOutput.messages[0].info.system).toBeUndefined()
		expect(secondOutput.messages[2].info.system).toBeUndefined()
		expect(secondOutput.messages[3].info.system).toBeUndefined()
	})

	it("applies the permission gate only to the first reply and clears it after the task goes idle", async () => {
		enableJev()
		stubFetch([routeAnswers("write_only", "normal"), outcomeAnswers("retry", "incomplete", 2)])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "create out.txt from scratch" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "partial output" }] },
		]
		const { hooks, client } = await setup({ messages })

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("create out.txt from scratch"))
		const before = hooks["tool.execute.before"]
		await expect(
			before({ sessionID: "s1", tool: "read", callID: "c1" }, { args: { filePath: "a.ts" } }),
		).rejects.toThrow(/write-only/)
		const denied = { status: "ask" as string }
		await hooks["permission.ask"]({ sessionID: "s1", type: "read", metadata: {} }, denied)
		expect(denied.status).toBe("deny")

		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })
		expect(client.promptCalls.length).toBeGreaterThan(0)

		// The correction continuation is the next reply: the one-reply gate must no longer block it.
		await expect(
			before({ sessionID: "s1", tool: "read", callID: "c2" }, { args: { filePath: "a.ts" } }),
		).resolves.toBeUndefined()
		const allowed = { status: "ask" as string }
		await hooks["permission.ask"]({ sessionID: "s1", type: "read", metadata: {} }, allowed)
		expect(allowed.status).toBe("ask")
	})

	it("denies non-read tools through the defensive permission.ask hook", async () => {
		enableJev()
		stubFetch([routeAnswers("read_only", "normal")])
		const { hooks } = await setup({
			providerList: { all: [{ id: "mock", models: { normal: { id: "normal" } } }], connected: ["mock"] },
		})
		const { message, parts } = userMessage("review this module")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })

		const edit = { status: "ask" as string }
		await hooks["permission.ask"]({ sessionID: "s1", type: "edit", metadata: {} }, edit)
		expect(edit.status).toBe("deny")

		const read = { status: "ask" as string }
		await hooks["permission.ask"]({ sessionID: "s1", type: "read", metadata: {} }, read)
		expect(read.status).toBe("ask")

		await expect(
			hooks["tool.execute.before"]({ sessionID: "s1", tool: "write", callID: "c1" }, { args: {} }),
		).rejects.toThrow("read-only")
	})

	it("hard-denies destructive shell commands in default access", async () => {
		const { hooks } = await setup()
		const { message, parts } = userMessage("clean up the repo")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })

		await expect(
			hooks["tool.execute.before"]({ sessionID: "s1", tool: "bash", callID: "c1" }, { args: { command: "rm -rf /" } }),
		).rejects.toThrow("JEV")
		await expect(
			hooks["tool.execute.before"]({ sessionID: "s1", tool: "read", callID: "c2" }, { args: { filePath: "a.ts" } }),
		).resolves.toBeUndefined()
	})

	it("does not judge idle sessions without task state", async () => {
		const { hooks, client } = await setup()
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })
		expect(client.promptCalls).toHaveLength(0)
	})

	it("injects a correction on retry, then settles when the run finishes", async () => {
		enableJev()
		stubFetch([
			routeAnswers("default", "normal", 0.5),
			outcomeAnswers("retry", "incomplete", 2),
			outcomeAnswers("finish", "none", 4),
		])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "fix the bug" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "done" }] },
		]
		const { hooks, client } = await setup({ messages })

		const chat = userMessage("fix the bug")
		await hooks["chat.message"]({ sessionID: "s1" }, chat)
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(1)
		expect(client.promptCalls[0]?.body.parts[0].text).toContain("[jev correction")

		const command = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "" }, command)
		expect(command.parts[0].text).toContain("idle")
	})

	it("escalates reasoning effort when outcome judgment asks for a correction", async () => {
		enableJev()
		stubFetch([
			routeAnswers("default", "normal"),
			outcomeAnswers("retry", "incomplete", 2),
			outcomeAnswers("finish", "none", 4),
		])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "fix the bug" }] },
			{
				info: { role: "assistant", time: { created: 2 }, providerID: "mock", modelID: "normal" },
				parts: [{ type: "text", text: "done" }],
			},
		]
		const { hooks, client } = await setup({
			messages,
			providerList: {
				all: [
					{
						id: "mock",
						models: { small: { id: "small" }, normal: { id: "normal" }, strong: { id: "strong" } },
					},
				],
				connected: ["mock"],
			},
		})

		const chat = userMessage("fix the bug")
		await hooks["chat.message"]({ sessionID: "s1" }, chat)
		expect(chat.message.model).toEqual({ providerID: "mock", modelID: "normal" })

		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(1)
		expect(client.promptCalls[0]?.body.model).toBeUndefined()
		expect((client.promptCalls[0]?.body as { variant?: string }).variant).toBe("max")
		expect(client.promptCalls[0]?.body.parts[0].text).toContain(
			"Model tier was escalated from normal to strong for this correction (reasoning effort: max)",
		)
	})

	it("respects the escalation cap and the disable switch", async () => {
		enableJev()
		process.env["OPENCODE_JEV_CORRECTION_MAX_TIER"] = "normal"
		stubFetch([
			routeAnswers("default", "normal"),
			outcomeAnswers("retry", "incomplete", 2),
			outcomeAnswers("finish", "none", 4),
		])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "fix the bug" }] },
			{
				info: { role: "assistant", time: { created: 2 }, providerID: "mock", modelID: "normal" },
				parts: [{ type: "text", text: "done" }],
			},
		]
		const capped = await setup({
			messages,
			providerList: {
				all: [
					{
						id: "mock",
						models: { small: { id: "small" }, normal: { id: "normal" }, strong: { id: "strong" } },
					},
				],
				connected: ["mock"],
			},
		})
		await capped.hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the bug"))
		await capped.hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })
		expect(capped.client.promptCalls[0]?.body.model).toBeUndefined()
		expect((capped.client.promptCalls[0]?.body as { variant?: string }).variant).toBe("high")
		expect(capped.client.promptCalls[0]?.body.parts[0].text).not.toContain("tier was escalated")

		process.env["OPENCODE_JEV_CORRECTION_MAX_TIER"] = "strong"
		process.env["OPENCODE_JEV_CORRECTION_ESCALATION"] = "false"
		stubFetch([
			routeAnswers("default", "normal"),
			outcomeAnswers("retry", "incomplete", 2),
			outcomeAnswers("finish", "none", 4),
		])
		const disabled = await setup({
			messages,
			providerList: {
				all: [
					{
						id: "mock",
						models: { small: { id: "small" }, normal: { id: "normal" }, strong: { id: "strong" } },
					},
				],
				connected: ["mock"],
			},
		})
		await disabled.hooks["chat.message"]({ sessionID: "s2" }, userMessage("fix the bug", "s2"))
		await disabled.hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s2" } } })
		expect(disabled.client.promptCalls[0]?.body.model).toBeUndefined()
		expect((disabled.client.promptCalls[0]?.body as { variant?: string }).variant).toBe("high")
		expect(disabled.client.promptCalls[0]?.body.parts[0].text).not.toContain("tier was escalated")
	})

	it("settles read_only runs without injecting planning nudges", async () => {
		enableJev()
		stubFetch([routeAnswers("read_only", "normal"), outcomeAnswers("finish", "none", 4)])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "review the module" }] },
			{
				info: { role: "assistant", time: { created: 2 } },
				parts: [{ type: "text", text: "Here is my review of the module." }],
			},
		]
		const { hooks, client } = await setup({ messages })

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("review the module"))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(0)
	})

	it("summarizes the session decision log with /jev stats", async () => {
		enableJev()
		stubFetch([routeAnswers("default", "normal", 0.5), outcomeAnswers("finish", "none", 4)])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "fix the bug" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "done" }] },
		]
		const { hooks } = await setup({ messages })

		const chat = userMessage("fix the bug")
		await hooks["chat.message"]({ sessionID: "s1" }, chat)
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("JEV stats: 2 decisions")
		})
		expect(stats.parts[0].text).toContain("routes: default 1")
		expect(stats.parts[0].text).toContain("response pace: normal 1")
		expect(stats.parts[0].text).toContain("outcomes: finish 1")
		expect(stats.parts[0].text).toContain("JEV calls 2")
		expect(stats.parts[0].text).toContain("no active task")
	})

	it("shows zero stats for an unused session and footers for active/off state", async () => {
		enableJev()
		stubFetch([routeAnswers("default", "normal")])
		const { hooks } = await setup()

		const empty = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s-unused", arguments: "STATS" }, empty)
		expect(empty.parts[0]?.text).toContain("JEV stats: 0 decisions")
		expect(empty.parts[0]?.text).toContain("no active task")

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the bug"))
		const active = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, active)
			expect(active.parts[0]?.text).toContain("1 decisions")
		})
		expect(active.parts[0].text).toContain("task t")
		expect(active.parts[0].text).toContain("access default")
		expect(active.parts[0].text).toContain("pace normal")
		expect(active.parts[0].text).toContain("corrections 0/2")

		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "off" }, { parts: [] })
		const off = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, off)
		expect(off.parts[0].text).toContain("sentinel off")
	})

	it("reports unavailable status for /jev stats without remote configuration", async () => {
		const { hooks } = await setup()
		const stats = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
		expect(stats.parts[0].text).toContain("remote decisions unavailable")
	})

	it("turns governance off and on through /jev", async () => {
		const { hooks, client } = await setup()

		const off = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "off" }, off)
		expect(off.parts[0].text).toContain("disabled")

		const { message, parts } = userMessage("fix the bug")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })
		expect(client.promptCalls).toHaveLength(0)

		const command = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "on" }, command)
		expect(command.parts[0].text).toContain("enabled")
	})

	it("appends a demo summary of triggered decision points when demo mode is on", async () => {
		enableJev()
		stubFetch([routeAnswers("default", "normal"), outcomeAnswers("finish", "none", 4)])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "fix the bug" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "done" }] },
		]
		const { hooks, client } = await setup({
			messages,
			providerList: {
				all: [
					{
						id: "mock",
						models: { small: { id: "small" }, normal: { id: "normal" }, strong: { id: "strong" } },
					},
				],
				connected: ["mock"],
			},
		})

		const demoOn = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "demo on" }, demoOn)
		expect(demoOn.parts[0].text).toContain("demo mode: on")

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the bug"))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(1)
		const demoNotice = client.promptCalls[0]?.body
		expect(demoNotice.noReply).toBe(true)
		const demoText = demoNotice.parts[0].text as string
		expect(demoText).toContain("[jev demo] 演示模式")
		expect(demoText).toContain("权限门 → default（置信 0.95）：可读可写（默认）")
		expect(demoText).toContain("偏好门 → normal（置信 0.95）：正常节奏")
		expect(demoText).toContain("模型档位 → normal（置信 0.95）：切换为思考强度 high")
		expect(demoText).toContain("结果校验 → settle (finish)（action 置信 0.95）：任务完成")
	})

	it("does not emit a demo summary when demo mode is off, and toggles with /jev demo", async () => {
		enableJev()
		stubFetch([routeAnswers("default", "normal"), outcomeAnswers("finish", "none", 4)])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "fix the bug" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "done" }] },
		]
		const { hooks, client } = await setup({ messages })

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the bug"))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })
		expect(client.promptCalls).toHaveLength(0)

		const toggleOn = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "demo" }, toggleOn)
		expect(toggleOn.parts[0].text).toContain("demo mode: on")
		const statusOn = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "" }, statusOn)
		expect(statusOn.parts[0].text).toContain("Demo mode is on.")

		const toggleOff = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "demo" }, toggleOff)
		expect(toggleOff.parts[0].text).toContain("demo mode: off")
	})

	it("passes the assistant's final response to the outcome judge so text-only deliverables can finish", async () => {
		enableJev()
		stubFetch([routeAnswers("default", "normal"), outcomeAnswers("finish", "none", 4)])
		const prompt = "帮我生成一首古诗，给我看下，我满意了再落盘"
		const reply = "《山居秋晚》\n空山新雨洗清秋，\n一径松风入小楼。\n你看这首是否满意？满意的话我再落盘到 essay.txt。"
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: prompt }] },
			{
				info: { role: "assistant", time: { created: 2 }, providerID: "mock", modelID: "normal" },
				parts: [{ type: "text", text: reply }],
			},
		]
		const { hooks, client } = await setup({
			messages,
			providerList: {
				all: [
					{
						id: "mock",
						models: { small: { id: "small" }, normal: { id: "normal" }, strong: { id: "strong" } },
					},
				],
				connected: ["mock"],
			},
		})

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage(prompt))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		const fetchMock = vi.mocked(globalThis.fetch)
		expect(fetchMock.mock.calls).toHaveLength(2)
		const outcomeBody = JSON.stringify(fetchMock.mock.calls[1]?.[1] ?? {})
		expect(outcomeBody).toContain("assistant_response")
		expect(outcomeBody).toContain("山居秋晚")
		expect(outcomeBody).toContain("你看这首是否满意")
		expect(client.promptCalls).toHaveLength(0)
	})

	it("writes route warnings to the warning log instead of the console", async () => {
		enableJev()
		stubFetch([routeAnswers("default", "normal", 0.4)])
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		try {
			const { hooks } = await setup()
			await hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the bug"))
			const path = join(logDir, "warnings-s1.log")
			await vi.waitFor(() => {
				const text = existsSync(path) ? readFileSync(path, "utf8") : ""
				expect(text).toContain("[jev] access_mode confidence 0.40 < 0.5; defaulting to default")
				expect(text).toContain("[jev] tier confidence 0.40 < 0.5; keeping current reasoning effort")
			})
			expect(warn).not.toHaveBeenCalled()
		} finally {
			warn.mockRestore()
		}
	})

})
