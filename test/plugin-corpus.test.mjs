// Compares Pi's example extensions as plugins with the same extensions inside Pi's process: every event an extension
// handles, every tool and every command gets the same input in both, and results, in-place changes, actions, UI calls
// and errors must agree. Building the plugin takes minutes, so this runs only on request:
//
//   node scripts/plugin.mjs build <examples...> -o out/plugins/corpus
//   PI_SCRIPTC_PLUGIN_CORPUS=out/plugins/corpus node --test test/plugin-corpus.test.mjs
//
// The variable may name several plugin directories, like PATH. One built with --node compares the Node host.
// PI_SCRIPTC_PLUGIN_CORPUS_REPORT=<file> writes what differed as JSON.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { keepPiAiSideEffects, realJitiLoaders } from "../scripts/build-ext-host.mjs";
import { buildHarness, loadWorld } from "./fixtures/ext-host-world.mjs";

const root = resolve(import.meta.dirname, "..");
const examples = join(root, ".stage", "pi", "packages", "coding-agent", "examples", "extensions");
const corpus = (process.env.PI_SCRIPTC_PLUGIN_CORPUS ?? "").split(delimiter).filter(Boolean).map((dir) => resolve(dir));

// Differences with a known reason, which docs/native-plugins.md lists. A new one fails the test, and so does a stale one.
const expected = JSON.parse(fs.readFileSync(join(root, "test/fixtures/plugin-corpus.json"), "utf8"));

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (content) => ({ role: "user", content, timestamp: 1 });
const assistant = (text) => ({
	role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "test", model: "test-model",
	usage, stopReason: "stop", timestamp: 2,
});
const toolResult = { role: "toolResult", toolCallId: "r", toolName: "read", content: [{ type: "text", text: "file" }], details: undefined, isError: false, timestamp: 3 };
const messages = [user("Fix the bug in a.txt"), assistant("1. Read the file\n2. Fix it\n\nPlan:\n1. Read a.txt\n2. Write a.txt"), toolResult, user("continue [DONE:1]")];
const model = { id: "test-model", name: "Test model", provider: "test", api: "openai-completions", baseUrl: "http://localhost", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 };
const boundary = {
	entries: [], continue: false, outcome: "completed",
	context: { contextEntries: [], contextMessages: messages, llmMessages: messages, pendingMessages: [], canContinue: true },
};
const branch = [{ type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: messages[0] }];
const signal = new AbortController().signal;
const call = (toolName, input) => ({ type: "tool_call", toolName, toolCallId: "c", input });
const result = (toolName, input, details) => ({ type: "tool_result", toolName, toolCallId: "c", input, content: [{ type: "text", text: "output\nof the tool" }], details, isError: false });
const events = (cwd, promptOptions) => [
	{ type: "project_trust", cwd },
	{ type: "session_start", reason: "startup" },
	{ type: "resources_discover", cwd, reason: "startup" },
	{ type: "session_info_changed", name: "named" },
	{ type: "model_select", model, previousModel: undefined, source: "set" },
	{ type: "thinking_level_select", level: "high", previousLevel: "medium" },
	{ type: "input", text: "hello", source: "interactive" },
	{ type: "input", text: "?quick what is this", source: "interactive" },
	{ type: "input", text: "see !{echo inline} and #1", source: "interactive" },
	{ type: "input", text: "ping", source: "interactive" },
	{ type: "before_agent_start", messageType: "user", prompt: "Fix it like a pirate", systemPrompt: "SYSTEM", systemPromptOptions: promptOptions({ cwd, selectedTools: ["read", "bash"] }) },
	{ type: "agent_start" },
	{ type: "turn_start", turnIndex: 0, timestamp: 1 },
	{ type: "context", messages },
	{ type: "before_provider_request", payload: { model: "test-model", messages: [{ role: "user", content: "hi" }] } },
	{ type: "before_provider_headers", headers: { "x-test": "1" } },
	{ type: "after_provider_response", status: 200, headers: { "x-request-id": "1" } },
	{ type: "message_start", message: messages[1] },
	{ type: "message_update", message: messages[1], assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x", partial: messages[1] } },
	{ type: "message_end", message: messages[1] },
	call("bash", { command: "sudo rm -rf /tmp/none" }),
	call("bash", { command: "ls -la" }),
	call("read", { path: "a.txt" }),
	call("write", { path: ".env", content: "x" }),
	call("edit", { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }),
	call("grep", { pattern: "x" }),
	call("custom_tool", { any: [1, { deep: true }] }),
	{ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: "ls" } },
	{ type: "tool_execution_update", toolCallId: "c", toolName: "bash", args: { command: "ls" }, partialResult: { content: [{ type: "text", text: "p" }] } },
	{ type: "tool_execution_end", toolCallId: "c", toolName: "bash", result: { content: [{ type: "text", text: "p" }] }, isError: false, durationMs: 5 },
	result("bash", { command: "ls" }, undefined),
	result("read", { path: "a.txt" }, { truncation: undefined }),
	result("write", { path: "a.txt", content: "x" }, undefined),
	result("custom_tool", { any: 1 }, { free: ["form"] }),
	{ type: "turn_end", turnIndex: 0, message: messages[1], toolResults: [toolResult], messageEntryId: "e2", toolResultEntryIds: ["e3"], ...boundary },
	{ type: "agent_end", messages },
	{ type: "agent_before_settle", ...boundary },
	{ type: "agent_settled", aborted: false },
	{ type: "user_bash", command: "ls", excludeFromContext: false, cwd },
	{ type: "session_before_switch", reason: "new" },
	{ type: "session_before_fork", entryId: "e1", position: "before" },
	{ type: "session_before_compact", preparation: { firstKeptEntryId: "e1", messagesToSummarize: messages, turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 100, fileOps: { read: new Set(), written: new Set(), edited: new Set() }, settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 } }, branchEntries: branch, reason: "manual", willRetry: false, signal },
	{ type: "session_compact", compactionEntry: { type: "compaction", id: "e9", parentId: "e1", timestamp: "2026-01-01T00:00:00.000Z", summary: "s", firstKeptEntryId: "e1", tokensBefore: 100 }, fromExtension: false, reason: "manual", willRetry: false },
	{ type: "session_before_tree", preparation: { targetId: "e1", oldLeafId: null, commonAncestorId: null, entriesToSummarize: branch, userWantsSummary: true }, signal },
	{ type: "session_tree", newLeafId: "e1", oldLeafId: null },
	{ type: "session_shutdown", reason: "quit" },
];

/** An argument object that satisfies the parts of JSON Schema the examples use. */
function sample(schema, name = "", key = "a.txt") {
	if (!schema || typeof schema !== "object") return "x";
	if (schema.const !== undefined) return schema.const;
	if (schema.enum) return schema.enum[0];
	if (schema.anyOf) return sample(schema.anyOf[0], name, key);
	if (schema.type === "object") return Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([key]) => schema.required?.includes(key)).map(([key, value]) => [key, sample(value, key)]));
	if (schema.type === "array") return [sample(schema.items, name)];
	if (schema.type === "number" || schema.type === "integer") return schema.minimum ?? 1;
	if (schema.type === "boolean") return true;
	return /path|file/i.test(name) ? key : /command/i.test(name) ? "echo from-the-tool" : "word";
}

const answers = {
	no: { select: () => undefined, confirm: () => false, input: () => undefined, editor: () => undefined },
	yes: { select: (_title, options) => options[0], confirm: () => true, input: () => "typed", editor: (_title, text) => text ?? "edited" },
};

/** What the extension at `path` does with every input, as JSON. */
async function transcript(bundle, path, cwd, answer) {
	process.chdir(tmpdir());
	fs.rmSync(cwd, { recursive: true, force: true });
	fs.mkdirSync(cwd, { recursive: true });
	// Extensions run git and write files, some of them in the process's directory. It must never be the checkout.
	process.chdir(cwd);
	fs.writeFileSync(join(cwd, "a.txt"), "alpha\nbeta\n");
	const git = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
	git("init", "-q", "-b", "main");
	git("add", ".");
	git("commit", "-qm", "first");
	const ui = (record) => ({
		...Object.fromEntries(Object.entries(answers[answer]).map(([name, reply]) => [name, async (...args) => {
			// A host always passes a signal, so that the dialog can be cancelled with the call.
			const { signal: _signal, ...options } = args[2] ?? {};
			record(`ui.${name}`, ...args.slice(0, 2), ...(Object.keys(options).length > 0 ? [options] : []));
			return reply(...args);
		}])),
		...Object.fromEntries(["setWidget", "setTitle", "setWorkingMessage", "setWorkingVisible", "setHiddenThinkingLabel", "pasteToEditor", "setEditorText", "setToolsExpanded"].map((name) => [name, (...args) => record(`ui.${name}`, ...args)])),
		theme: bundle.theme,
	});
	const { world, loaded } = await loadWorld(bundle, [path], cwd, ui);
	const out = {};
	const plain = (value) => {
		// A trailing undefined argument is null on the wire.
		if (Array.isArray(value?.actions)) for (const action of value.actions) while (action.length > 1 && action.at(-1) == null) action.pop();
		const text = JSON.stringify(value, (_key, item) => (typeof item === "function" ? "<function>" : item instanceof Error ? item.message : item instanceof Set ? [...item].sort() : item));
		if (text === undefined) return null;
		return JSON.parse(text
			.replaceAll(`${dirname(path)}/`, "<extension>/")
			.replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>")
			.replaceAll(/\b1[6-9]\d{8}(\d{3})?\b/g, "0")
			.replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>"));
	};
	let seen = 0;
	const step = async (label, run) => {
		let outcome;
		let timer;
		try {
			const late = new Promise((settle) => { timer = setTimeout(settle, 5000, "<no answer>"); });
			outcome = ["returned", await Promise.race([run(), late])];
		} catch (error) {
			outcome = ["threw", error instanceof Error ? error.message : String(error)];
		}
		clearTimeout(timer);
		// Actions without an answer may still be on their way.
		await new Promise((settle) => setTimeout(settle, 5));
		out[label] = plain({ outcome, actions: world.records.slice(seen).filter((action) => !action.some((item) => typeof item === "function")), errors: world.errors.splice(0) });
		seen = world.records.length;
	};
	out.load = plain(loaded.errors.map(({ error }) => error));
	const extension = loaded.extensions[0];
	if (!extension) return out;
	const { runner, sessionManager } = world;
	out.registered = plain({
		flags: [...runner.getFlags().values()].map(({ name, type, description, default: value }) => ({ name, type, description, value })),
		commands: runner.getRegisteredCommands().map(({ invocationName, description }) => [invocationName, description]),
		tools: runner.getAllRegisteredTools().map(({ definition: { name, label, description, parameters, promptSnippet, promptGuidelines, executionMode } }) => ({ name, label, description, parameters, promptSnippet, promptGuidelines, executionMode })),
		handlers: [...extension.handlers.keys()].filter((event) => extension.handlers.get(event).length > 0).sort(),
	});
	for (const message of messages) sessionManager.appendMessage(message);
	const list = events(cwd, bundle.normalizeBuildSystemPromptOptions);
	for (const [i, event] of list.entries()) {
		if (event.type === "session_shutdown") await callables();
		for (const [j, handler] of [...(extension.handlers.get(event.type) ?? [])].entries()) {
			const input = { ...event };
			for (const key of Object.keys(input)) if (key !== "signal") input[key] = structuredClone(input[key]);
			await step(`${i} ${event.type}${event.toolName ? ` ${event.toolName}` : ""} ${j}`, async () => {
				const value = await handler(input, runner.createContext());
				return { value, input: plain({ ...input, signal: undefined }) };
			});
		}
	}
	async function callables() {
		for (const { definition } of runner.getAllRegisteredTools()) {
			await step(`tool ${definition.name}`, async () => {
				const updates = [];
				const value = await definition.execute("t", sample(definition.parameters), new AbortController().signal, (update) => updates.push(update), runner.createToolContext?.("t") ?? runner.createContext());
				return { value, updates };
			});
		}
		for (const command of runner.getRegisteredCommands()) {
			for (const args of ["", "list", "on 1"]) {
				await step(`command ${command.invocationName} ${args}`, () => command.handler(args, runner.createCommandContext()));
			}
			if (command.getArgumentCompletions) await step(`completions ${command.invocationName}`, () => command.getArgumentCompletions(""));
		}
	}
	for (const file of fs.readdirSync(cwd).sort()) if (file !== ".git") out[`file ${file}`] = plain(fs.statSync(join(cwd, file)).isFile() ? fs.readFileSync(join(cwd, file), "utf8") : "<directory>");
	return out;
}

test("Pi's example extensions behave as plugins as they do inside Pi", { skip: corpus.length === 0 && "set PI_SCRIPTC_PLUGIN_CORPUS", timeout: 1_200_000 }, async () => {
	const work = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pi-plugin-corpus-")));
	const plugins = corpus.flatMap((dir) => {
		const { executable, plugins } = JSON.parse(fs.readFileSync(join(dir, "pi-plugin.json"), "utf8"));
		return plugins.map(({ entry }) => ({ path: join(dir, entry), name: entry.replace(/\.js$/, ""), host: executable ? "native" : "node" }));
	});
	const only = process.env.PI_SCRIPTC_PLUGIN_CORPUS_ONLY?.split(",");
	process.env.PI_PACKAGE_DIR = join(root, "upstream", "pi", "packages", "coding-agent");
	process.env.HOME = join(work, "home");
	fs.mkdirSync(process.env.HOME);
	fs.writeFileSync(join(process.env.HOME, ".profile"), ""); // bash-spawn-hook sources it
	process.env.GIT_CEILING_DIRECTORIES = work;
	for (const key of ["GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"]) process.env[key] = "2026-01-01T00:00:00Z";
	const hostScript = join(work, "pi-ext-host.mjs");
	assert.equal(spawnSync(process.execPath, [join(root, "scripts/build-ext-host.mjs"), "--outfile", hostScript]).status, 0);
	process.env.PI_SCRIPTC_EXT_HOST = hostScript;
	process.env.PI_SCRIPTC_NODE = process.execPath;
	const [ref, fac] = [
		await buildHarness(join(work, "reference.mjs"), [realJitiLoaders, keepPiAiSideEffects]),
		await buildHarness(join(work, "factory.mjs"), [keepPiAiSideEffects]),
	];
	// The worker reads the catalogs of the providers in use. Use both that it has, as the whole of Pi would.
	fac.configureNativeCatalog(undefined, false, [], true);
	const { log, error, warn } = console;
	console.log = console.error = console.warn = () => {};
	fac.setExtensionSidecarStderr(() => {});
	const differences = {};
	let steps = 0;
	try {
		for (const { name, path } of plugins) {
			if (only && !only.includes(name)) continue;
			const source = [join(examples, `${name}.ts`), join(examples, name, "index.ts")].find((file) => fs.existsSync(file));
			for (const answer of ["no", "yes"]) {
				const cwd = join(work, "project");
				const inside = await transcript(ref, source, cwd, answer);
				const outside = await transcript(fac, path, cwd, answer);
				await fac.shutdownExtensionSidecar();
				for (const label of new Set([...Object.keys(inside), ...Object.keys(outside)])) {
					steps++;
					if (isDeepStrictEqual(inside[label], outside[label])) continue;
					differences[name] ??= {};
					differences[name][`${label} (${answer})`] = { inside: inside[label], outside: outside[label] };
				}
			}
		}
	} finally {
		Object.assign(console, { log, error, warn });
		await fac.shutdownExtensionSidecar();
		process.chdir(root);
		fs.rmSync(work, { recursive: true, force: true });
	}
	log(`${plugins.length} extensions, ${steps} steps, ${Object.keys(differences).length} extensions with differences`);
	if (process.env.PI_SCRIPTC_PLUGIN_CORPUS_REPORT) fs.writeFileSync(process.env.PI_SCRIPTC_PLUGIN_CORPUS_REPORT, `${JSON.stringify(differences, null, 1)}\n`);
	const known = plugins.filter(({ name, host }) => expected[name]?.hosts.includes(host) && (!only || only.includes(name)));
	assert.deepEqual(Object.keys(differences).sort(), known.map(({ name }) => name).sort());
});
