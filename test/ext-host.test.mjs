// Dynamic extension host (pi-ext-host/1) end-to-end test.
//
//   node --test test/ext-host.test.mjs
//
// Builds dist-like bundles into a temp dir (the host with scripts/build-ext-host.mjs, and a harness with the
// native-side client plus Pi's original loader/runner), starts the real host, loads real Pi example extensions and
// test/fixtures/extensions/*, puts the proxy Extensions into Pi's ORIGINAL ExtensionRunner and runs one scenario.
// The same scenario runs against the same extensions loaded in-process with loadExtensions() (the reference
// behaviour); the two transcripts must be identical.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const esbuild = join(root, "upstream", "pi", "node_modules", ".bin", "esbuild");
const examples = join(root, ".stage", "pi", "packages", "coding-agent", "examples", "extensions");
const fixtures = join(root, "test", "fixtures", "extensions");

const paths = [
	join(examples, "hello.ts"),
	join(examples, "permission-gate.ts"),
	join(examples, "protected-paths.ts"),
	join(examples, "todo.ts"),
	join(fixtures, "throws-on-load.ts"),
	join(fixtures, "probe.ts"),
];

let work;
let hostScript;
let h; // harness module

before(async () => {
	work = mkdtempSync(join(tmpdir(), "pi-ext-host-test-"));
	hostScript = join(work, "pi-ext-host.mjs");
	const hostBuild = spawnSync(process.execPath, [join(root, "scripts", "build-ext-host.mjs"), "--outfile", hostScript], {
		encoding: "utf8",
	});
	assert.equal(hostBuild.status, 0, `host build failed:\n${hostBuild.stdout}\n${hostBuild.stderr}`);
	const harness = join(work, "harness.mjs");
	const harnessBuild = spawnSync(
		esbuild,
		[
			join(root, "test", "fixtures", "ext-host-harness.ts"),
			"--bundle",
			"--platform=node",
			"--format=esm",
			`--tsconfig=${join(root, "tsconfig.json")}`,
			"--define:PI_BUNDLED_NODE=true",
			"--log-level=error",
			"--banner:js=import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
			`--outfile=${harness}`,
		],
		{ encoding: "utf8", cwd: root },
	);
	assert.equal(harnessBuild.status, 0, `harness build failed:\n${harnessBuild.stdout}\n${harnessBuild.stderr}`);
	h = await import(pathToFileURL(harness).href);
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------
// World: a runner wired like a non-interactive session, recording every action extensions take
// ---------------------------------------------------------------------------------------------------------------

const testModel = {
	id: "test-model",
	name: "Test model",
	provider: "test",
	api: "openai-completions",
	baseUrl: "http://localhost",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

async function makeWorld(extensions, runtime, cwd) {
	const records = [];
	const sessionManager = h.SessionManager.inMemory(cwd);
	const modelRuntime = await h.ModelRuntime.create({
		credentials: h.AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const modelRegistry = new h.ModelRegistry(modelRuntime);
	const runner = new h.ExtensionRunner(extensions, runtime, cwd, sessionManager, modelRegistry);
	let active = ["read", "bash"];
	runner.bindCore(
		{
			sendMessage: (message, options) => records.push(["sendMessage", message, options]),
			sendUserMessage: (content, options) => records.push(["sendUserMessage", content, options]),
			appendEntry: (customType, data) => {
				records.push(["appendEntry", customType, data]);
				sessionManager.appendCustomEntry(customType, data);
			},
			appendUsage: () => {},
			setSessionName: (name) => {
				records.push(["setSessionName", name]);
				sessionManager.appendSessionInfo(name);
			},
			getSessionName: () => sessionManager.getSessionName(),
			setLabel: () => {},
			getActiveTools: () => active.slice(),
			getAllTools: () => [],
			getSettings: () => ({}),
			setActiveTools: (names) => {
				active = names.slice();
				records.push(["setActiveTools", names]);
			},
			refreshTools: () => records.push(["refreshTools"]),
			getCommands: () => [],
			setModel: async () => false,
			getThinkingLevel: () => "medium",
			setThinkingLevel: () => {},
		},
		{
			getModel: () => testModel,
			getScopedModels: () => [],
			isIdle: () => true,
			isProjectTrusted: () => true,
			getSignal: () => undefined,
			abort: () => records.push(["abort"]),
			hasPendingMessages: () => false,
			shutdown: () => records.push(["shutdown"]),
			getContextUsage: () => undefined,
			compact: () => {},
			getSystemPrompt: () => "SYSTEM PROMPT",
		},
	);
	const ui = {
		select: async (title, options) => {
			records.push(["ui.select", title, options]);
			return "No";
		},
		confirm: async (title, message) => {
			records.push(["ui.confirm", title, message]);
			return false;
		},
		input: async (title, placeholder) => {
			records.push(["ui.input", title, placeholder]);
			return "typed";
		},
		editor: async () => undefined,
		notify: (message, type) => records.push(["ui.notify", message, type]),
		onTerminalInput: () => () => {},
		setStatus: (key, text) => records.push(["ui.setStatus", key, text]),
		setWorkingMessage: () => {},
		setWorkingVisible: () => {},
		setWorkingIndicator: () => {},
		setHiddenThinkingLabel: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		custom: async () => undefined,
		pasteToEditor: () => {},
		setEditorText: () => {},
		getEditorText: () => "",
		addAutocompleteProvider: () => {},
		setEditorComponent: () => {},
		getEditorComponent: () => undefined,
		theme: undefined,
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
	runner.setUIContext(ui, "rpc");
	const errors = [];
	runner.onError((error) => errors.push([error.event, error.error]));
	return { runner, sessionManager, records, errors };
}

function tool(world, name) {
	const registered = world.runner.getAllRegisteredTools().find((t) => t.definition.name === name);
	assert.ok(registered, `tool ${name} is registered`);
	return h.wrapRegisteredTool(registered, world.runner);
}

function text(result) {
	return result.content.map((part) => (part.type === "text" ? part.text : `<${part.type}>`)).join("");
}

async function waitFor(predicate, ms = 2000) {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > ms) return false;
		await new Promise((r) => setTimeout(r, 10));
	}
	return true;
}

/** Runs the same steps against a runner and returns a transcript of what the runner and the session saw. */
async function scenario(world, eventBus) {
	const { runner, sessionManager, records } = world;
	const out = [];
	let seen = 0;
	const step = (label, value) => {
		out.push([label, value, records.slice(seen)]);
		seen = records.length;
	};

	step(
		"tools",
		runner
			.getAllRegisteredTools()
			.map((t) => t.definition.name)
			.sort(),
	);
	const probeState = runner.getToolDefinition("probe_state");
	step("probe_state definition", {
		executionMode: probeState.executionMode,
		promptSnippet: probeState.promptSnippet,
		parameters: JSON.parse(JSON.stringify(probeState.parameters)),
	});
	step(
		"handlers",
		["tool_call", "tool_result", "session_start", "agent_start", "agent_end", "input", "context", "session_tree"].map(
			(event) => [event, runner.hasHandlers(event)],
		),
	);
	step("flags", [[...runner.getFlags().keys()], runner.getFlagValues().get("probe-flag")]);
	step(
		"commands",
		runner.getRegisteredCommands().map((c) => [c.invocationName, c.description]),
	);

	step(
		"tool_call bash sudo (permission-gate asks, UI says No)",
		await runner.emitToolCall({
			type: "tool_call",
			toolName: "bash",
			toolCallId: "c1",
			input: { command: "sudo rm -rf /" },
		}),
	);
	step(
		"tool_call write .env (protected-paths)",
		await runner.emitToolCall({ type: "tool_call", toolName: "write", toolCallId: "c2", input: { path: ".env" } }),
	);
	step(
		"tool_call danger (probe)",
		await runner.emitToolCall({ type: "tool_call", toolName: "danger", toolCallId: "c3", input: {} }),
	);
	const input = { list: ["a"], remove: 1, keep: "k" };
	const patchResult = await runner.emitToolCall({ type: "tool_call", toolName: "patchme", toolCallId: "c4", input });
	step("tool_call patchme mutates input in place", { result: patchResult, input });
	step(
		"tool_call bash ls (allowed)",
		await runner.emitToolCall({ type: "tool_call", toolName: "bash", toolCallId: "c5", input: { command: "ls" } }),
	);

	const hello = await tool(world, "hello").execute("c6", { name: "World" });
	step("hello execute", hello);
	step(
		"tool_result hello (probe rewrites)",
		await runner.emitToolResult({
			type: "tool_result",
			toolName: "hello",
			toolCallId: "c6",
			input: { name: "World" },
			content: hello.content,
			details: hello.details,
			isError: false,
		}),
	);

	try {
		await tool(world, "fail_tool").execute("c7", {});
		step("fail_tool", "did not throw");
	} catch (error) {
		step("fail_tool throws", error.message);
	}

	const updates = [];
	const counted = await tool(world, "slow_count").execute("c8", { n: 3, ms: 5 }, undefined, (partial) =>
		updates.push(text(partial)),
	);
	step("slow_count streams updates", { updates, result: text(counted), details: counted.details });

	const controller = new AbortController();
	const abortUpdates = [];
	const aborted = await tool(world, "slow_count").execute("c9", { n: 20, ms: 300 }, controller.signal, (partial) => {
		abortUpdates.push(text(partial));
		if (abortUpdates.length === 2) controller.abort();
	});
	step("slow_count aborts", { updates: abortUpdates, result: text(aborted), details: aborted.details });

	await runner.emit({ type: "session_start", reason: "startup" });
	step("session_start (registers late_tool and an agent_start handler)", [
		runner
			.getAllRegisteredTools()
			.map((t) => t.definition.name)
			.includes("late_tool"),
		runner.hasHandlers("agent_start"),
	]);
	step("late_tool execute", text(await tool(world, "late_tool").execute("c10", { x: "y" })));
	await runner.emit({ type: "agent_start" });
	step("agent_start (late handler appends an entry)", null);

	await runner.emit({
		type: "agent_end",
		messages: [
			{ role: "user", content: "hi", timestamp: 1 },
			{ role: "user", content: "again", timestamp: 2 },
		],
	});
	step("agent_end (sendMessage, appendEntry, setSessionName)", sessionManager.getSessionName());

	step("input transform", await runner.emitInput("!probe shout", undefined, "interactive"));
	step("input continue", await runner.emitInput("plain", undefined, "interactive"));
	const contextResult = await runner.emitContext([{ role: "user", content: "q", timestamp: 3 }]);
	step("context in-place push", contextResult);
	step("before_provider_headers in-place", await runner.emitBeforeProviderHeaders({ a: "b" }));

	runner.setFlagValue("probe-flag", true);
	sessionManager.appendMessage({ role: "user", content: "for the mirror", timestamp: 4 });
	const state = await tool(world, "probe_state").execute("c11", {});
	step("probe_state (flags, ctx, session mirror)", state.details);

	await runner.getCommand("probe").handler("arg1", runner.createCommandContext());
	step("command /probe", null);
	step("command completions", await runner.getCommand("probe").getArgumentCompletions("pre"));

	const pongs = [];
	eventBus.on("probe:pong", (data) => pongs.push(data));
	eventBus.emit("probe:ping", 7);
	await waitFor(() => pongs.length > 0);
	step("event bus ping/pong", pongs);

	const todo = tool(world, "todo");
	await todo.execute("c12", { action: "add", text: "write tests" });
	step("todo add + list", text(await todo.execute("c13", { action: "list" })));
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "c14",
		toolName: "todo",
		content: [{ type: "text", text: "ok" }],
		details: { action: "add", todos: [{ id: 1, text: "from the session", done: true }], nextId: 2 },
		isError: false,
		timestamp: 5,
	});
	await runner.emit({ type: "session_tree", newLeafId: sessionManager.getLeafId(), oldLeafId: null });
	step("todo state rebuilt from session entries", text(await todo.execute("c15", { action: "list" })));

	step("runner errors", world.errors);
	return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------------------

test("dynamic host extensions behave like in-process extensions in the original ExtensionRunner", { timeout: 120000 }, async () => {
	const cwd = work;

	// Reference: Pi's original in-process loading. Its console output goes to a buffer, not the test's stdout.
	const captured = [];
	const originalLog = console.log;
	const originalWrite = process.stdout.write;
	console.log = (...args) => captured.push(args.join(" "));
	process.stdout.write = function (chunk, ...rest) {
		if (String(chunk).startsWith("probe:")) {
			captured.push(String(chunk).trimEnd());
			return true;
		}
		return originalWrite.call(process.stdout, chunk, ...rest);
	};
	let reference;
	let referenceErrors;
	try {
		const referenceBus = h.createEventBus();
		const loaded = await h.loadExtensions(paths, cwd, referenceBus);
		referenceErrors = loaded.errors;
		const world = await makeWorld(loaded.extensions, loaded.runtime, cwd);
		reference = await scenario(world, referenceBus);
	} finally {
		console.log = originalLog;
		process.stdout.write = originalWrite;
	}
	assert.ok(captured.includes("probe: console.log during load"));

	// Dynamic: the same extensions in the host process, proxied into the native-side runner.
	const stderrLines = [];
	const eventBus = h.createEventBus();
	const runtime = h.createExtensionRuntime();
	const host = await h.startDynamicExtensionHost({
		nodePath: process.execPath,
		hostScript,
		cwd,
		paths,
		eventBus,
		onStderr: (line) => stderrLines.push(line),
	});
	try {
		assert.equal(host.extensions.length, 5);
		assert.equal(host.errors.length, 1);
		assert.equal(host.errors[0].path, join(fixtures, "throws-on-load.ts"));
		assert.match(host.errors[0].error, /throws-on-load: factory failed on purpose/);
		assert.deepEqual(host.errors, referenceErrors);
		assert.deepEqual(
			host.extensions.map((e) => e.path),
			paths.filter((p) => !p.endsWith("throws-on-load.ts")),
		);
		// Renderers do not cross the boundary; todo's tool keeps working and renders with the default renderer.
		assert.deepEqual(host.unsupported, [{ path: join(examples, "todo.ts"), items: ["tool renderers (todo)"] }]);

		const world = await makeWorld(host.extensions, runtime, cwd);
		host.attachRuntime(runtime);
		const dynamic = await scenario(world, eventBus);
		if (process.env.EXT_HOST_TEST_DUMP) process.stderr.write(`${JSON.stringify(dynamic, null, 1)}\n`);

		for (let i = 0; i < Math.max(reference.length, dynamic.length); i++) {
			assert.deepEqual(dynamic[i], reference[i], `step ${i}: ${reference[i]?.[0] ?? dynamic[i]?.[0]}`);
		}

		// Spot checks of the shared transcript, so a regression on both sides does not pass silently.
		const byLabel = new Map(dynamic.map(([label, value, records]) => [label, { value, records }]));
		assert.deepEqual(byLabel.get("tool_call bash sudo (permission-gate asks, UI says No)").value, {
			block: true,
			reason: "Blocked by user",
		});
		assert.equal(byLabel.get("tool_call bash sudo (permission-gate asks, UI says No)").records[0][0], "ui.select");
		assert.deepEqual(byLabel.get("tool_call write .env (protected-paths)").value, {
			block: true,
			reason: 'Path ".env" is protected',
		});
		assert.deepEqual(byLabel.get("tool_call patchme mutates input in place").value.input, {
			list: ["a", "added"],
			keep: "k",
			patched: true,
		});
		assert.equal(byLabel.get("tool_result hello (probe rewrites)").value.content[0].text, "Hello, World! (checked by probe)");
		assert.equal(byLabel.get("fail_tool throws").value, "fail_tool failed on purpose");
		assert.deepEqual(byLabel.get("slow_count streams updates").value.updates, ["count 1", "count 2", "count 3"]);
		assert.equal(byLabel.get("slow_count aborts").value.result, "aborted at 2");
		assert.deepEqual(byLabel.get("session_start (registers late_tool and an agent_start handler)").value, [true, true]);
		assert.deepEqual(
			byLabel.get("agent_end (sendMessage, appendEntry, setSessionName)").records.map((r) => r[0]),
			["sendMessage", "appendEntry", "setSessionName"],
		);
		assert.equal(byLabel.get("probe_state (flags, ctx, session mirror)").value.flag, true);
		assert.equal(byLabel.get("probe_state (flags, ctx, session mirror)").value.systemPrompt, "SYSTEM PROMPT");
		assert.deepEqual(byLabel.get("event bus ping/pong").value, [{ echoed: 7 }]);
		assert.match(byLabel.get("todo state rebuilt from session entries").value, /\[x\] #1: from the session/);

		// stdout of the host carried protocol lines only; extension output arrived on stderr.
		assert.ok(stderrLines.includes("probe: console.log during load"), stderrLines.join("\n"));
		assert.ok(stderrLines.includes("probe: process.stdout.write during load"));
		assert.ok(stderrLines.some((line) => line.startsWith("probe: probe_state")));
		assert.deepEqual(
			stderrLines.filter((line) => line.startsWith("(stdout)") || line.startsWith("(protocol)")),
			[],
		);
	} finally {
		const started = Date.now();
		await host.dispose();
		assert.equal(host.isRunning(), false);
		assert.ok(Date.now() - started < 2000, "host shut down promptly");
	}
});

test("a tool call is cancelled in the host when its signal aborts, and calls fail once the host is gone", { timeout: 60000 }, async () => {
	const host = await h.startDynamicExtensionHost({
		nodePath: process.execPath,
		hostScript,
		cwd: work,
		paths: [join(fixtures, "probe.ts")],
		onStderr: () => {},
	});
	const runtime = h.createExtensionRuntime();
	const world = await makeWorld(host.extensions, runtime, work);
	host.attachRuntime(runtime);
	const slow = tool(world, "slow_count");
	const controller = new AbortController();
	const started = Date.now();
	const pending = slow.execute("k1", { n: 100, ms: 1000 }, controller.signal, () => {});
	setTimeout(() => controller.abort(), 50);
	const result = await pending;
	assert.equal(text(result), "aborted at 1");
	assert.ok(Date.now() - started < 900, "aborted well before the step interval");

	await host.dispose();
	await assert.rejects(slow.execute("k2", { n: 1 }), /Extension host is not running/);
});

test("the host exits on stdin EOF and keeps stdout to protocol lines", { timeout: 60000 }, async () => {
	const child = spawn(process.execPath, [hostScript], { cwd: work, stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = new Promise((resolveExit) => child.on("exit", (code) => resolveExit(code)));
	child.stdin.write(
		`${JSON.stringify({
			id: "n1",
			method: "load",
			params: { protocol: "pi-ext-host/1", cwd: work, paths: [join(fixtures, "probe.ts")], flags: {}, bridgeEventBus: false },
		})}\n`,
	);
	await waitFor(() => stdout.includes('"id":"n1"'), 30000);
	child.stdin.end();
	assert.equal(await exited, 0);
	for (const line of stdout.split("\n").filter(Boolean)) {
		const message = JSON.parse(line);
		assert.ok(typeof message.id === "string" || typeof message.notify === "string", line);
	}
	assert.match(stderr, /probe: console.log during load/);
});

test("protocol version mismatch is refused", { timeout: 60000 }, async () => {
	const child = spawn(process.execPath, [hostScript], { cwd: work, stdio: ["pipe", "pipe", "ignore"] });
	let stdout = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		stdout += chunk;
	});
	const exited = new Promise((resolveExit) => child.on("exit", (code) => resolveExit(code)));
	child.stdin.write(
		`${JSON.stringify({ id: "n1", method: "load", params: { protocol: "pi-ext-host/0", cwd: work, paths: [], flags: {} } })}\n`,
	);
	await waitFor(() => stdout.includes("\n"), 30000);
	child.stdin.write(`${JSON.stringify({ id: "n2", method: "shutdown" })}\n`);
	assert.equal(await exited, 0);
	const first = JSON.parse(stdout.split("\n")[0]);
	assert.match(first.error.message, /Protocol mismatch/);
});
