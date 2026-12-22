import { describe, expect, it } from "vitest"
import plugin from "../index.ts"

describe("plugin skeleton", () => {
	it("exports a plugin function", () => {
		expect(typeof plugin).toBe("function")
	})
})
