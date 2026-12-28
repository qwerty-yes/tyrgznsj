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

function routeAnswers(plan: string, tier: string, confidence = 0.95): unknown {
	return {
		answers: {
			plan_strategy: {
				type: "choice",
				choice: plan,
				confidence,
				probabilities: { direct: 0, plan_only: 0, plan_ask_execute: 0, [plan]: 1 },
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

function toolReviewAnswers(choice: string, confidence = 0.95): unknown {
	return {
		answers: {
			tool_review: {
				type: "choice",
				choice,
				confidence,
				probabilities: { continue: 0, retry_tool: 0, change_approach: 0, stop: 0, [choice]: 1 },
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
		expect(typeof hooks["tool.execute.after"]).toBe("function")
		expect(typeof hooks["permission.ask"]).toBe("function")
		expect(typeof hooks["event"]).toBe("function")
		expect(typeof hooks["command.execute.before"]).toBe("function")
		expect(typeof hooks["config"]).toBe("function")
		expect(typeof hooks["experimental.session.compacting"]).toBe("function")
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

	it("creates a direct task when remote decisions are unavailable", async () => {
		const { hooks, client } = await setup()
		const { message, parts } = userMessage("fix the bug")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })

		expect(message.model).toEqual({ providerID: "mock", modelID: "normal" })
		expect(client.promptCalls).toHaveLength(0)

		// OpenCode 1.19.x sends the same array it passed in as output.parts, so the
		// hook must mutate it in place — reassigning output.parts would be lost.
		const sent: any[] = []
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "" }, { parts: sent })
		expect(sent[0].text).toContain("phase direct")
		expect(sent[0].text).toContain("tier normal")
	})

	it("routes to the strong tier, raises reasoning effort, and enters the read-only plan phase", async () => {
		enableJev()
		stubFetch([routeAnswers("plan_ask_execute", "strong")])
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
			toolIds: ["read", "grep", "edit", "write", "bash", "custom_tool"],
		})

		const { message, parts } = userMessage("refactor the auth module")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })

		expect(message.model).toEqual({ providerID: "mock", modelID: "normal" })
		expect((message as { variant?: string }).variant).toBe("max")
		expect(message.system).toContain("READ-ONLY")
		expect(message.tools).toEqual({
			read: true,
			grep: true,
			edit: false,
			write: false,
			bash: true,
			custom_tool: false,
		})
	})

	it("merges the routed variant options into chat.params for the actual model request", async () => {
		enableJev()
		stubFetch([routeAnswers("direct", "strong")])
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
		stubFetch([routeAnswers("direct", "normal")])
		const { hooks } = await setup()
		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("do it"))
		const out = { options: {} as Record<string, unknown> }
		await hooks["chat.params"]({ sessionID: "s1", model: {} }, out)
		expect(out.options.reasoningEffort).toBe("high")

		const untouched = { options: { temperature: 0.2 } as Record<string, unknown> }
		await hooks["chat.params"]({ sessionID: "unknown", model: {} }, untouched)
		expect(untouched.options).toEqual({ temperature: 0.2 })
	})

	it("hard-blocks mutating tools and unsafe shell in the plan phase", async () => {
		enableJev()
		stubFetch([routeAnswers("plan_ask_execute", "normal")])
		const { hooks } = await setup({
			providerList: { all: [{ id: "mock", models: { normal: { id: "normal" } } }], connected: ["mock"] },
		})
		const { message, parts } = userMessage("plan the refactor")
		await hooks["chat.message"]({ sessionID: "s1" }, { message, parts })

		const before = hooks["tool.execute.before"]
		await expect(before({ sessionID: "s1", tool: "edit", callID: "c1" }, { args: { filePath: "a.ts" } })).rejects.toThrow(
			/starting with "Plan:"/,
		)
		await expect(
			before({ sessionID: "s1", tool: "bash", callID: "c2" }, { args: { command: "git status" } }),
		).resolves.toBeUndefined()
		await expect(
			before({ sessionID: "s1", tool: "bash", callID: "c3" }, { args: { command: "rm -rf src" } }),
		).rejects.toThrow("read-only")

		// Phase-gate blocks are logged as permission decisions and show up in stats.
		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("permission 2")
		})
		expect(stats.parts[0].text).toContain("block 2")
	})

	it("denies non-read tools through the defensive permission.ask hook", async () => {
		enableJev()
		stubFetch([routeAnswers("plan_only", "normal")])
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
		).rejects.toThrow("plan-only phase")
	})

	it("hard-denies destructive shell commands outside the plan phase", async () => {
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
			routeAnswers("direct", "normal", 0.5),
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
			routeAnswers("direct", "normal"),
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
			routeAnswers("direct", "normal"),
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
			routeAnswers("direct", "normal"),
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

	it("notifies and does not execute when the plan is not accepted", async () => {
		enableJev()
		stubFetch([routeAnswers("plan_ask_execute", "normal"), outcomeAnswers("finish", "none", 3, 0.4)])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "build it" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "Plan: 1. do it" }] },
		]
		const { hooks, client } = await setup({ messages })

		const chat = userMessage("build it")
		await hooks["chat.message"]({ sessionID: "s1" }, chat)
		expect(chat.message.system).toContain("READ-ONLY")

		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })
		expect(client.promptCalls).toHaveLength(1)
		const call = client.promptCalls[0]!
		expect(call.body.noReply).toBe(true)
		expect(call.body.parts[0].text).toContain("[jev] Plan was not accepted")
		expect(call.body.parts[0].text).toContain("execution did not start")
	})

	it("nudges a planning run without a plan back onto the plan instruction", async () => {
		enableJev()
		stubFetch([
			routeAnswers("plan_ask_execute", "normal"),
			outcomeAnswers("finish", "none", 4),
			outcomeAnswers("finish", "none", 4),
		])
		const messages: Array<{ info: any; parts: any[] }> = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "build it" }] },
			{
				info: { role: "assistant", time: { created: 2 } },
				parts: [{ type: "text", text: "无法完成：只读规划阶段不能写文件" }],
			},
		]
		const { hooks, client } = await setup({ messages })
		let clock = 10
		// Simulate the host running a model turn for each injected prompt.
		client.session.prompt = vi.fn(async (call: { path: { id: string }; body: any }) => {
			client.promptCalls.push(call)
			if (call.body.noReply === true) return ok({})
			const text: string = call.body.parts[0].text
			clock += 1
			messages.push({ info: { role: "user", time: { created: clock } }, parts: [{ type: "text", text }] })
			if (text.includes("planning-phase guard")) {
				clock += 1
				messages.push({
					info: { role: "assistant", time: { created: clock } },
					parts: [{ type: "text", text: "Plan:\n1. create hello.py\n2. run it" }],
				})
			}
			return ok({})
		})

		const chat = userMessage("build it")
		await hooks["chat.message"]({ sessionID: "s1" }, chat)
		expect(chat.message.system).toContain("READ-ONLY")

		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(2)
		expect(client.promptCalls[0]?.body.parts[0].text).toContain("[jev correction 1/2")
		expect(client.promptCalls[0]?.body.parts[0].text).toContain("planning-phase guard")
		expect(client.promptCalls[1]?.body.noReply).toBe(true)
		expect(client.promptCalls[1]?.body.parts[0].text).toContain("[jev plan]")

		// Self-healing corrections are visible in the decision log and stats.
		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("JEV stats: 3 decisions")
		})
		expect(stats.parts[0].text).toContain("outcomes: finish 1, low-confidence 0, corrections 1")
		expect(stats.parts[0].text).toContain("by phase: planning 2, executing 0")
	})

	it("stops with a notice when the plan-missing nudges exhaust the budget", async () => {
		enableJev()
		process.env["OPENCODE_JEV_MAX_CORRECTIONS"] = "2"
		stubFetch([routeAnswers("plan_ask_execute", "normal")])
		const messages: Array<{ info: any; parts: any[] }> = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "build it" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "无法完成：只读阶段" }] },
		]
		const { hooks, client } = await setup({ messages })
		let clock = 10
		client.session.prompt = vi.fn(async (call: { path: { id: string }; body: any }) => {
			client.promptCalls.push(call)
			if (call.body.noReply === true) return ok({})
			clock += 1
			messages.push({
				info: { role: "user", time: { created: clock } },
				parts: [{ type: "text", text: call.body.parts[0].text }],
			})
			clock += 1
			messages.push({
				info: { role: "assistant", time: { created: clock } },
				parts: [{ type: "text", text: "还是无法完成" }],
			})
			return ok({})
		})

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("build it"))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(3)
		expect(client.promptCalls[0]?.body.parts[0].text).toContain("[jev correction 1/2")
		expect(client.promptCalls[1]?.body.parts[0].text).toContain("[jev correction 2/2")
		expect(client.promptCalls[2]?.body.noReply).toBe(true)
		expect(client.promptCalls[2]?.body.parts[0].text).toContain("corrections budget is exhausted")
		expect(client.promptCalls[2]?.body.parts[0].text).toContain("execution did not start")

		// Task state is cleared once the budget is gone.
		const status = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "" }, status)
		expect(status.parts[0].text).toContain("idle")

		// Both nudges and the final budget settlement are recorded in the decision log.
		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("JEV stats: 4 decisions")
		})
		expect(stats.parts[0].text).toContain("corrections 2")
		expect(stats.parts[0].text).toContain("budget-exhausted 1")
		expect(stats.parts[0].text).toContain("by phase: planning 3, executing 0")
	})

	it("asks the user after a plan is delivered instead of executing automatically", async () => {
		enableJev()
		stubFetch([routeAnswers("plan_ask_execute", "normal"), outcomeAnswers("finish", "none", 4)])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "build it" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "Plan:\n1. create file" }] },
		]
		const { hooks, client } = await setup({ messages })

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("build it"))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(1)
		const ask = client.promptCalls[0]!
		expect(ask.body.noReply).toBe(true)
		expect(ask.body.parts[0].text).toContain("[jev plan]")
		expect(ask.body.parts[0].text).toContain("1. 执行计划")
		expect(ask.body.parts[0].text).toContain("2. 重新规划")
		expect(ask.body.parts[0].text).toContain("3. 结束，不执行")
		expect(ask.body.parts[0].text).not.toContain("[JEV EXECUTION PHASE]")

		const status = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "" }, status)
		expect(status.parts[0].text).toContain("phase awaiting_plan_decision")
	})

	it("executes the plan only after the user replies execute", async () => {
		enableJev()
		stubFetch([
			routeAnswers("plan_ask_execute", "normal"),
			outcomeAnswers("finish", "none", 4),
			outcomeAnswers("finish", "none", 4),
		])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "build it" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "Plan:\n1. create file" }] },
		]
		const { hooks, client } = await setup({ messages })

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("build it"))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		const reply = userMessage("执行")
		await hooks["chat.message"]({ sessionID: "s1" }, reply)
		expect(reply.message.system).toContain("[JEV EXECUTION PHASE]")
		expect(reply.message.system).not.toContain("READ-ONLY")

		messages.push(
			{ info: { role: "user", time: { created: 3 } }, parts: [{ type: "text", text: "执行" }] },
			{ info: { role: "assistant", time: { created: 4 } }, parts: [{ type: "text", text: "done" }] },
		)
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(1)
		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("JEV stats: 3 decisions")
		})
		expect(stats.parts[0].text).toContain("outcomes: finish 2, low-confidence 0, corrections 0")
		expect(stats.parts[0].text).toContain("by phase: planning 1, executing 1")
	})

	it("re-enters read-only planning when the user replies replan", async () => {
		enableJev()
		stubFetch([
			routeAnswers("plan_ask_execute", "normal"),
			outcomeAnswers("finish", "none", 4),
			outcomeAnswers("finish", "none", 4),
		])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "build it" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "Plan:\n1. create file" }] },
		]
		const { hooks, client } = await setup({ messages })

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("build it"))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		const reply = userMessage("重新规划：改用更简单的方案")
		await hooks["chat.message"]({ sessionID: "s1" }, reply)
		expect(reply.message.system).toContain("READ-ONLY")
		expect(reply.message.system).toContain("[JEV PLAN REVISION]")

		const status = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "" }, status)
		expect(status.parts[0].text).toContain("phase planning")

		messages.push(
			{ info: { role: "user", time: { created: 3 } }, parts: [{ type: "text", text: "重新规划：改用更简单的方案" }] },
			{ info: { role: "assistant", time: { created: 4 } }, parts: [{ type: "text", text: "Plan:\n1. simpler step" }] },
		)
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(2)
		expect(client.promptCalls[1]?.body.noReply).toBe(true)
		expect(client.promptCalls[1]?.body.parts[0].text).toContain("[jev plan]")
	})

	it("stops without executing when the user replies stop", async () => {
		enableJev()
		stubFetch([routeAnswers("plan_ask_execute", "normal"), outcomeAnswers("finish", "none", 4)])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "build it" }] },
			{ info: { role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "Plan:\n1. create file" }] },
		]
		const { hooks, client } = await setup({ messages })

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("build it"))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		const reply = userMessage("结束，不执行")
		await hooks["chat.message"]({ sessionID: "s1" }, reply)
		expect(reply.message.system).toContain("[JEV PLAN STOPPED]")
		expect(reply.message.system).not.toContain("READ-ONLY")

		const status = { parts: [] as any[] }
		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "" }, status)
		expect(status.parts[0].text).toContain("idle")
		expect(client.promptCalls).toHaveLength(1)
	})

	it("does not nudge plan_only runs without plan evidence", async () => {
		enableJev()
		stubFetch([routeAnswers("plan_only", "normal"), outcomeAnswers("finish", "none", 4)])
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
		stubFetch([routeAnswers("direct", "normal", 0.5), outcomeAnswers("finish", "none", 4)])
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
		expect(stats.parts[0].text).toContain("routes: direct 1")
		expect(stats.parts[0].text).toContain("outcomes: finish 1")
		expect(stats.parts[0].text).toContain("JEV calls 2")
		expect(stats.parts[0].text).toContain("no active task")
	})

	it("shows zero stats for an unused session and footers for active/off state", async () => {
		enableJev()
		stubFetch([routeAnswers("direct", "normal")])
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

	it("appends JEV guidance to a failed tool result in the same run", async () => {
		enableJev()
		stubFetch([routeAnswers("direct", "normal"), toolReviewAnswers("retry_tool")])
		const { hooks } = await setup()

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the failing tests"))
		const output = { title: "npm test", output: "Tests failed: 3 failed", metadata: { exitCode: 1 } }
		await hooks["tool.execute.after"](
			{ sessionID: "s1", tool: "bash", callID: "c1", args: { command: "npm test" } },
			output,
		)
		expect(output.output).toContain("Tests failed: 3 failed")
		expect(output.output).toContain("[jev tool review: retry_tool (confidence 0.95)]")

		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("tool-review 1")
		})
		expect(stats.parts[0].text).toContain("tool reviews: continue 0, retry 1, change-approach 0, stop 0, degraded 0")
	})

	it("skips tool reviews for clean, read-only, sensitive and duplicate results", async () => {
		enableJev()
		stubFetch([routeAnswers("direct", "normal"), toolReviewAnswers("stop")])
		const { hooks } = await setup()
		const after = hooks["tool.execute.after"]

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the failing tests"))

		const readOut = { title: "", output: "Error: ENOENT missing", metadata: {} }
		await after({ sessionID: "s1", tool: "read", callID: "c1", args: { filePath: ".env" } }, readOut)
		expect(readOut.output).toBe("Error: ENOENT missing")

		const cleanOut = { title: "", output: "build ok", metadata: { exitCode: 0 } }
		await after({ sessionID: "s1", tool: "bash", callID: "c2", args: { command: "npm run build" } }, cleanOut)
		expect(cleanOut.output).toBe("build ok")

		const secretOut = { title: "", output: "Error: -----BEGIN RSA PRIVATE KEY-----\nsecret", metadata: {} }
		await after({ sessionID: "s1", tool: "bash", callID: "c3", args: {} }, secretOut)
		expect(secretOut.output).toBe("Error: -----BEGIN RSA PRIVATE KEY-----\nsecret")

		const failedOut = { title: "bash", output: "Error: boom", metadata: { exitCode: 1 } }
		await after({ sessionID: "s1", tool: "bash", callID: "c4", args: {} }, failedOut)
		expect(failedOut.output).toContain("[jev tool review: stop (confidence 0.95)]")

		const duplicateOut = { title: "bash", output: "Error: boom again", metadata: { exitCode: 1 } }
		await after({ sessionID: "s1", tool: "bash", callID: "c4", args: {} }, duplicateOut)
		expect(duplicateOut.output).toBe("Error: boom again")

		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("tool-review 1")
		})
		expect(stats.parts[0].text).toContain("JEV calls 2")
		expect(stats.parts[0].text).toContain("tool reviews: continue 0, retry 0, change-approach 0, stop 1, degraded 0")
	})

	it("leaves the output untouched when the tool review degrades", async () => {
		enableJev()
		stubFetch([routeAnswers("direct", "normal"), { answers: {} }])
		const { hooks } = await setup()

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the failing tests"))
		const output = { title: "bash", output: "Error: boom", metadata: { exitCode: 1 } }
		await hooks["tool.execute.after"]({ sessionID: "s1", tool: "bash", callID: "c1", args: {} }, output)
		expect(output.output).toBe("Error: boom")

		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("tool-review 1")
		})
		expect(stats.parts[0].text).toContain(
			"tool reviews: continue 1, retry 0, change-approach 0, stop 0, degraded 1",
		)
	})

	it("caps tool reviews at four JEV requests per user turn and resets on the next message", async () => {
		enableJev()
		stubFetch([
			routeAnswers("direct", "normal"),
			toolReviewAnswers("retry_tool"),
			toolReviewAnswers("retry_tool"),
			toolReviewAnswers("retry_tool"),
			toolReviewAnswers("retry_tool"),
			routeAnswers("direct", "normal"),
			toolReviewAnswers("retry_tool"),
		])
		const { hooks } = await setup()
		const after = hooks["tool.execute.after"]

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the failing tests"))
		for (let index = 0; index < 5; index += 1) {
			const output = { title: "bash", output: `Error: failure ${index}`, metadata: { exitCode: 1 } }
			await after({ sessionID: "s1", tool: "bash", callID: `c${index}`, args: {} }, output)
			if (index < 4) expect(output.output).toContain("[jev tool review: retry_tool")
			else expect(output.output).toBe("Error: failure 4")
		}

		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("tool-review 4")
		})
		expect(stats.parts[0].text).toContain("JEV calls 5")

		// The next user turn resets the review budget.
		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("also fix the lint errors"))
		const output = { title: "bash", output: "Error: lint failed", metadata: { exitCode: 1 } }
		await after({ sessionID: "s1", tool: "bash", callID: "c9", args: {} }, output)
		expect(output.output).toContain("[jev tool review: retry_tool")
	})

	it("appends a governance checkpoint when the session is compacted", async () => {
		enableJev()
		stubFetch([routeAnswers("plan_ask_execute", "normal")])
		const { hooks } = await setup()

		const unused = { context: [] as string[] }
		await hooks["experimental.session.compacting"]({ sessionID: "s-unused" }, unused)
		expect(unused.context).toEqual([])

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("refactor the auth module"))

		const output = { context: [] as string[] }
		await hooks["experimental.session.compacting"]({ sessionID: "s1" }, output)
		expect(output.context).toHaveLength(1)
		expect(output.context[0]).toContain("[JEV CHECKPOINT - preserve across compaction]")
		expect(output.context[0]).toContain("phase: planning")
		expect(output.context[0]).toContain("original_request: refactor the auth module")
		expect(output.context[0]).toContain("read-only planning phase is still active")

		const stats = { parts: [] as any[] }
		await vi.waitFor(async () => {
			await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "stats" }, stats)
			expect(stats.parts[0]?.text).toContain("compaction 1")
		})
		expect(stats.parts[0].text).toContain("compaction: preserved 1")

		await hooks["command.execute.before"]({ command: "jev", sessionID: "s1", arguments: "off" }, { parts: [] })
		const off = { context: [] as string[] }
		await hooks["experimental.session.compacting"]({ sessionID: "s1" }, off)
		expect(off.context).toEqual([])
	})

	it("keeps the accepted plan excerpt in the checkpoint while executing", async () => {
		enableJev()
		stubFetch([routeAnswers("plan_ask_execute", "normal"), outcomeAnswers("finish", "none", 4)])
		const messages = [
			{ info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "build it" }] },
			{
				info: { role: "assistant", time: { created: 2 } },
				parts: [{ type: "text", text: "Plan:\n1. create hello.py\n2. run it" }],
			},
		]
		const { hooks } = await setup({ messages })

		await hooks["chat.message"]({ sessionID: "s1" }, userMessage("build it"))
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		const awaiting = { context: [] as string[] }
		await hooks["experimental.session.compacting"]({ sessionID: "s1" }, awaiting)
		expect(awaiting.context[0]).toContain("phase: awaiting_plan_decision")
		expect(awaiting.context[0]).toContain("waiting for the user to choose execute, replan, or stop")

		const reply = userMessage("执行")
		await hooks["chat.message"]({ sessionID: "s1" }, reply)
		const out = { context: [] as string[] }
		await hooks["experimental.session.compacting"]({ sessionID: "s1" }, out)
		expect(out.context[0]).toContain("phase: executing")
		expect(out.context[0]).toContain("plan_to_preserve: Plan:\n1. create hello.py\n2. run it")
	})

	it("appends a demo summary of triggered decision points when demo mode is on", async () => {
		enableJev()
		stubFetch([routeAnswers("direct", "normal"), toolReviewAnswers("retry_tool"), outcomeAnswers("finish", "none", 4)])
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
		const failedOut = { title: "bash", output: "Error: boom", metadata: { exitCode: 1 } }
		await hooks["tool.execute.after"]({ sessionID: "s1", tool: "bash", callID: "c1", args: {} }, failedOut)
		expect(failedOut.output).toContain("[jev tool review: retry_tool")

		const compaction = { context: [] as string[] }
		await hooks["experimental.session.compacting"]({ sessionID: "s1" }, compaction)
		await hooks["event"]({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

		expect(client.promptCalls).toHaveLength(1)
		const demoNotice = client.promptCalls[0]?.body
		expect(demoNotice.noReply).toBe(true)
		const demoText = demoNotice.parts[0].text as string
		expect(demoText).toContain("[jev demo] 演示模式")
		expect(demoText).toContain("规划策略 → direct（置信 0.95）：直接执行")
		expect(demoText).toContain("模型档位 → normal（置信 0.95）：切换为思考强度 high")
		expect(demoText).toContain("工具结果复核 → bash：retry_tool（置信 0.95），已将指引追加到工具输出")
		expect(demoText).toContain("压缩保留 → preserved：已向压缩上下文注入治理检查点")
		expect(demoText).toContain("结果校验 → settle (finish)（action 置信 0.95）：任务完成")
	})

	it("does not emit a demo summary when demo mode is off, and toggles with /jev demo", async () => {
		enableJev()
		stubFetch([routeAnswers("direct", "normal"), outcomeAnswers("finish", "none", 4)])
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
		stubFetch([routeAnswers("direct", "normal"), outcomeAnswers("finish", "none", 4)])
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
		stubFetch([routeAnswers("direct", "normal", 0.5)])
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		try {
			const { hooks } = await setup()
			await hooks["chat.message"]({ sessionID: "s1" }, userMessage("fix the bug"))
			const path = join(logDir, "warnings-s1.log")
			await vi.waitFor(() => {
				const text = existsSync(path) ? readFileSync(path, "utf8") : ""
				expect(text).toContain("[jev] plan_strategy confidence 0.50 < 0.8; defaulting to direct")
				expect(text).toContain("[jev] tier confidence 0.50 < 0.8; keeping current reasoning effort")
			})
			expect(warn).not.toHaveBeenCalled()
		} finally {
			warn.mockRestore()
		}
	})

})
