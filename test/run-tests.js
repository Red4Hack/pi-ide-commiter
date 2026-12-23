#!/usr/bin/env node
/** Integration tests: RPC, agent, discovery, budget and git context gathering. */
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { PiRpcClient } = require("../out/rpc.js");
const { AgentManager } = require("../out/agent.js");
const { gatherCommitContext, parsePorcelain, NoChangesError } = require("../out/git.js");
const { sanitizeMessage, buildUserMessage, buildSystemPrompt } = require("../out/prompt.js");
const { resolveBudget } = require("../out/budget.js");
const { resolvePiPath, clearPiPathCache, PiNotFoundError } = require("../out/locate.js");

const STUB = path.join(__dirname, "stub-pi.js");
const quiet = () => {};
let passed = 0;
const failures = [];

async function test(name, fn) {
	try {
		await fn();
		passed++;
		console.log(`  ok  ${name}`);
	} catch (err) {
		failures.push({ name, err });
		console.log(`FAIL  ${name}\n      ${err.message}`);
	}
}

function baseConfig(overrides = {}) {
	return {
		piPath: STUB,
		provider: "",
		model: "",
		thinking: "off",
		extraArgs: [],
		timeoutMs: 8000,
		idleShutdownMs: 0,
		style: "conventional",
		includeBody: false,
		maxSubjectLength: 72,
		language: "english",
		customInstructions: "",
		systemPromptOverride: "",
		...overrides,
	};
}

function makeAgent(mode, overrides) {
	process.env.PI_STUB_MODE = mode;
	return new AgentManager(() => baseConfig(overrides), quiet);
}

const NO_BUDGET = { maxFiles: 0, maxFileDiffBytes: 0, maxTotalDiffBytes: 0 };
const FIXED_BUDGET = {
	maxFiles: 20,
	maxFileDiffBytes: 2000,
	maxTotalDiffBytes: 12000,
	recentCommitCount: 10,
};

function tmpRepo() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-commiter-test-"));
	const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "Test");
	git("commit", "-q", "--allow-empty", "-m", "chore: initial commit");
	return { dir, git };
}

(async () => {
	console.log("\n--- JSONL framing ---");

	await test("splits records on \\n only and survives U+2028 inside a JSON string", async () => {
		// Node's readline would break here — pi's docs warn about exactly this.
		const client = new PiRpcClient({ piPath: STUB, cwd: process.cwd(), systemPrompt: "s", log: quiet });
		const received = [];
		client.onEvent((e) => received.push(e));
		process.env.PI_STUB_MODE = "success";
		await client.start();
		// U+2028/U+2029 are valid inside JSON strings and show up in real diffs.
		const payload = "line1\u2028line2\u2029line3\r\nwith CR and a lone \u2028";
		await client.send({ type: "prompt", message: payload });
		await new Promise((r) => setTimeout(r, 500));
		const userMsg = received.find((e) => e.type === "message_end" && e.message.role === "user");
		assert.ok(userMsg, "user event never arrived");
		assert.strictEqual(userMsg.message.content[0].text, payload, "payload corrupted in round-trip");
		client.dispose();
	});

	await test("correlates responses by id under concurrency", async () => {
		const client = new PiRpcClient({ piPath: STUB, cwd: process.cwd(), systemPrompt: "s", log: quiet });
		await client.start();
		const results = await Promise.all([
			client.send({ type: "get_state" }),
			client.send({ type: "new_session" }),
			client.send({ type: "set_auto_retry", enabled: false }),
		]);
		assert.deepStrictEqual(
			results.map((r) => r.command),
			["get_state", "new_session", "set_auto_retry"],
		);
		assert.ok(results.every((r) => r.success));
		client.dispose();
	});

	console.log("\n--- minimal context ---");

	await test("passes the minimal-context flags to pi", async () => {
		const argvOut = path.join(os.tmpdir(), `pi-argv-${Date.now()}.json`);
		process.env.PI_STUB_ARGV_OUT = argvOut;
		process.env.PI_STUB_MODE = "success";
		const client = new PiRpcClient({ piPath: STUB, cwd: process.cwd(), systemPrompt: "sys", log: quiet });
		await client.start();
		const argv = JSON.parse(fs.readFileSync(argvOut, "utf8"));
		for (const flag of [
			"--no-tools",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			"--no-session",
			"--no-prompt-templates",
		]) {
			assert.ok(argv.includes(flag), `missing ${flag}`);
		}
		assert.ok(argv.includes("--system-prompt") && argv.includes("sys"), "system prompt not passed");
		client.dispose();
		delete process.env.PI_STUB_ARGV_OUT;
		fs.unlinkSync(argvOut);
	});

	await test("new_session prevents context leaking between generations", async () => {
		const agents = makeAgent("leak_check");
		const first = await agents.generate(process.cwd(), "PREVIOUS_MARKER first diff", () => false);
		assert.strictEqual(first, "first commit");
		const second = await agents.generate(process.cwd(), "second diff", () => false);
		assert.strictEqual(second, "SAW_PREVIOUS=false", "the second generation saw the first");
		agents.dispose();
	});

	console.log("\n--- error paths ---");

	await test("a provider error becomes a readable message instead of hanging", async () => {
		const agents = makeAgent("provider_error");
		await assert.rejects(
			() => agents.generate(process.cwd(), "diff", () => false),
			(err) => {
				assert.match(err.message, /CreditsError|No payment method/);
				return true;
			},
		);
		agents.dispose();
	});

	await test("a silent agent hits the timeout instead of hanging forever", async () => {
		const agents = makeAgent("hang", { timeoutMs: 1200 });
		const started = Date.now();
		await assert.rejects(() => agents.generate(process.cwd(), "diff", () => false), /did not answer/);
		assert.ok(Date.now() - started < 5000, "the timeout took too long");
		agents.dispose();
	});

	await test("cancellation aborts the generation", async () => {
		const agents = makeAgent("hang", { timeoutMs: 20000 });
		let cancelled = false;
		setTimeout(() => {
			cancelled = true;
		}, 300);
		await assert.rejects(() => agents.generate(process.cwd(), "diff", () => cancelled), /cancelled/);
		agents.dispose();
	});

	await test("a second generation for the same repository is refused", async () => {
		const agents = makeAgent("success");
		const first = agents.generate(process.cwd(), "one", () => false);
		await assert.rejects(() => agents.generate(process.cwd(), "two", () => false), /already being generated/);
		assert.strictEqual(await first, "feat(auth): add token refresh");
		await agents.generate(process.cwd(), "three", () => false); // the lock was released
		agents.dispose();
	});

	await test("pi dying mid-generation fails at once instead of waiting for the timeout", async () => {
		const agents = makeAgent("crash");
		await assert.rejects(() => agents.generate(process.cwd(), "diff", () => false), /pi process exited/);
		agents.dispose();
	});

	await test("restarting mid-generation fails at once", async () => {
		const agents = makeAgent("hang");
		await agents.ready(process.cwd());
		setTimeout(() => agents.restartAll(), 300);
		await assert.rejects(() => agents.generate(process.cwd(), "diff", () => false), /client disposed/);
	});

	await test("pi closing its stdin is an error, not an uncaught EPIPE", async () => {
		const agents = makeAgent("closed_stdin");
		await assert.rejects(
			() => agents.generate(process.cwd(), "x".repeat(500_000), () => false),
			/stdin|exited/,
		);
		agents.dispose();
	});

	await test("a missing pi executable gives an actionable error", async () => {
		const agents = makeAgent("success", { piPath: "/does/not/exist/pi" });
		await assert.rejects(
			() => agents.generate(process.cwd(), "diff", () => false),
			/pi-ide-commiter\.piPath/,
		);
		agents.dispose();
	});

	console.log("\n--- output cleanup ---");

	await test("strips markdown fences and preamble", async () => {
		const agents = makeAgent("fenced");
		const msg = await agents.generate(process.cwd(), "diff", () => false);
		assert.strictEqual(msg, "fix(api): handle empty payload");
		agents.dispose();
	});

	await test("sanitizeMessage covers the common variations", () => {
		assert.strictEqual(sanitizeMessage("```\nfeat: x\n```"), "feat: x");
		assert.strictEqual(sanitizeMessage('"feat: x"'), "feat: x");
		assert.strictEqual(sanitizeMessage("feat: x"), "feat: x");
		assert.strictEqual(sanitizeMessage("feat: x\n\nsome body"), "feat: x\n\nsome body");
		const sample = "feat: x\n\nExample:\n```js\nfoo()\n```\nDone";
		assert.strictEqual(sanitizeMessage(sample), sample, "a code sample in the body must survive");
		assert.strictEqual(sanitizeMessage("Sure! Here it is:\n\n```\nfeat: x\n```"), "feat: x");
	});

	console.log("\n--- git context ---");

	await test("prefers the staged set over the working tree", async () => {
		const { dir, git } = tmpRepo();
		fs.writeFileSync(path.join(dir, "staged.txt"), "staged content\n");
		fs.writeFileSync(path.join(dir, "unstaged.txt"), "must not appear\n");
		git("add", "staged.txt");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.strictEqual(ctx.staged, true);
		assert.deepStrictEqual(ctx.files, ["staged.txt"]);
		assert.ok(ctx.fileDiffs.some((d) => d.file === "staged.txt"));
		assert.ok(!ctx.fileDiffs.some((d) => d.file === "unstaged.txt"));
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("with nothing staged, includes untracked files as a real diff", async () => {
		const { dir } = tmpRepo();
		fs.writeFileSync(path.join(dir, "new.js"), "export const sum = (a, b) => a + b;\n");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.strictEqual(ctx.staged, false);
		const diff = ctx.fileDiffs.find((d) => d.file === "new.js");
		assert.ok(diff, "untracked file missing from the context");
		assert.ok(diff.diff.includes("sum"), "untracked file content missing");
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("lockfiles are listed by name, never by diff", async () => {
		const { dir, git } = tmpRepo();
		fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ x: "y".repeat(5000) }));
		fs.writeFileSync(path.join(dir, "src.js"), "const a = 1;\n");
		git("add", ".");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.ok(ctx.omitted.includes("package-lock.json"), "the lockfile should have been omitted");
		assert.ok(!ctx.fileDiffs.some((d) => d.file === "package-lock.json"), "lockfile diff leaked");
		assert.ok(ctx.fileDiffs.some((d) => d.file === "src.js"));
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("respects the total diff budget", async () => {
		const { dir, git } = tmpRepo();
		for (let i = 0; i < 10; i++) {
			fs.writeFileSync(path.join(dir, `f${i}.txt`), `line ${i}\n`.repeat(500));
		}
		git("add", ".");
		const ctx = await gatherCommitContext(dir, {
			maxFiles: 20,
			maxFileDiffBytes: 500,
			maxTotalDiffBytes: 1500,
			recentCommitCount: 10,
		});
		const total = ctx.fileDiffs.reduce((sum, d) => sum + d.diff.length, 0);
		assert.ok(total <= 1500 + 200, `budget exceeded: ${total}`);
		assert.strictEqual(ctx.truncated, true);
		assert.ok(ctx.statSummary.length > 0, "the stat summary should cover what was cut");
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("source ranks before tests/docs, generated files are listed by name, headers are stripped", async () => {
		const { dir, git } = tmpRepo();
		fs.mkdirSync(path.join(dir, "dist"));
		fs.writeFileSync(path.join(dir, "a.md"), "docs\n");
		fs.writeFileSync(path.join(dir, "a.test.js"), "t\n");
		fs.writeFileSync(path.join(dir, "dist", "x.js"), "gen\n");
		fs.writeFileSync(path.join(dir, "z.js"), "src\n");
		git("add", ".");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.deepStrictEqual(ctx.fileDiffs.map((d) => d.file), ["z.js", "a.test.js", "a.md"]);
		assert.ok(ctx.omitted.includes("dist/x.js"));
		assert.ok(!ctx.fileDiffs[0].diff.includes("index "), "header noise leaked");
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("a huge diff is cut at a hunk boundary and small ones stay whole", async () => {
		const { dir, git } = tmpRepo();
		const big = Array.from({ length: 400 }, (_, i) => `line ${i}`);
		fs.writeFileSync(path.join(dir, "big.txt"), big.join("\n") + "\n");
		fs.writeFileSync(path.join(dir, "small.txt"), "tiny\n");
		git("add", ".");
		git("commit", "-q", "-m", "base");
		for (const i of [5, 200, 380]) for (let k = 0; k < 10; k++) big[i + k] = `changed ${i + k}`;
		fs.writeFileSync(path.join(dir, "big.txt"), big.join("\n") + "\n");
		fs.writeFileSync(path.join(dir, "small.txt"), "tiny changed\n");
		git("add", ".");
		const ctx = await gatherCommitContext(dir, { maxFiles: 20, maxFileDiffBytes: 400, maxTotalDiffBytes: 1000, recentCommitCount: 0 });
		const small = ctx.fileDiffs.find((d) => d.file === "small.txt");
		const bigD = ctx.fileDiffs.find((d) => d.file === "big.txt");
		assert.ok(small && !small.diff.includes("truncated"), "small diff should stay whole");
		assert.ok(bigD.diff.includes("truncated") && bigD.diff.includes("@@"), "big diff should keep a whole hunk");
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("files matching .gitignore are listed by name, even when tracked", async () => {
		const { dir, git } = tmpRepo();
		fs.writeFileSync(path.join(dir, "secret.cfg"), "x=1\n");
		fs.writeFileSync(path.join(dir, "src.js"), "const a = 1;\n");
		git("add", "-f", "secret.cfg", "src.js");
		fs.writeFileSync(path.join(dir, ".gitignore"), "*.cfg\n");
		git("add", ".gitignore");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.ok(ctx.omitted.includes("secret.cfg"));
		assert.ok(!ctx.fileDiffs.some((d) => d.file === "secret.cfg"));
		assert.ok(ctx.fileDiffs.some((d) => d.file === "src.js"));
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("files inside a new untracked folder get a diff", async () => {
		const { dir } = tmpRepo();
		fs.mkdirSync(path.join(dir, "feat"));
		fs.writeFileSync(path.join(dir, "feat", "a.ts"), "export const a = 1;\n");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.deepStrictEqual(ctx.fileDiffs.map((d) => d.file), ["feat/a.ts"]);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("likely secrets are listed by name, even when renamed", async () => {
		const { dir, git } = tmpRepo();
		fs.writeFileSync(path.join(dir, "prod.pem"), "KEYDATA\n".repeat(20));
		git("add", ".");
		git("commit", "-q", "-m", "base");
		git("mv", "prod.pem", "renamed.txt");
		const names = [".env", ".env.local", "server.key", "id_rsa"];
		for (const name of names) fs.writeFileSync(path.join(dir, name), "KEYDATA\n");
		fs.writeFileSync(path.join(dir, "environment.ts"), "export {};\n");
		git("add", ".");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.ok(!buildUserMessage(ctx).includes("KEYDATA"), "secret content leaked");
		for (const name of [...names, "renamed.txt"]) assert.ok(ctx.omitted.includes(name), name);
		assert.deepStrictEqual(ctx.fileDiffs.map((d) => d.file), ["environment.ts"]);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("thousands of files do not blow up the prompt outside the diff budget", async () => {
		const { dir, git } = tmpRepo();
		for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(dir, `some_long_module_name_${i}.ts`), "x\n");
		git("add", ".");
		const message = buildUserMessage(await gatherCommitContext(dir, FIXED_BUDGET));
		assert.ok(message.length < 20_000, `prompt has ${message.length} chars`);
		assert.match(message, /and 880 more/);
		assert.match(message, /1000 files changed/);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("user git config does not alter the diff", async () => {
		const { dir, git } = tmpRepo();
		git("config", "color.ui", "always");
		git("config", "diff.external", "true");
		fs.writeFileSync(path.join(dir, "a.ts"), "x\n");
		git("add", ".");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.strictEqual(ctx.fileDiffs[0]?.diff, "new file mode 100644\n@@ -0,0 +1 @@\n+x");
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("brackets in a file name are not a glob", async () => {
		const { dir, git } = tmpRepo();
		fs.writeFileSync(path.join(dir, "[id].ts"), "bracket\n");
		fs.writeFileSync(path.join(dir, "i.ts"), "plain\n");
		git("add", ".");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.ok(!ctx.fileDiffs.find((d) => d.file === "[id].ts").diff.includes("plain"));
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("renames and deletions do not send the whole file", async () => {
		const { dir, git } = tmpRepo();
		fs.writeFileSync(path.join(dir, "old.ts"), "moved line\n".repeat(50));
		fs.writeFileSync(path.join(dir, "gone.ts"), "deleted line\n".repeat(50));
		git("add", ".");
		git("commit", "-q", "-m", "base");
		git("mv", "old.ts", "new.ts");
		git("rm", "-q", "gone.ts");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		const diffOf = (file) => ctx.fileDiffs.find((d) => d.file === file).diff;
		assert.match(diffOf("new.ts"), /rename from old\.ts/);
		assert.ok(!diffOf("new.ts").includes("moved line"));
		assert.match(diffOf("gone.ts"), /deleted file/);
		assert.ok(!diffOf("gone.ts").includes("deleted line"));
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("a source folder named build is not treated as generated", async () => {
		const { dir, git } = tmpRepo();
		fs.mkdirSync(path.join(dir, "src", "build"), { recursive: true });
		fs.writeFileSync(path.join(dir, "src", "build", "a.ts"), "x\n");
		git("add", ".");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		assert.deepStrictEqual(ctx.fileDiffs.map((d) => d.file), ["src/build/a.ts"]);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("a clean repository raises NoChangesError", async () => {
		const { dir } = tmpRepo();
		await assert.rejects(() => gatherCommitContext(dir, FIXED_BUDGET), NoChangesError);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("parsePorcelain handles renames", () => {
		const { files, untracked } = parsePorcelain("R  new.txt\0old.txt\0?? other.txt\0 M mod.txt\0");
		assert.deepStrictEqual(files, ["new.txt", "other.txt", "mod.txt"]);
		assert.ok(untracked.has("other.txt"));
	});

	await test("the prompt carries recent commits and the stat summary", async () => {
		const { dir, git } = tmpRepo();
		git("commit", "-q", "--allow-empty", "-m", "feat(x): repo style");
		fs.writeFileSync(path.join(dir, "a.txt"), "hi\n");
		git("add", ".");
		const ctx = await gatherCommitContext(dir, FIXED_BUDGET);
		const msg = buildUserMessage(ctx);
		assert.ok(msg.includes("feat(x): repo style"), "recent commits missing");
		assert.ok(msg.includes("Change summary"), "stat summary missing");
		assert.ok(msg.includes("a.txt"));
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await test("the system prompt changes with the style setting", () => {
		const conv = buildSystemPrompt(baseConfig());
		const plain = buildSystemPrompt(baseConfig({ style: "plain" }));
		assert.ok(conv.includes("<type>(<scope>)"));
		assert.ok(!plain.includes("<type>(<scope>)"));
		assert.ok(buildSystemPrompt(baseConfig()).includes("single line"));
		assert.ok(buildSystemPrompt(baseConfig({ includeBody: true })).includes("WHY"));
	});

	console.log("\n--- custom prompt ---");

	await test("custom instructions are appended and declared as taking precedence", () => {
		const base = buildSystemPrompt(baseConfig());
		const custom = buildSystemPrompt(
			baseConfig({ customInstructions: "Always prefix with the JIRA ticket." }),
		);
		assert.ok(custom.startsWith(base), "the built-in rules should still be there, first");
		assert.ok(custom.includes("Always prefix with the JIRA ticket."), "instructions missing");
		assert.match(custom, /conflict with the rules above, follow these/i);
	});

	await test("blank custom instructions change nothing", () => {
		assert.strictEqual(
			buildSystemPrompt(baseConfig({ customInstructions: "   \n  " })),
			buildSystemPrompt(baseConfig()),
		);
	});

	await test("a system prompt override replaces the built-in rules", () => {
		const overridden = buildSystemPrompt(
			baseConfig({ systemPromptOverride: "Reply with a haiku about the diff." }),
		);
		assert.ok(overridden.includes("haiku"));
		assert.ok(!overridden.includes("<type>(<scope>)"), "built-in rules leaked into the override");
	});

	await test("an override still gets the custom instructions on top", () => {
		const both = buildSystemPrompt(
			baseConfig({ systemPromptOverride: "Base rules.", customInstructions: "In German." }),
		);
		assert.ok(both.includes("Base rules."));
		assert.ok(both.includes("In German."));
	});

	await test("changing the prompt respawns the agent instead of reusing a stale process", async () => {
		// The process is spawned with --system-prompt, so a changed prompt must
		// not keep serving from the warm process.
		let instructions = "";
		process.env.PI_STUB_MODE = "success";
		const agents = new AgentManager(
			() => baseConfig({ customInstructions: instructions }),
			quiet,
		);
		const first = await agents.ready(process.cwd());
		instructions = "Now write in Portuguese.";
		const second = await agents.ready(process.cwd());
		assert.notStrictEqual(first.client, second.client, "reused the process with a stale prompt");
		agents.dispose();
	});

	console.log("\n--- manifest ---");

	await test("every command is self-identifying in menus that hide the category", () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
		for (const cmd of manifest.contributes.commands) {
			// The SCM "..." overflow shows only the title, never the category.
			assert.ok(
				cmd.title.startsWith("pi IDE Commiter:"),
				`${cmd.command} would show as a bare "${cmd.title}" in the overflow menu`,
			);
		}
	});

	await test("a repository cannot choose which executable runs", () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
		const props = Object.assign({}, ...manifest.contributes.configuration.map((c) => c.properties));
		for (const key of ["piPath", "extraArgs"]) {
			assert.strictEqual(props[`pi-ide-commiter.${key}`].scope, "machine", key);
		}
	});

	await test("no when-clause hides commands from the palette", () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
		const palette = manifest.contributes.menus.commandPalette ?? [];
		const gated = palette.filter((entry) => entry.when);
		assert.deepStrictEqual(
			gated,
			[],
			"a gated palette entry makes the extension look broken in a non-git folder",
		);
	});

	await test("menu entries and settings match the declared ids", () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
		const declared = new Set(manifest.contributes.commands.map((c) => c.command));
		for (const [menu, entries] of Object.entries(manifest.contributes.menus)) {
			for (const entry of entries) {
				if (!entry.command) continue;
				assert.ok(declared.has(entry.command), `${menu} references undeclared ${entry.command}`);
			}
		}
		for (const key of manifest.contributes.configuration.flatMap((c) => Object.keys(c.properties))) {
			assert.ok(key.startsWith("pi-ide-commiter."), `setting ${key} has the wrong prefix`);
		}
	});

	console.log("\n--- pi discovery ---");

	await test("an explicit valid path is accepted", async () => {
		clearPiPathCache();
		const found = await resolvePiPath(STUB, quiet);
		assert.strictEqual(found, STUB);
	});

	await test("an explicit invalid path blames the setting, not the search", async () => {
		clearPiPathCache();
		await assert.rejects(
			() => resolvePiPath("/path/that/does/not/exist/pi", quiet),
			/pi-ide-commiter\.piPath/,
		);
	});

	await test("finds pi even when PATH lacks it (the GUI-launcher case)", async () => {
		const realPi = await (async () => {
			try {
				clearPiPathCache();
				return await resolvePiPath("", quiet);
			} catch {
				return undefined;
			}
		})();
		if (!realPi) {
			console.log("      (skipped: pi is not installed on this machine)");
			return;
		}

		const savedPath = process.env.PATH;
		try {
			// Reproduces a GUI app environment: minimal PATH, no ~/.bun/bin.
			process.env.PATH = "/usr/bin:/bin";
			clearPiPathCache();
			const found = await resolvePiPath("", quiet);
			assert.ok(found, "did not find pi with a reduced PATH");
			assert.ok(fs.existsSync(found), `invalid path: ${found}`);
		} finally {
			process.env.PATH = savedPath;
			clearPiPathCache();
		}
	});

	await test("with no pi anywhere, the error is an actionable PiNotFoundError", async () => {
		const savedPath = process.env.PATH;
		const savedShell = process.env.SHELL;
		try {
			process.env.PATH = "/does/not/exist";
			process.env.SHELL = "/does/not/exist/shell";
			clearPiPathCache();
			await assert.rejects(
				() => resolvePiPath("", quiet),
				(err) => {
					assert.ok(err instanceof PiNotFoundError, "wrong error type");
					assert.match(err.message, /pi-ide-commiter\.piPath/);
					return true;
				},
			);
		} finally {
			process.env.PATH = savedPath;
			process.env.SHELL = savedShell;
			clearPiPathCache();
		}
	});

	await test("runs pi when node is only on the login shell's PATH", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-commiter-test-"));
		const shell = path.join(dir, "shell");
		fs.copyFileSync(STUB, path.join(dir, "pi"));
		fs.chmodSync(path.join(dir, "pi"), 0o755);
		fs.writeFileSync(
			shell,
			`#!/bin/sh\nPATH="${dir}:${path.dirname(process.execPath)}:/usr/bin:/bin"\neval "$2"\n`,
			{ mode: 0o755 },
		);
		const saved = { PATH: process.env.PATH, SHELL: process.env.SHELL };
		try {
			process.env.PATH = "/does/not/exist";
			process.env.SHELL = shell;
			for (const piPath of ["", path.join(dir, "pi")]) {
				clearPiPathCache();
				const agents = makeAgent("success", { piPath });
				const message = await agents.generate(os.tmpdir(), "diff", () => false);
				assert.strictEqual(message, "feat(auth): add token refresh");
				agents.dispose();
			}
		} finally {
			Object.assign(process.env, saved);
			clearPiPathCache();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	await test("a configured path is verified once, and again when it changes", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-commiter-test-"));
		const calls = path.join(dir, "calls");
		const pi = path.join(dir, "pi");
		fs.writeFileSync(pi, `#!/bin/sh\necho x >> "${calls}"\necho 1.0.0\n`, { mode: 0o755 });
		clearPiPathCache();
		await resolvePiPath(pi, quiet);
		await resolvePiPath(pi, quiet);
		assert.strictEqual(fs.readFileSync(calls, "utf8"), "x\n");
		assert.strictEqual(await resolvePiPath(STUB, quiet), STUB, "served the old path");
		clearPiPathCache();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	console.log("\n--- commit box ---");

	await test("asks before overwriting text typed during the generation, and can be cancelled", async () => {
		const { dir } = tmpRepo();
		fs.writeFileSync(path.join(dir, "a.ts"), "x\n");
		const inputBox = { value: "" };
		const repo = { rootUri: { fsPath: dir }, inputBox };
		const commands = {};
		let answer;
		let asked = 0;
		let progress;
		const disposable = { dispose() {} };
		const api = { repositories: [repo], getRepository: () => repo };
		const vscode = {
			Uri: { file: (fsPath) => ({ fsPath }) },
			ProgressLocation: { SourceControl: 1, Notification: 15 },
			extensions: { getExtension: () => ({ isActive: true, exports: { enabled: true, getAPI: () => api } }) },
			commands: { registerCommand: (id, fn) => ((commands[id] = fn), disposable) },
			workspace: {
				getConfiguration: () => ({
					get: (key, fallback) => ({ piPath: STUB, warmOnStartup: false })[key] ?? fallback,
				}),
				onDidChangeConfiguration: () => disposable,
			},
			window: {
				createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
				showErrorMessage: async (message) => assert.fail(message),
				showWarningMessage: async () => (asked++, answer),
				withProgress: async (options, task) => {
					progress = options;
					const running = task({}, { isCancellationRequested: false });
					inputBox.value = "typed meanwhile";
					await running;
				},
			},
		};
		const Module = require("node:module");
		const load = Module._load;
		Module._load = (id, ...rest) => (id === "vscode" ? vscode : load(id, ...rest));
		process.env.PI_STUB_MODE = "success";
		const extension = require("../out/extension.js");
		Module._load = load;
		extension.activate({ subscriptions: [] });

		await commands["pi-ide-commiter.generate"]();
		assert.strictEqual(asked, 1);
		assert.strictEqual(inputBox.value, "typed meanwhile", "the user's text was lost");
		assert.deepStrictEqual([progress.location, progress.cancellable], [15, true]);

		inputBox.value = "";
		answer = "Replace";
		await commands["pi-ide-commiter.generate"]();
		assert.strictEqual(inputBox.value, "feat(auth): add token refresh");
		extension.deactivate();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	console.log("\n--- automatic budget ---");

	await test("the budget scales with the context window", () => {
		const small = resolveBudget(NO_BUDGET, 32768);
		const large = resolveBudget(NO_BUDGET, 262144);
		assert.ok(large.maxTotalDiffBytes > small.maxTotalDiffBytes, "it did not scale");
		assert.ok(large.maxFileDiffBytes > small.maxFileDiffBytes);
		assert.ok(small.maxTotalDiffBytes >= 16000, "floor not respected");
		assert.ok(resolveBudget(NO_BUDGET, 10_000_000).maxTotalDiffBytes <= 120000, "ceiling not respected");
		assert.strictEqual(large.auto, true);
	});

	await test("an explicit value beats the automatic one, field by field", () => {
		const b = resolveBudget({ maxFiles: 5, maxFileDiffBytes: 0, maxTotalDiffBytes: 9000 }, 262144);
		assert.strictEqual(b.maxFiles, 5);
		assert.strictEqual(b.maxTotalDiffBytes, 9000);
		assert.ok(b.maxFileDiffBytes > 0, "the automatic field should have been filled in");
		assert.strictEqual(b.auto, false);
	});

	await test("with no known model, falls back to a conservative window", () => {
		const b = resolveBudget(NO_BUDGET, undefined);
		assert.ok(b.maxTotalDiffBytes >= 16000);
		assert.strictEqual(b.contextWindow, undefined);
	});

	await test("the automatic budget is far larger than the old fixed 12000", () => {
		const b = resolveBudget(NO_BUDGET, 200000);
		assert.ok(b.maxTotalDiffBytes > 12000 * 5, `expected real headroom, got ${b.maxTotalDiffBytes}`);
	});

	console.log("\n--- model catalog ---");

	await test("lists pi's models for the picker", async () => {
		const agents = makeAgent("success");
		const models = await agents.listModels(process.cwd());
		assert.strictEqual(models.length, 3);
		assert.deepStrictEqual([...new Set(models.map((m) => m.provider))].sort(), ["acme", "zeta"]);
		assert.ok(models.every((m) => m.id && m.provider), "a model without id/provider passed the filter");
		agents.dispose();
	});

	await test("the active model comes from get_state and feeds the budget", async () => {
		const agents = makeAgent("success");
		const { model } = await agents.ready(process.cwd());
		assert.strictEqual(model.id, "big-model");
		assert.strictEqual(model.contextWindow, 200000);
		const b = resolveBudget(NO_BUDGET, model.contextWindow);
		assert.strictEqual(b.contextWindow, 200000);
		agents.dispose();
	});

	console.log(`\n${passed} passed, ${failures.length} failed\n`);
	process.exit(failures.length ? 1 : 0);
})();
