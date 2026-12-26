// Dynamic extension host (pi-ext-host/1, "factory mode") end-to-end test.
//
//   node --test test/ext-host.test.mjs
//
// Builds into a temp dir: the host (scripts/build-ext-host.mjs) and two bundles of the same harness with Pi's
// ORIGINAL loader, runner and runtime. The "reference" bundle resolves loader.ts's jiti-loader.ts /
// jiti-static-loader.ts to upstream's originals, so extensions load in-process with real jiti. The "factory" bundle
// keeps the staged overlays, the native build's stand-in: `createJiti().import(path)` asks the host to load the path
// and resolves to a factory that mirrors the host-side registrations through the real `pi`. Both load real Pi example
// extensions and test/fixtures/extensions/* with loadExtensions(), put them into an ExtensionRunner and run one
// scenario; the two transcripts (and the load errors) must be identical.
//
// Needs a staged tree (node scripts/stage.mjs) for the overlays and the examples.

import assert from "node:assert/strict";
import { isAscii } from "node:buffer";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { esbuild, keepPiAiSideEffects, lazyVirtualModules, realJitiLoaders } from "../scripts/build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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
let ref; // harness bundle with real jiti (in-process loading)
let fac; // harness bundle with the sidecar overlays (factory mode)
let h; // the bundle the current world is built from (makeWorld/tool use it)

async function buildHarness(outfile, plugins) {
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

before(async () => {
	work = mkdtempSync(join(tmpdir(), "pi-ext-host-test-"));
	hostScript = join(work, "pi-ext-host.mjs");
	const hostBuild = spawn(process.execPath, [join(root, "scripts", "build-ext-host.mjs"), "--outfile", hostScript], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let hostLog = "";
	hostBuild.stdout.on("data", (chunk) => {
		hostLog += chunk;
	});
	hostBuild.stderr.on("data", (chunk) => {
		hostLog += chunk;
	});
	const hostBuilt = new Promise((resolveBuild) => hostBuild.on("exit", (code) => resolveBuild(code)));
	[ref, fac] = await Promise.all([
		buildHarness(join(work, "harness-reference.mjs"), [realJitiLoaders, keepPiAiSideEffects]),
		buildHarness(join(work, "harness-factory.mjs"), [keepPiAiSideEffects]),
	]);
	assert.equal(await hostBuilt, 0, `host build failed:\n${hostLog}`);
	process.env.PI_SCRIPTC_EXT_HOST = hostScript;
	process.env.PI_SCRIPTC_NODE = process.execPath;
});

after(async () => {
	if (fac) await fac.shutdownExtensionSidecar();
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

/** Loads `extensionPaths` with Pi's loader from `bundle` and builds a world on it. */
async function loadWorld(bundle, extensionPaths, cwd) {
	h = bundle;
	const eventBus = bundle.createEventBus();
	const loaded = await bundle.loadExtensions(extensionPaths, cwd, eventBus);
	const world = await makeWorld(loaded.extensions, loaded.runtime, cwd);
	return { world, eventBus, loaded };
}

test("extensions loaded through the sidecar importer behave like in-process extensions", { timeout: 120000 }, async () => {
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
		const { world, eventBus, loaded } = await loadWorld(ref, paths, cwd);
		referenceErrors = loaded.errors;
		reference = await scenario(world, eventBus);
	} finally {
		console.log = originalLog;
		process.stdout.write = originalWrite;
	}
	assert.ok(captured.includes("probe: console.log during load"));
	assert.equal(ref.isExtensionSidecarRunning(), false, "the reference bundle never starts the host");

	// Factory mode: the same loader and runner, the extensions run in the host.
	const stderrLines = [];
	fac.setExtensionSidecarStderr((line) => stderrLines.push(line));
	try {
		const { world, eventBus, loaded } = await loadWorld(fac, paths, cwd);
		assert.equal(fac.isExtensionSidecarRunning(), true);
		assert.equal(loaded.errors.length, 1);
		assert.equal(loaded.errors[0].path, join(fixtures, "throws-on-load.ts"));
		assert.equal(loaded.errors[0].error, "Failed to load extension: throws-on-load: factory failed on purpose");
		assert.deepEqual(loaded.errors, referenceErrors);
		assert.deepEqual(
			loaded.extensions.map((e) => e.path),
			paths.filter((p) => !p.endsWith("throws-on-load.ts")),
		);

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
		// Renderers do not cross the boundary; todo's tool keeps working with the default renderer. Said once.
		assert.deepEqual(
			stderrLines.filter((line) => line.startsWith("[pi-ext-host]")),
			[`[pi-ext-host] ${join(examples, "todo.ts")}: tool renderers (todo) is not supported for dynamic extensions`],
		);
	} finally {
		fac.setExtensionSidecarStderr(undefined);
		const started = Date.now();
		await fac.shutdownExtensionSidecar();
		assert.equal(fac.isExtensionSidecarRunning(), false);
		assert.ok(Date.now() - started < 2000, "host shut down promptly");
	}
});

test("looking up one virtual module leaves the other packages unevaluated", async () => {
	const outfile = join(work, "modules.mjs");
	// Keep Pi's alias table. Give each of its imports an observable initialization.
	await esbuild.build({
		entryPoints: [join(root, ".stage/pi/packages/coding-agent/src/core/extensions/virtual-modules.ts")],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		plugins: [lazyVirtualModules, {
			name: "probe-virtual-imports",
			setup(build) {
				build.onResolve({ filter: /^(?:@earendil-works\/|typebox|\.{1,2}\/)/ }, ({ path }) => ({ path, namespace: "probe" }));
				build.onLoad({ filter: /.*/, namespace: "probe" }, ({ path }) => ({
					contents: path === "typebox"
						? "export let n = 0; export function increment() { n++; }"
						: `throw new Error("initialized " + ${JSON.stringify(path)});`,
				}));
			},
		}],
	});
	const { VIRTUAL_MODULES: modules } = await import(pathToFileURL(outfile).href);
	assert.ok("@earendil-works/pi-tui" in modules);
	assert.equal(modules.typebox, modules["@sinclair/typebox"]);
	modules.typebox.increment();
	assert.equal(modules["@sinclair/typebox"].n, 1);
	assert.throws(() => modules["@earendil-works/pi-tui"], /initialized @earendil-works\/pi-tui/);
});

test("the first dynamic import starts one host that can resolve Pi and TypeBox aliases later", { timeout: 60000 }, async () => {
	const light = join(work, "light.ts");
	writeFileSync(light, `
		import { Type } from "typebox";
		export default function (pi) {
			pi.registerTool({
				name: "host_pid", label: "Host", description: "Identify the host", parameters: Type.Object({}),
				async execute() { return { content: [{ type: "text", text: String(process.pid) }], details: {} }; },
			});
		}
	`);
	const aliases = join(work, "aliases.ts");
	writeFileSync(aliases, `
		import assert from "node:assert/strict";
		export default async function (pi) {
			for (const [name, member] of [
				["pi-ai", "getModel"], ["pi-ai/compat", "getModel"], ["pi-ai/models", "createModels"],
				["pi-ai/providers/all", "getBuiltinModel"], ["pi-agent-core", "Agent"],
				["pi-coding-agent", "SessionManager"], ["pi-tui", "Text"],
			]) {
				const current = await import("@earendil-works/" + name);
				assert.equal(typeof current[member], "function", name);
				assert.equal(require("@mariozechner/" + name)[member], current[member], name);
			}
			for (const [name, member] of [["typebox", "Type"], ["typebox/compile", "Compile"], ["typebox/value", "Value"]]) {
				const current = await import(name);
				assert.ok(current[member], name);
				assert.equal(require("@sinclair/" + name)[member], current[member], name);
			}
			const { Type } = require("typebox");
			const ai = require("@earendil-works/pi-ai");
			assert.equal(ai.Type, Type);
			// The full SDK registers these providers on import, before an extension asks for a model.
			assert.equal(typeof ai.getClassifierApiProvider("pi-decision")?.classify, "function");
			assert.equal(typeof ai.getImagesApiProvider("pi-image")?.generateImages, "function");
			assert.equal(require("@mariozechner/pi-ai/compat").Type, Type);
			const [model] = ai.getModels("openai");
			assert.equal(require("@earendil-works/pi-ai/providers/all").getBuiltinModel("openai", model.id), model);
			pi.registerCommand("aliases", { description: String(process.pid), handler: async () => {} });
		}
	`);
	try {
		await fac.loadExtensions([], work, fac.createEventBus());
		assert.equal(fac.isExtensionSidecarRunning(), false);
		const { world, loaded } = await loadWorld(fac, [light], work);
		assert.deepEqual(loaded.errors, []);
		assert.equal(fac.isExtensionSidecarRunning(), true);
		const later = await fac.loadExtensions([aliases], work, fac.createEventBus());
		assert.deepEqual(later.errors, []);
		const hostPid = later.extensions[0].commands.get("aliases").description;
		assert.equal(text(await tool(world, "host_pid").execute("pid", {})), hostPid);
	} finally {
		await fac.shutdownExtensionSidecar();
	}
});

test("only the host gets the default compile cache and it honors overrides", { timeout: 60000 }, async () => {
	const file = join(work, "cache.ts");
	writeFileSync(file, `
		import { getCompileCacheDir } from "node:module";
		export default function (pi) {
			pi.registerCommand("cache", { description: getCompileCacheDir() ?? "off", handler: async () => {} });
		}
	`);
	async function cacheDir() {
		try {
			const loaded = await fac.loadExtensions([file], work, fac.createEventBus());
			assert.deepEqual(loaded.errors, []);
			return loaded.extensions[0].commands.get("cache").description;
		} finally {
			await fac.shutdownExtensionSidecar();
		}
	}
	const keys = ["TMPDIR", "TEMP", "TMP", "NODE_COMPILE_CACHE", "NODE_DISABLE_COMPILE_CACHE"];
	const saved = new Map(keys.map((key) => [key, process.env[key]]));
	try {
		process.env.TMPDIR = process.env.TEMP = process.env.TMP = work;
		delete process.env.NODE_COMPILE_CACHE;
		delete process.env.NODE_DISABLE_COMPILE_CACHE;
		assert.equal(dirname(await cacheDir()), join(work, "node-compile-cache"));
		assert.equal(process.env.NODE_COMPILE_CACHE, undefined);
		process.env.NODE_COMPILE_CACHE = join(work, "custom cache");
		assert.equal(dirname(await cacheDir()), process.env.NODE_COMPILE_CACHE);
		delete process.env.NODE_COMPILE_CACHE;
		process.env.NODE_DISABLE_COMPILE_CACHE = "1";
		assert.equal(await cacheDir(), "off");
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("the ASCII host bundle still transforms fresh TypeScript and renders Unicode math", async () => {
	assert.ok(isAscii(readFileSync(hostScript)), "non-ASCII output can double V8's source storage");
	// A new path forces a jiti cache miss even when the examples have already been transformed.
	const path = join(work, "unicode.ts");
	writeFileSync(path, String.raw`
		import { Markdown, renderLatex } from "@earendil-works/pi-tui";
		export default function (pi: any) {
			const description = JSON.stringify([
				renderLatex("\\sin\\sqrt{x}"),
				renderLatex("x^{a∗}", { display: true }),
				new Markdown("$x≤**y**", 0, 0, { bold: (s: string) => s }).render(20)[0].trim(),
			]);
			pi.registerCommand("unicode", { description, handler: async () => {} });
		}
	`);
	try {
		const loaded = await fac.loadExtensions([path], work, fac.createEventBus());
		assert.deepEqual(loaded.errors, []);
		const description = loaded.extensions[0].commands.get("unicode").description;
		assert.deepEqual(JSON.parse(description), ["sin √x", " a∗\nx", "$x≤**y**"]);
	} finally {
		await fac.shutdownExtensionSidecar();
	}
});

test("a module without a factory is reported like in-process; a reload re-imports in a fresh host instance", { timeout: 60000 }, async () => {
	const noFactory = join(fixtures, "no-factory.ts");
	const probe = join(fixtures, "probe.ts");
	const quiet = () => {};
	const referenceErrors = (await ref.loadExtensions([noFactory], work, ref.createEventBus())).errors;
	fac.setExtensionSidecarStderr(quiet);
	try {
		fac.clearExtensionCache();
		const loaded = await fac.loadExtensionsCached([noFactory, probe], work, fac.createEventBus());
		assert.deepEqual(loaded.errors, referenceErrors);
		assert.match(loaded.errors[0].error, /does not export a valid factory function/);

		// loadExtensionsCached (what /reload uses) keeps the factory and runs it again: the second run re-imports the
		// path, so it gets its own host-side instance, as a second factory call in-process gets a fresh closure.
		h = fac;
		const first = await makeWorld(loaded.extensions, loaded.runtime, work);
		await first.runner.emit({ type: "session_start", reason: "startup" });
		assert.ok(first.runner.getAllRegisteredTools().some((t) => t.definition.name === "late_tool"));
		const again = await fac.loadExtensionsCached([probe], work, fac.createEventBus());
		assert.deepEqual(again.errors, []);
		const second = await makeWorld(again.extensions, again.runtime, work);
		assert.equal(
			second.runner.getAllRegisteredTools().some((t) => t.definition.name === "late_tool"),
			false,
			"the reloaded instance starts from its factory, not from the first instance's state",
		);
		assert.equal((await tool(second, "probe_state").execute("r1", {})).details.flag, false);
		first.runner.setFlagValue("probe-flag", true);
		assert.equal((await tool(first, "probe_state").execute("r2", {})).details.flag, true, "the first instance still works");
		assert.equal((await tool(second, "probe_state").execute("r3", {})).details.flag, false);
		fac.clearExtensionCache();
	} finally {
		fac.setExtensionSidecarStderr(undefined);
		await fac.shutdownExtensionSidecar();
	}
});

test("a tool call is cancelled in the host when its signal aborts, and calls fail once the host is gone", { timeout: 60000 }, async () => {
	fac.setExtensionSidecarStderr(() => {});
	const { world } = await loadWorld(fac, [join(fixtures, "probe.ts")], work);
	const slow = tool(world, "slow_count");
	const controller = new AbortController();
	const started = Date.now();
	const pending = slow.execute("k1", { n: 100, ms: 1000 }, controller.signal, () => {});
	setTimeout(() => controller.abort(), 50);
	const result = await pending;
	assert.equal(text(result), "aborted at 1");
	assert.ok(Date.now() - started < 900, "aborted well before the step interval");

	await fac.shutdownExtensionSidecar();
	fac.setExtensionSidecarStderr(undefined);
	await assert.rejects(slow.execute("k2", { n: 1 }), /Extension host is not running/);
});

/** Spawns the host directly and returns helpers for raw protocol tests. */
function rawHost(stderrMode) {
	const child = spawn(process.execPath, [hostScript], { cwd: work, stdio: ["pipe", "pipe", stderrMode] });
	const io = { child, stdout: "", stderr: "" };
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		io.stdout += chunk;
	});
	if (child.stderr) {
		child.stderr.setEncoding("utf8").on("data", (chunk) => {
			io.stderr += chunk;
		});
	}
	io.exited = new Promise((resolveExit) => child.on("exit", (code) => resolveExit(code)));
	return io;
}

test("the host exits on stdin EOF and keeps stdout to protocol lines", { timeout: 60000 }, async () => {
	const io = rawHost("pipe");
	io.child.stdin.write(
		`${JSON.stringify({
			id: "n1",
			method: "import",
			params: { protocol: "pi-ext-host/1", cwd: work, path: join(fixtures, "probe.ts"), flags: {} },
		})}\n`,
	);
	await waitFor(() => io.stdout.includes('"id":"n1"'), 30000);
	io.child.stdin.end();
	assert.equal(await io.exited, 0);
	const messages = io.stdout
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	for (const message of messages) assert.ok(typeof message.id === "string" || typeof message.notify === "string");
	const answer = messages.find((message) => message.id === "n1");
	assert.equal(answer.result.kind, "ok");
	assert.ok(answer.result.extension.tools.some((t) => t.name === "slow_count"));
	assert.match(io.stderr, /probe: console.log during load/);
});

test("protocol version mismatch is refused", { timeout: 60000 }, async () => {
	const io = rawHost("ignore");
	io.child.stdin.write(
		`${JSON.stringify({ id: "n1", method: "import", params: { protocol: "pi-ext-host/0", cwd: work, path: join(fixtures, "probe.ts"), flags: {} } })}\n`,
	);
	await waitFor(() => io.stdout.includes("\n"), 30000);
	io.child.stdin.write(`${JSON.stringify({ id: "n2", method: "shutdown" })}\n`);
	assert.equal(await io.exited, 0);
	const first = JSON.parse(io.stdout.split("\n")[0]);
	assert.match(first.error.message, /Protocol mismatch/);
});
