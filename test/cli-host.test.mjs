// Exercise real Pi UI code in a fresh home. Only the loopback model receives requests.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { buildCliHost } from "../scripts/build-cli-host.mjs";
import { renderRegistry } from "../scripts/gen-static-registry.mjs";
import { binaries, root, startServer } from "./conformance/harness.mjs";

async function fixture(t, answers) {
	const cwd = mkdtempSync(join(tmpdir(), "pi cli-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const server = await startServer(answers.map((answer) => ({ text: [answer] })), cwd);
	t.after(() => server.stop());
	const agent = join(cwd, "agent");
	mkdirSync(agent);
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
async function terminal(runtime, env, args, waitFor, input) {
	const command = [
		"stty cols 120 rows 40; exec", runtime === "native" ? "" : '"$PI_SCRIPTC_NODE"', '"$WORKER"',
		...flags, "--no-extensions --static-extensions word-count", '--session-dir "$HOME/sessions"', args,
	].join(" ");
	const child = spawn("script", ["-qefc", command, "/dev/null"], {
		cwd: env.HOME,
		env: { ...env, SHELL: "/bin/sh", WORKER: binaries[runtime] },
		timeout: 25_000,
	});
	let sent = false;
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (text) => {
		output += text;
		if (!sent && stripVTControlCharacters(output).includes(waitFor)) {
			sent = true;
			child.stdin.write(input);
		}
	});
	child.stderr.setEncoding("utf8").on("data", (text) => { output += text; });
	const [code] = await once(child, "close");
	const display = stripVTControlCharacters(output);
	assert.equal(code, 0, display.slice(-1200));
	assert.ok(!child.killed && sent, display.slice(-1200));
	return display;
}

for (const runtime of ["node", "native"]) {
	const required = runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1";
	test(`${runtime} runs the TUI and resumes a saved conversation with Enter or cancels with Escape`, {
		skip: !hasPty || (!required && !existsSync(binaries[runtime])),
	}, async (t) => {
		const { env, server } = await fixture(t, ["answer-one", "answer-two"]);
		const first = await terminal(runtime, env, "question-one", "answer-one", "\x04");
		assert.match(first, /To resume this session/);
		const second = await terminal(runtime, env, "--resume -p question-two", "question-one", "\r");
		assert.match(second, /Resume Session/);
		assert.match(second, /answer-two/);
		const cancel = await terminal(runtime, env, "--resume", "question-one", "\x1b");
		assert.match(cancel, /No session selected/);
		const requests = await server.requests();
		assert.equal(requests.length, 2);
		for (const { body } of requests) assert.ok(body.tools.some((tool) => tool.function.name === "word_count"));
		const messages = requests[1].body.messages;
		assert.match(JSON.stringify(messages), /question-one.*answer-one.*question-two/);
	});
}
