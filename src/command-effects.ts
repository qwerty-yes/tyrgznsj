/**
 * Directional shell analysis for task-level permission modes.
 *
 * `read_only` only needs to stop writes; `write_only` only needs to stop reads.
 * We therefore classify commands by the operations they clearly perform instead
 * of maintaining a narrow allowlist that rejects harmless read commands.
 */

export interface CommandEffects {
	reads: boolean
	writes: boolean
}

function mergeEffects(target: CommandEffects, source: CommandEffects): void {
	if (source.reads) target.reads = true
	if (source.writes) target.writes = true
}

const WRITE_COMMAND_VERBS: ReadonlySet<string> = new Set([
	// POSIX / cmd
	"rm", "rmdir", "mv", "cp", "mkdir", "md", "touch", "tee", "truncate", "dd", "shred",
	"ln", "link", "unlink", "chmod", "chown", "chgrp", "install", "patch", "mktemp",
	"mkfifo", "mknod", "rsync", "scp", "sftp", "rename", "ren", "copy", "move", "xcopy",
	"robocopy", "zip", "unzip", "gzip", "gunzip", "vim", "vi", "nano", "emacs", "code", "subl", "notepad",
	"kill", "pkill", "killall", "reboot", "shutdown", "systemctl", "service",
	// PowerShell write cmdlets and aliases
	"set-content", "add-content", "clear-content", "out-file", "new-item", "remove-item",
	"move-item", "copy-item", "rename-item", "set-item", "set-itemproperty", "new-itemproperty",
	"remove-itemproperty", "clear-item", "clear-itemproperty", "set-acl", "export-csv",
	"export-clixml", "export-pfxcertificate", "tee-object", "start-transcript", "stop-transcript",
	"set-executionpolicy", "compress-archive", "expand-archive", "install-module",
	"uninstall-module", "update-module", "register-scheduledtask", "unregister-scheduledtask",
	"enable-scheduledtask", "disable-scheduledtask", "start-scheduledtask", "stop-scheduledtask",
	"start-service", "stop-service", "restart-service", "set-service", "new-service",
	"remove-service", "start-process", "stop-process", "set-process",
	"ni", "ac", "clc", "sc", "oh", "ri", "del", "erase", "rd", "mi", "cpi", "rni",
])

const READ_SOURCE_VERBS: ReadonlySet<string> = new Set([
	"cp", "mv", "rsync", "scp", "copy", "move", "xcopy", "robocopy", "zip", "unzip",
	"gzip", "gunzip", "install", "copy-item", "move-item", "cpi", "mi",
])

const READ_COMMAND_VERBS: ReadonlySet<string> = new Set([
	// POSIX
	"cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag", "ack",
	"ls", "dir", "tree", "pwd", "wc", "sort", "uniq", "diff", "cmp", "comm", "file", "stat",
	"du", "df", "which", "where", "whereis", "type", "uname", "whoami", "id", "date", "cal",
	"uptime", "ps", "env", "printenv", "jq", "awk", "gawk", "cut", "tr", "nl", "tac", "rev",
	"strings", "xxd", "hexdump", "od", "base64", "md5sum", "sha1sum", "sha256sum", "sha512sum",
	"shasum", "cksum", "readlink", "realpath", "basename", "dirname", "locate", "bat", "fd",
	"findstr", "curl", "wget",
	// PowerShell read cmdlets and aliases
	"get-childitem", "gci", "get-content", "gc", "get-item", "gi", "get-itemproperty", "gp",
	"get-acl", "get-filehash", "select-string", "sls", "test-path", "resolve-path", "rvpa",
	"get-location", "gl", "get-date", "get-process", "gps", "get-command", "gcm", "get-member",
	"gm", "get-service", "gsv", "get-variable", "gv", "get-module", "gmo", "get-psdrive", "gdr",
	"get-help", "help", "man",
])

const INLINE_SHELL_VERBS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "ksh", "dash", "fish", "pwsh", "powershell", "cmd"])
const INLINE_SCRIPT_VERBS: ReadonlySet<string> = new Set(["python", "python3", "py", "node", "nodejs", "deno", "bun", "perl", "ruby"])
const WRAPPER_VERBS: ReadonlySet<string> = new Set(["env", "command", "nohup", "time", "nice", "exec", "builtin", "stdbuf", "call"])

const GIT_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"add", "commit", "push", "pull", "fetch", "merge", "rebase", "reset", "checkout", "switch",
	"restore", "cherry-pick", "revert", "init", "clone", "clean", "apply", "am", "mv", "rm", "gc",
	"prune", "repack", "maintenance", "update-ref", "symbolic-ref", "worktree",
])
const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"status", "log", "diff", "show", "ls-files", "ls-tree", "ls-remote", "rev-parse", "cat-file",
	"grep", "blame", "describe", "shortlog", "show-ref", "name-rev", "merge-base", "rev-list",
	"count-objects", "fsck", "whatchanged", "version", "help",
])

const PACKAGE_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"install", "i", "add", "remove", "rm", "uninstall", "purge", "autoremove", "update", "upgrade",
	"dist-upgrade", "ci", "link", "unlink", "publish", "pack", "init", "create", "dedupe", "prune",
	"rebuild", "version", "del", "tap", "require", "clean",
])
const PACKAGE_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"list", "ls", "view", "info", "show", "search", "outdated", "audit", "why", "explain",
	"root", "bin", "prefix", "help", "freeze", "check", "deps", "query", "policy",
])

const SHELL_BLOCK_WRITE =
	/\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rmSync|unlinkSync|mkdirSync|renameSync|copyFileSync|createWriteStream)\b|\b(?:rm|unlink|mkdir|rename|copyFile|writeFile)\s*\(|\bchild_process\b|\bexecSync\b|\bspawnSync\b|\bBun\.write\b|\bDeno\.(?:write|create|remove|rename|mkdir)\w*/i
const SHELL_BLOCK_READ =
	/\b(?:readFile|readFileSync|readdir|readdirSync|createReadStream|statSync|existsSync|lstatSync|realpathSync)\b|\b(?:fetch|readline)\s*\(/i

const PYTHON_WRITE =
	/open\s*\([^)]*,\s*['"][^'"]*[wax+][^'"]*['"][^)]*\)|\.\s*(?:write|write_text|write_bytes|writelines|mkdir|makedirs|unlink|rmdir|remove|rename|replace|touch|truncate|chmod|chown|save|savefig)\s*\(|\bos\s*\.\s*(?:remove|unlink|rename|replace|mkdir|makedirs|rmdir|removedirs|system|popen|chmod|chown|truncate|symlink|link|open)\s*\(|\bshutil\s*\.\s*(?:rmtree|move|copy|copy2|copytree|copyfile|copyfileobj|make_archive)\s*\(|\bsubprocess\b|\b(?:eval|exec|compile|__import__)\s*\(|\.\s*dump\s*\(/i
const PYTHON_READ =
	/\.\s*(?:read|readline|readlines|read_text|read_bytes|load)\s*\(|\b(?:pdfplumber|fitz|pypdf|PyPDF2)\b|\bfind_spec\s*\(|\bos\s*\.\s*(?:listdir|walk|scandir|stat|listdir|path\.exists|path\.isfile|path\.isdir)\s*\(|\bglob\s*\.\s*glob\s*\(|\.\s*(?:iterdir|glob|exists|is_file|is_dir)\s*\(/i

function isDiscardTarget(target: string): boolean {
	const normalized = target.replace(/^["']|["']$/g, "").toLowerCase()
	return normalized === "/dev/null" || normalized === "nul" || normalized === "$null" || normalized === "&1" || normalized === "&2"
}

function readBalancedParen(command: string, start: number): { inner: string; end: number } | undefined {
	let depth = 1
	let quote: '"' | "'" | undefined
	for (let i = start; i < command.length; i += 1) {
		const char = command[i]!
		if (quote !== undefined) {
			if (char === quote) quote = undefined
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			continue
		}
		if (char === "(") depth += 1
		else if (char === ")") {
			depth -= 1
			if (depth === 0) return { inner: command.slice(start, i), end: i }
		}
	}
	return undefined
}

function readBacktick(command: string, start: number): { inner: string; end: number } | undefined {
	for (let i = start; i < command.length; i += 1) {
		if (command[i] === "`") return { inner: command.slice(start, i), end: i }
	}
	return undefined
}

function readShellWord(command: string, start: number): { word: string; end: number } {
	let i = start
	while (i < command.length && /\s/.test(command[i]!)) i += 1
	let word = ""
	let quote: '"' | "'" | undefined
	for (; i < command.length; i += 1) {
		const char = command[i]!
		if (quote !== undefined) {
			if (char === quote) {
				quote = undefined
				continue
			}
			word += char
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			continue
		}
		if (/\s/.test(char) || ";|&<>".includes(char)) break
		word += char
	}
	return { word, end: i - 1 }
}

function splitShellStages(command: string, effects: CommandEffects, depth: number): string[] {
	const stages: string[] = []
	let current = ""
	let quote: '"' | "'" | undefined
	const flush = (): void => {
		const stage = current.trim()
		if (stage.length > 0) stages.push(stage)
		current = ""
	}
	for (let i = 0; i < command.length; i += 1) {
		const char = command[i]!
		if (char === "\n" || char === "\r") {
			if (quote === undefined) flush()
			else current += " "
			continue
		}
		if (quote !== undefined) {
			if (char === "\\" && quote === '"' && i + 1 < command.length) {
				current += char + command[i + 1]!
				i += 1
				continue
			}
			if (char === quote) {
				quote = undefined
				current += char
				continue
			}
			if (quote === '"' && char === "$" && command[i + 1] === "(") {
				const nested = readBalancedParen(command, i + 2)
				if (nested !== undefined) {
					mergeEffects(effects, analyzeShellCommand(nested.inner, depth + 1))
					i = nested.end
					continue
				}
			}
			if (quote === '"' && char === "`") {
				const nested = readBacktick(command, i + 1)
				if (nested !== undefined) {
					mergeEffects(effects, analyzeShellCommand(nested.inner, depth + 1))
					i = nested.end
					continue
				}
			}
			current += char
			continue
		}
		if (char === "\\" && i + 1 < command.length) {
			current += char + command[i + 1]!
			i += 1
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			current += char
			continue
		}
		if (char === "$" && command[i + 1] === "(") {
			const nested = readBalancedParen(command, i + 2)
			if (nested !== undefined) {
				mergeEffects(effects, analyzeShellCommand(nested.inner, depth + 1))
				i = nested.end
				continue
			}
		}
		if (char === "`") {
			const nested = readBacktick(command, i + 1)
			if (nested !== undefined) {
				mergeEffects(effects, analyzeShellCommand(nested.inner, depth + 1))
				i = nested.end
				continue
			}
		}
		if (char === ">" || char === "<") {
			const redirectStart = i
			let op = char
			let j = i + 1
			if (command[j] === char) {
				op += char
				j += 1
			}
			if (char === "<" && op === "<<" && command[j] === "<") {
				op = "<<<"
				j += 1
			}
			// File-descriptor duplication (`2>&1`, `>&2`, `>&-`) is not a file write.
			if (char === ">" && command[j] === "&") {
				let k = j + 1
				while (k < command.length && (command[k] === "-" || /[0-9]/.test(command[k]!))) k += 1
				i = k - 1
				continue
			}
			const target = readShellWord(command, j)
			if (char === ">" && !isDiscardTarget(target.word)) effects.writes = true
			if (op === "<" && !isDiscardTarget(target.word)) effects.reads = true
			i = Math.max(redirectStart, target.end)
			if (target.end < redirectStart) current += char
			continue
		}
		if (char === "(" || char === ")" || char === "{" || char === "}") {
			flush()
			continue
		}
		if (char === "|" || char === ";" || char === "&") {
			if (command[i + 1] === char) i += 1
			flush()
			continue
		}
		current += char
	}
	flush()
	return stages
}

function tokenizeShellStage(stage: string): string[] {
	const tokens: string[] = []
	let token = ""
	let quote: '"' | "'" | undefined
	let hasToken = false
	for (let i = 0; i < stage.length; i += 1) {
		const char = stage[i]!
		if (quote !== undefined) {
			if (char === quote) {
				quote = undefined
				continue
			}
			token += char
			hasToken = true
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			hasToken = true
			continue
		}
		if (/\s/.test(char)) {
			if (hasToken) {
				tokens.push(token)
				token = ""
				hasToken = false
			}
			continue
		}
		token += char
		hasToken = true
	}
	if (hasToken) tokens.push(token)
	return tokens
}

function normalizeVerb(token: string): string {
	let verb = token.trim().toLowerCase()
	verb = verb.replace(/^[&!]+/, "")
	const slash = Math.max(verb.lastIndexOf("/"), verb.lastIndexOf("\\"))
	if (slash >= 0) verb = verb.slice(slash + 1)
	verb = verb.replace(/\.(?:exe|cmd|bat)$/, "")
	return verb
}

function isWriteMethodToken(verb: string): boolean {
	return (
		/::(?:writeall\w*|appendall\w*|createdirectory|createtext|create|delete|move|copy|setattributes)$/i.test(verb) ||
		/\.(?:write\w*|append\w*|create\w*|delete|move|copy|rename|mkdir|unlink|remove|replace)$/i.test(verb)
	)
}

function isReadMethodToken(verb: string): boolean {
	return /::(?:readall\w*|openread|exists|enumerate\w*|getfiles|getdirectories)$/i.test(verb) || /\.(?:read\w*|load\w*)$/i.test(verb)
}

function inlineCodeArg(args: readonly string[], flags: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!.toLowerCase()
		if (flags.includes(arg)) {
			const code = args.slice(i + 1).join(" ").trim()
			return code.length > 0 ? code : undefined
		}
	}
	return undefined
}

function analyzeInlineCode(verb: string, code: string): CommandEffects {
	const effects: CommandEffects = { reads: false, writes: false }
	if (verb.startsWith("python") || verb === "py") {
		effects.writes = PYTHON_WRITE.test(code)
		const withoutWriteOpen = code.replace(/open\s*\([^)]*,\s*['"][^'"]*[wax][^'"]*['"][^)]*\)/gi, "")
		effects.reads = /\bopen\s*\(/i.test(withoutWriteOpen) || PYTHON_READ.test(withoutWriteOpen)
		return effects
	}
	if (verb === "node" || verb === "nodejs" || verb === "deno" || verb === "bun") {
		effects.writes = SHELL_BLOCK_WRITE.test(code)
		effects.reads = SHELL_BLOCK_READ.test(code)
		return effects
	}
	effects.writes = /\b(?:unlink|rmtree|mkdir|rename|system|exec)\b|open\s*\([^)]*['"][^'"]*[>+][^'"]*['"]/i.test(code)
	effects.reads = /\bopen\s*\(|readline\b|\bgets\b|\bFile\.read\b/i.test(code)
	return effects
}

function analyzeGit(args: readonly string[]): CommandEffects {
	const effects: CommandEffects = { reads: false, writes: false }
	let i = 0
	while (i < args.length) {
		const arg = args[i]!
		if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") {
			i += 2
			continue
		}
		if (arg.startsWith("-")) {
			i += 1
			continue
		}
		break
	}
	const sub = args[i]?.toLowerCase()
	if (sub === undefined) {
		effects.reads = true
		return effects
	}
	const rest = args.slice(i + 1)
	if (GIT_WRITE_SUBCOMMANDS.has(sub)) {
		effects.writes = true
		if (sub === "pull" || sub === "fetch" || sub === "clone") effects.reads = true
		return effects
	}
	if (GIT_READ_SUBCOMMANDS.has(sub)) {
		effects.reads = true
		return effects
	}
	if (sub === "branch" || sub === "tag") {
		const mutates = rest.some((arg) => !arg.startsWith("-")) || rest.some((arg) => /^-[dDmM]$/.test(arg))
		if (mutates) effects.writes = true
		else effects.reads = true
		return effects
	}
	if (sub === "remote") {
		const action = rest.find((arg) => !arg.startsWith("-"))?.toLowerCase()
		if (action !== undefined && ["add", "remove", "rm", "rename", "set-url", "set-head", "prune", "update"].includes(action)) {
			effects.writes = true
		} else {
			effects.reads = true
		}
		return effects
	}
	if (sub === "config") {
		const writeFlags = ["--unset", "--unset-all", "--replace-all", "--add", "--rename-section", "--remove-section"]
		const readFlags = ["--get", "--get-all", "--get-regexp", "--list", "-l"]
		const operands = rest.filter((arg) => !arg.startsWith("-"))
		const writes = rest.some((arg) => writeFlags.includes(arg)) || (!rest.some((arg) => readFlags.includes(arg)) && operands.length >= 2)
		if (writes) effects.writes = true
		else effects.reads = true
		return effects
	}
	if (sub === "stash") {
		const action = rest.find((arg) => !arg.startsWith("-"))?.toLowerCase()
		if (action !== undefined && ["list", "show"].includes(action)) effects.reads = true
		else effects.writes = true
		return effects
	}
	// Unknown git subcommands (including aliases) are treated as write-capable.
	effects.writes = true
	effects.reads = true
	return effects
}

function analyzePackageManager(args: readonly string[]): CommandEffects {
	const effects: CommandEffects = { reads: false, writes: false }
	let i = 0
	while (i < args.length && args[i]!.startsWith("-")) i += 1
	const sub = args[i]?.toLowerCase()
	if (sub === undefined) {
		effects.reads = true
		return effects
	}
	if (PACKAGE_WRITE_SUBCOMMANDS.has(sub)) {
		effects.writes = true
		return effects
	}
	if (PACKAGE_READ_SUBCOMMANDS.has(sub)) {
		effects.reads = true
		return effects
	}
	if (sub === "run" || sub === "run-script" || sub === "test" || sub === "start") {
		const script = args.slice(i + 1).find((arg) => !arg.startsWith("-"))?.toLowerCase() ?? ""
		effects.reads = true
		if (/^(?:build|compile|dist|format|fix|clean|install|generate|gen|release|deploy)/.test(script)) effects.writes = true
	}
	return effects
}

function analyzeFind(args: readonly string[]): CommandEffects {
	const effects: CommandEffects = { reads: true, writes: false }
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!.toLowerCase()
		if (arg === "-delete") effects.writes = true
		if (arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir") {
			const inner: string[] = []
			for (let j = i + 1; j < args.length; j += 1) {
				if (args[j] === ";" || args[j] === "+") break
				inner.push(args[j]!)
			}
			if (inner.length > 0) mergeEffects(effects, analyzeStageTokens(inner, 0))
		}
	}
	return effects
}

function analyzeStageTokens(rawTokens: readonly string[], depth: number): CommandEffects {
	const effects: CommandEffects = { reads: false, writes: false }
	if (rawTokens.length === 0 || depth > 6) return effects
	let tokens = rawTokens.map((token) => token.trim()).filter((token) => token.length > 0)
	while (tokens.length > 0) {
		const token = tokens[0]!
		if (token === "{" || token === "}" || token === "!" || token === "&") {
			tokens = tokens.slice(1)
			continue
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
			tokens = tokens.slice(1)
			continue
		}
		if (/^\$.*=/.test(token) || /^\[.*\].*=/.test(token)) {
			if (isWriteMethodToken(token.toLowerCase())) effects.writes = true
			return effects
		}
		break
	}
	if (tokens.length === 0) return effects

	let verb = normalizeVerb(tokens[0]!)
	let args = tokens.slice(1)
	while (WRAPPER_VERBS.has(verb) && args.length > 0) {
		const next = args.findIndex((arg) => !arg.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg))
		if (next === -1) return effects
		args = args.slice(next)
		verb = normalizeVerb(args[0]!)
		args = args.slice(1)
	}

	if (isWriteMethodToken(verb)) effects.writes = true
	if (isReadMethodToken(verb)) effects.reads = true
	if (effects.writes || effects.reads) return effects

	if (verb === "echo" || verb === "printf" || verb === "write-output" || verb === "write-host" || verb === "cd" || verb === "set-location" || verb === "chcp" || verb === "cls" || verb === "clear") {
		return effects
	}

	if (INLINE_SHELL_VERBS.has(verb)) {
		const code = inlineCodeArg(args, ["-c", "/c", "/command", "-command"])
		if (code !== undefined) return analyzeShellCommand(code, depth + 1)
		effects.reads = args.length > 0
		return effects
	}

	if (verb === "bun" && args.length > 0 && ["install", "add", "remove", "update", "run", "test", "x"].includes(args[0]!.toLowerCase())) {
		return analyzePackageManager(args)
	}

	if (INLINE_SCRIPT_VERBS.has(verb)) {
		const flags = verb.startsWith("python") || verb === "py" ? ["-c"] : verb === "perl" || verb === "ruby" ? ["-e"] : ["-e", "--eval"]
		const code = inlineCodeArg(args, flags)
		if (code !== undefined) return analyzeInlineCode(verb, code)
		if (args.includes("--version") || args.includes("-v") || args.includes("-V")) {
			effects.reads = true
			return effects
		}
		effects.reads = true
		return effects
	}

	if (verb === "git") return analyzeGit(args)
	if (["npm", "yarn", "pnpm", "bun", "apt", "apt-get", "brew", "dnf", "yum", "gem", "composer"].includes(verb)) {
		return analyzePackageManager(args)
	}
	if (verb === "find") return analyzeFind(args)
	if (verb === "xargs") {
		const inner = args.filter((arg) => !arg.startsWith("-"))
		if (inner.length > 0) return analyzeStageTokens(inner, depth + 1)
		return effects
	}
	if (verb === "sed") {
		effects.reads = true
		if (args.some((arg) => arg === "-i" || arg.startsWith("--in-place") || /^-[A-Za-z]*i/.test(arg))) effects.writes = true
		return effects
	}
	if (verb === "sort") {
		effects.reads = true
		if (args.some((arg) => arg === "-o" || arg.startsWith("--output"))) effects.writes = true
		return effects
	}
	if (verb === "uniq") {
		effects.reads = true
		const operands = args.filter((arg) => !arg.startsWith("-"))
		if (operands.length >= 2) effects.writes = true
		return effects
	}
	if (verb === "awk" || verb === "gawk") {
		effects.reads = true
		if (args.some((arg) => /\bsystem\s*\(/.test(arg) || /\bprint\b[^;]*>/.test(arg))) effects.writes = true
		return effects
	}
	if (verb === "tar") {
		const flagText = args.join(" ").toLowerCase()
		const writing = /(?:^|\s)-[A-Za-z]*[cxru]/.test(flagText) || /--(?:create|extract|get|update|append)/.test(flagText) || /(?:^|\s)[cxru][a-z]*\s/.test(flagText)
		if (writing) effects.writes = true
		effects.reads = true
		return effects
	}
	if (verb === "curl") {
		effects.reads = true
		if (args.some((arg) => ["-o", "-O", "--output", "--remote-name", "--output-dir"].includes(arg) || arg.startsWith("--output="))) effects.writes = true
		return effects
	}
	if (verb === "wget") {
		effects.reads = true
		if (!args.some((arg) => arg === "-O" && args[args.indexOf(arg) + 1] === "-")) effects.writes = true
		return effects
	}
	if (verb === "tsc") {
		effects.reads = true
		if (!args.includes("--noEmit")) effects.writes = true
		return effects
	}
	if (verb === "pip" || verb === "pip3") {
		const sub = args.find((arg) => !arg.startsWith("-"))?.toLowerCase()
		if (sub !== undefined && ["install", "uninstall", "download"].includes(sub)) effects.writes = true
		else effects.reads = true
		return effects
	}
	if (verb === "cargo") {
		const sub = args.find((arg) => !arg.startsWith("-"))?.toLowerCase()
		if (sub !== undefined && ["metadata", "search", "tree", "version"].includes(sub)) effects.reads = true
		else {
			effects.reads = true
			effects.writes = true
		}
		return effects
	}
	if (verb === "go") {
		const sub = args.find((arg) => !arg.startsWith("-"))?.toLowerCase()
		if (sub !== undefined && ["version", "env", "list", "doc"].includes(sub)) effects.reads = true
		else {
			effects.reads = true
			effects.writes = true
		}
		return effects
	}
	if (verb === "docker") {
		const sub = args.find((arg) => !arg.startsWith("-"))?.toLowerCase()
		if (sub !== undefined && ["ps", "images", "logs", "inspect", "version", "info", "stats"].includes(sub)) effects.reads = true
		else effects.writes = true
		return effects
	}
	if (verb === "make" || verb === "ninja" || verb === "rustc" || verb === "gcc" || verb === "g++" || verb === "clang" || verb === "javac") {
		effects.reads = true
		effects.writes = true
		return effects
	}
	if (verb === "invoke-expression" || verb === "iex") {
		effects.reads = true
		effects.writes = true
		return effects
	}
	if (["invoke-webrequest", "iwr", "invoke-restmethod", "irm"].includes(verb)) {
		effects.reads = true
		if (args.some((arg) => arg.toLowerCase() === "-outfile")) effects.writes = true
		return effects
	}

	if (WRITE_COMMAND_VERBS.has(verb)) effects.writes = true
	if (READ_SOURCE_VERBS.has(verb)) effects.reads = true
	if (READ_COMMAND_VERBS.has(verb)) effects.reads = true
	return effects
}

export function analyzeShellCommand(command: string, depth = 0): CommandEffects {
	const effects: CommandEffects = { reads: false, writes: false }
	if (depth > 6) return { reads: true, writes: true }
	const stages = splitShellStages(command, effects, depth)
	for (const stage of stages) {
		mergeEffects(effects, analyzeStageTokens(tokenizeShellStage(stage), depth))
	}
	return effects
}

export function isWriteRelatedCommand(command: string): boolean {
	return analyzeShellCommand(command).writes
}

export function isReadRelatedCommand(command: string): boolean {
	return analyzeShellCommand(command).reads
}
