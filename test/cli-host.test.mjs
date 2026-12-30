// Exercise real Pi UI code in a fresh home. Only the loopback model receives requests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { buildCliHost } from "../scripts/build-cli-host.mjs";
import { renderRegistry } from "../scripts/gen-static-registry.mjs";
import { binaries, root, runTerminal, startServer } from "./conformance/harness.mjs";

async function fixture(t, answers) {
	const cwd = sandbox(t);
	const turns = answers.map((answer) => typeof answer === "string" ? { text: [answer] } : answer);
	const server = await startServer(turns, cwd);
	t.after(() => server.stop());
	const agent = join(cwd, "agent");
	const provider = {
		baseUrl: server.baseUrl, api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture-model" }],
	};
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: provider } }));
	const env = {
		HOME: cwd, USERPROFILE: cwd, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
		PI_CODING_AGENT_DIR: agent, PI_SCRIPTC_NODE: process.execPath, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
		LANG: "C.UTF-8", TERM: "xterm-256color", NO_COLOR: "1",
	};
	return { cwd, env, server };
}

const flags = [
	"--provider", "fixture", "--model", "fixture-model", "--no-context-files", "--no-skills",
	"--no-mcp",
];

test("relocated CLI host runs private bundles and fresh TypeScript extensions without node_modules", async (t) => {
	const { cwd, env, server } = await fixture(t, ["relocated-answer", "disabled-answer", "forked-answer"]);
	const source = join(root, "upstream/pi/packages/coding-agent");
	const dir = join(cwd, "build");
	const pkg = join(dir, "pi-package");
	mkdirSync(pkg, { recursive: true });
	for (const name of ["package.json", "README.md", "CHANGELOG.md"]) cpSync(join(source, name), join(pkg, name));
	for (const assets of ["assets", "theme"]) {
		cpSync(join(source, "src/modes/interactive", assets), join(pkg, "dist/modes/interactive", assets), { recursive: true });
	}
	// A private bundle has its own generated entry and enables those factories by default.
	const worker = join(root, "src/worker/main.ts").split(sep).join("/");
	const entry = join(cwd, "private.ts");
	const wordCount = join(cwd, "word-count.ts");
	cpSync(join(root, "extensions/static/word-count.ts"), wordCount);
	writeFileSync(entry, [
		`import { main } from ${JSON.stringify(worker)};`,
		renderRegistry([{ name: "private-tool", path: "./word-count.ts" }], worker),
		"void main(process.argv.slice(2), STATIC_EXTENSIONS, true);",
	].join("\n"));
	await buildCliHost(dir, entry);
	rmSync(entry);
	rmSync(wordCount);
	const moved = join(cwd, "relocated app");
	renameSync(dir, moved);
	const cli = join(moved, "pi-package/dist/pi-cli-host.mjs");
	const extension = join(cwd, "dynamic.ts");
	writeFileSync(extension, `
		import { Type } from "typebox";
		import { Text } from "@earendil-works/pi-tui";
		import { getModel } from "@earendil-works/pi-ai";
		export default function (pi: any) {
			if (!Type || !Text || !getModel("openai", "gpt-4o")) throw new Error("missing Pi module or catalog");
			pi.on("before_agent_start", (e: any) => ({ systemPrompt: e.systemPrompt + " DYNAMIC_MARKER" }));
		}
	`);
	for (const [args, expected] of [[["-e", extension], "relocated-answer"], [["--no-extensions"], "disabled-answer"]]) {
		const r = spawnSync(process.execPath, [cli, ...flags, "--no-session", ...args, "-p", "hello"], {
			cwd, env, timeout: 30_000, encoding: "utf8",
		});
		assert.ifError(r.error);
		assert.equal(r.status, 0, r.stderr.slice(-1000));
		assert.equal(r.stdout.trim(), expected);
	}
	const [enabled, disabled] = await server.requests();
	assert.match(enabled.body.messages[0].content, /DYNAMIC_MARKER/);
	assert.ok(enabled.body.tools.some((tool) => tool.function.name === "word_count"));
	assert.ok(!disabled.body.tools.some((tool) => tool.function.name === "word_count"));

	const sourceSession = join(cwd, "legacy.jsonl");
	const timestamp = "2026-01-02T00:00:00.000Z";
	const jsonl = [
		{ type: "session", id: "original", cwd, version: 1, timestamp },
		{ type: "message", timestamp, message: { role: "user", content: "question-before-fork", timestamp: 1 } },
	].map((line) => JSON.stringify(line)).join("\n");
	writeFileSync(sourceSession, jsonl);
	const fork = spawnSync(process.execPath, [cli, ...flags, "--fork", sourceSession, "-p", "another question"], {
		cwd, env, timeout: 30_000, encoding: "utf8",
	});
	assert.ifError(fork.error);
	assert.equal(fork.status, 0, fork.stderr.slice(-1000));
	assert.match(fork.stdout, /forked-answer/);
	assert.equal(readFileSync(sourceSession, "utf8"), jsonl);
	assert.match(JSON.stringify((await server.requests())[2].body.messages), /question-before-fork/);
});

// util-linux script gives both stdin and stdout a TTY. All argument text below is
// fixed. The executable paths and temporary directory can contain spaces.
const hasPty = process.platform === "linux" &&
	spawnSync("script", ["--version"], { encoding: "utf8" }).stdout?.includes("util-linux");
function sandbox(t) {
	const home = mkdtempSync(join(tmpdir(), "pi terminal-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	mkdirSync(join(home, "agent"));
	return home;
}

// Use fixed commands only. runTerminal also checks that normal exit restores the terminal settings.
function terminal(runtime, home, args, steps, { nodeHost = false, timeoutMs } = {}) {
	return runTerminal([runtime === "node" ? '"$NODE"' : "", '"$WORKER"', args].join(" "), steps, {
		cwd: home,
		timeoutMs,
		env: {
			HOME: home, TMPDIR: home, PATH: nodeHost ? process.env.PATH : join(home, "empty"), LANG: "C.UTF-8", NO_COLOR: "1",
			WORKER: binaries[runtime], NODE: process.execPath, PI_CODING_AGENT_DIR: join(home, "agent"),
			PI_SCRIPTC_NODE: nodeHost ? process.execPath : join(home, "missing-node"),
			PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
		},
	});
}

const call = (name, args) => ({ id: `call-${name}`, name, arguments: args });

for (const runtime of ["node", "native"]) {
	const required = runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1";
	const skip = !hasPty || (!required && !existsSync(binaries[runtime]));
	const args = [...flags, "--no-extensions --static-extensions word-count", '--session-dir "$HOME/sessions"'].join(" ");
	test(`${runtime} uses the packaged Node CLI only on explicit --node-tui`, { skip }, async (t) => {
		const { env, server } = await fixture(t, ["node-ui-answer"]);
		await terminal(runtime, env.HOME, args + ' --node-tui --run-manifest "$HOME/manifest.json" hello', [
			["node-ui-answer", "\x04"],
		], { nodeHost: true });
		const manifest = JSON.parse(readFileSync(join(env.HOME, "manifest.json"), "utf8"));
		assert.equal(manifest.runtime, "node-cli");
		assert.equal(manifest.mode, "interactive");
		const [request] = await server.requests();
		assert.ok(request.body.tools.some((tool) => tool.function.name === "word_count"));
	});
	test(`${runtime} runs the TUI and resumes a saved conversation with Enter or cancels with Escape`, { skip }, async (t) => {
		const { env, server } = await fixture(t, ["answer-one", "answer-two"]);
		const first = await terminal(runtime, env.HOME, args + " --tui-mode regular question-one", [["answer-one", "\x04"]]);
		assert.match(first, /To resume this session/);
		const second = await terminal(runtime, env.HOME, args + " --resume -p question-two", [["question-one", "\r"]]);
		assert.match(second, /Resume Session/);
		assert.match(second, /answer-two/);
		const manifest = join(env.HOME, "cancel.json");
		writeFileSync(manifest, JSON.stringify({ extensions: { dynamicHost: "previous-run" } }));
		const cancel = await terminal(runtime, env.HOME, args + ' --resume --run-manifest "$HOME/cancel.json"', [["question-one", "\x1b"]]);
		assert.match(cancel, /No session selected/);
		const cancelled = JSON.parse(readFileSync(manifest, "utf8"));
		assert.equal(cancelled.runtime, runtime);
		assert.equal(cancelled.extensions.dynamicHost, null);
		const requests = await server.requests();
		assert.equal(requests.length, 2);
		for (const { body } of requests) assert.ok(body.tools.some((tool) => tool.function.name === "word_count"));
		const messages = requests[1].body.messages;
		assert.match(JSON.stringify(messages), /question-one.*answer-one.*question-two/);
	});

	test(`${runtime} launches with no arguments or accounts and accepts Ctrl+D without a CLI host`, { skip }, async (t) => {
		await terminal(runtime, sandbox(t), "", [["clear/exit", "\x04"]]);
	});

	test(`${runtime} displays a truncated shell result and the location of the full output`, {
		skip: skip || !existsSync("/bin/bash"),
	}, async (t) => {
		const display = await terminal(runtime, sandbox(t), "", [
			["clear/exit", '!printf "line-%s\\n" {1..2100}\r'],
			["Output truncated.", "\x04"],
		]);
		assert.match(display, /line-2100/);
		assert.match(display, /Full output:/);
	});

	for (const mode of ["regular", "fullscreen"]) test(`${runtime} runs the precompiled word_count extension tool in ${mode} mode`, { skip }, async (t) => {
		const { cwd, server } = await fixture(t, [
			{ toolCalls: [call("word_count", { text: "한글 테스트\none 😀" })] },
			"count-finished",
		]);
		await terminal(runtime, cwd, `${args} --tui-mode ${mode}`, [
			["clear/exit", "count words\r"],
			["count-finished", "\x04"],
		]);
		const requests = await server.requests();
		assert.equal(requests.length, 2);
		assert.deepEqual(requests[1].body.messages.at(-1), {
			role: "tool", tool_call_id: "call-word_count", content: "4 words, 2 lines, 13 characters",
		});
	});

	for (const mode of ["regular", "fullscreen"]) test(`${runtime} shows tool calls, their updates and results in ${mode} mode`, {
		skip: skip || !existsSync("/bin/bash"),
	}, async (t) => {
		const home = sandbox(t);
		const server = await startServer([
			{ text: ["Reading the note."], toolCalls: [call("read", { path: "note.txt" })] },
			{
				toolCalls: [
					call("edit", { path: "note.txt", edits: [{ oldText: "before", newText: "after" }] }),
					call("write", { path: "new.txt", content: "created\n" }),
				],
			},
			{ toolCalls: [call("bash", { command: "echo from-$((40 + 2))" })] },
			{ text: ["tools-finished"] },
		], home);
		t.after(() => server.stop());
		const fixture = {
			baseUrl: server.baseUrl, api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture-model" }],
		};
		writeFileSync(join(home, "agent", "models.json"), JSON.stringify({ providers: { fixture } }));
		writeFileSync(join(home, "note.txt"), "before\n");
		const display = await terminal(runtime, home, `--model fixture/fixture-model --no-session --tui-mode ${mode}`, [
			["clear/exit", "use the tools\r"],
			["tools-finished", "\x04"],
		]);
		assert.match(display, /from-42/);
		assert.equal(readFileSync(join(home, "note.txt"), "utf8"), "after\n");
		assert.equal(readFileSync(join(home, "new.txt"), "utf8"), "created\n");
		const results = (await server.requests()).at(-1).body.messages.filter((message) => message.role === "tool");
		assert.deepEqual(results.map((message) => message.tool_call_id), ["call-read", "call-edit", "call-write", "call-bash"]);
		assert.match(JSON.stringify(results.at(-1)), /from-42/);
	});

	test(`${runtime} stores API keys through /login without echoing them or starting a CLI host`, { skip }, async (t) => {
		const home = sandbox(t);
		const key = "local-fixture-test-key";
		const display = await terminal(runtime, home, "", [
			["clear/exit", "/login openai\r"],
			["Enter OpenAI API key", key.slice(0, 8)],
			["********", key.slice(8) + "\r"],
			["Saved API key for OpenAI", "\x04"],
		]);
		assert.ok(!display.includes(key.slice(0, 8)));
		const saved = JSON.parse(readFileSync(join(home, "agent/auth.json"), "utf8"));
		assert.equal(saved.openai.key, key);
		assert.equal(saved.openai.type, "api_key");
	});

	test(`${runtime} starts without refreshing an unrelated OAuth account or trusting the project`, { skip }, async (t) => {
		const home = sandbox(t);
		const auth = join(home, "agent", "auth.json");
		const contents = JSON.stringify({
			"openai-codex": { type: "oauth", access: "test-access", refresh: "test-refresh", expires: 1 },
		});
		writeFileSync(auth, contents);
		mkdirSync(join(home, ".pi"));
		writeFileSync(join(home, ".pi", "settings.json"), "{}");
		const display = await terminal(runtime, home, "", [["Do not trust", "\x1b"], ["not trusted", "\x04"]]);
		assert.doesNotMatch(display, /PI_SCRIPTC_NODE|test-access|test-refresh/);
		assert.equal(readFileSync(auth, "utf8"), contents);
	});

	test(`${runtime} renders links and images in new answers, resumed sessions and the changelog`, { skip }, async (t) => {
		// marked builds both in one function that scriptc once compiled to a throw. It ended the terminal.
		const { env, server } = await fixture(t, [
			'See [the guide](https://example.com/guide), [titled](https://example.com/titled "Title") and ![diagram](https://example.com/a.png).\n\n[Local memo](./memo.md) first-end',
			"second-end",
		]);
		writeFileSync(join(env.HOME, "agent", "settings.json"), JSON.stringify({ markdown: { showLinkUrls: true } }));
		const first = await terminal(runtime, env.HOME, args + " --tui-mode regular question-one", [["first-end", "\x04"]]);
		for (const text of ["the guide", "titled", "diagram", "Local memo", "./memo.md"]) assert.ok(first.includes(text), text);
		const resumed = await terminal(runtime, env.HOME, args + " --tui-mode regular --continue", [
			["first-end", "question-two\r"],
			["second-end", "/changelog\r"],
			["What's New", "\x04"],
		], { timeoutMs: 60_000 }); // Pi renders the entire bundled changelog in one update.
		assert.ok(resumed.includes("the guide"));
		assert.ok(resumed.includes("./memo.md"));
		assert.equal((await server.requests()).length, 2);
	});

	test(`${runtime} accepts Unicode input, keeps context and resumes from the picker without a CLI host`, { skip }, async (t) => {
		const home = sandbox(t);
		const server = await startServer(["**answer-one**", "second-reply", "resumed-reply", "fourth-answer"].map((text) => ({ text: [text] })), home);
		t.after(() => server.stop());
		const fixture = {
			baseUrl: server.baseUrl, api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture-model" }],
		};
		writeFileSync(join(home, "agent", "models.json"), JSON.stringify({ providers: { fixture } }));
		const flags = '--model fixture/fixture-model --session-dir "$HOME/sessions"';
		await terminal(runtime, home, flags + ' --run-manifest "$HOME/run.json"', [
			["clear/exit", "첫 질X\x7f문😀\x1b[D!\r"],
			["answer-one", "다음 질문\r"],
			["second-reply", "\x04"],
		]);
		const manifest = JSON.parse(readFileSync(join(home, "run.json"), "utf8"));
		assert.equal(manifest.runtime, runtime);
		assert.equal(manifest.mode, "interactive");
		const resumed = await terminal(runtime, home, flags + " --resume -p resume-question", [["첫 질문", "\r"]]);
		assert.match(resumed, /resumed-reply/);
		await terminal(runtime, home, flags + " --resume", [
			["첫 질문", "\r"],
			["resumed-reply", "fourth-question\r"],
			["fourth-answer", "\x04"],
		]);
		const requests = await server.requests();
		assert.equal(requests.length, 4);
		assert.match(JSON.stringify(requests[1].body.messages), /첫 질문!😀.*answer-one.*다음 질문/);
		assert.match(JSON.stringify(requests[2].body.messages), /첫 질문!😀.*answer-one.*다음 질문.*second-reply.*resume-question/);
		assert.match(JSON.stringify(requests[3].body.messages), /첫 질문!😀.*resume-question.*resumed-reply.*fourth-question/);
	});
}
