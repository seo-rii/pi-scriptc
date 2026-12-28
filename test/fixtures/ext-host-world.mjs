// What the extension host tests share: Pi's own loader and runner in a session-like world, and one scenario for the
// extensions hello, permission-gate, protected-paths, todo and test/fixtures/extensions/probe.ts. Running it with the
// same extensions in different places must give the same transcript.

import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { esbuild } from "../../scripts/build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export async function buildHarness(outfile, plugins) {
	await esbuild.build({
		absWorkingDir: root,
		entryPoints: [join(root, "test", "fixtures", "ext-host-harness.ts")],
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		tsconfig: join(root, "tsconfig.json"),
		define: { PI_BUNDLED_NODE: "true" },
		banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
		external: ["@silvia-odwyer/photon-node", "bufferutil", "utf-8-validate", "kerberos", "supports-color"],
		logLevel: "error",
		plugins,
	});
	return import(pathToFileURL(outfile).href);
}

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

/** `uiOverrides` replaces members of the UI, given a function that records an action. */
export async function makeWorld(h, extensions, runtime, cwd, uiOverrides) {
	h.initTheme();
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
		theme: h.theme,
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
	if (uiOverrides) Object.assign(ui, uiOverrides((...action) => records.push(action)));
	runner.setUIContext(ui, "rpc");
	const errors = [];
	runner.onError((error) => errors.push([error.event, error.error]));
	return { h, runner, sessionManager, records, errors };
}

export function tool(world, name) {
	const registered = world.runner.getAllRegisteredTools().find((t) => t.definition.name === name);
	assert.ok(registered, `tool ${name} is registered`);
	return world.h.wrapRegisteredTool(registered, world.runner);
}

export function text(result) {
	return result.content.map((part) => (part.type === "text" ? part.text : `<${part.type}>`)).join("");
}

export async function waitFor(predicate, ms = 2000) {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > ms) return false;
		await new Promise((r) => setTimeout(r, 10));
	}
	return true;
}

/** Runs the same steps against a runner and returns a transcript of what the runner and the session saw. */
export async function scenario(world, eventBus) {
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
	step(
		"session_before_compact (reads the Sets of the preparation)",
		await runner.emit({
			type: "session_before_compact",
			preparation: {
				firstKeptEntryId: "e1",
				messagesToSummarize: [],
				turnPrefixMessages: [],
				isSplitTurn: false,
				tokensBefore: 10,
				fileOps: { read: new Set(["read.txt"]), written: new Set(), edited: new Set() },
				settings: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
			},
			branchEntries: [],
			reason: "manual",
			willRetry: false,
			signal: new AbortController().signal,
		}),
	);
	const ctx = runner.createContext();
	const trust = { type: "project_trust", cwd: ctx.cwd };
	const decide = runner.extensions.flatMap((extension) => extension.handlers.get("project_trust") ?? [])[0];
	step(
		"project_trust (has a context of its own)",
		await decide(trust, { cwd: ctx.cwd, mode: ctx.mode, hasUI: ctx.hasUI, ui: ctx.ui }),
	);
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

/** Loads `extensionPaths` with Pi's loader from `bundle` and builds a world on it. */
export async function loadWorld(bundle, extensionPaths, cwd, uiOverrides) {
	const eventBus = bundle.createEventBus();
	const loaded = await bundle.loadExtensions(extensionPaths, cwd, eventBus);
	const world = await makeWorld(bundle, loaded.extensions, loaded.runtime, cwd, uiOverrides);
	return { world, eventBus, loaded };
}
