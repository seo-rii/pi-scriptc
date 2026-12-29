// Separately compiled plugins (docs/native-plugins.md) end-to-end test.
//
//   node --test test/native-plugin.test.mjs
//
// Builds the scenario's extensions with scripts/plugin.mjs, once into a native executable and once for the Node host,
// and loads the results with Pi's own loader through the worker's importer. Both must leave the transcript that the
// TypeScript sources leave inside Pi's process. The other tests cover what only a plugin has: a process that starts
// with the first call, a context without the fields the plugin does not read, and a manifest that does not fit.
//
// Needs a staged tree (node scripts/stage.mjs) and the native toolchain. The compilation takes most of the time.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { keepPiAiSideEffects, realJitiLoaders } from "../scripts/build-ext-host.mjs";
import { buildHarness, loadWorld, scenario, text, tool, waitFor } from "./fixtures/ext-host-world.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const examples = join(root, ".stage", "pi", "packages", "coding-agent", "examples", "extensions");
const fixtures = join(root, "test", "fixtures", "extensions");
const sources = [
	...["hello", "permission-gate", "protected-paths", "todo"].map((name) => join(examples, `${name}.ts`)),
	join(fixtures, "probe.ts"),
];
const entries = (dir) => sources.map((path) => join(dir, `${basename(path, ".ts")}.js`));

let work;
let ref;
let fac;
let native; // the plugin directory with an executable
let hosted; // the same plugins for the Node host
const logs = {};

function run(name, args, env = {}) {
	return new Promise((settle) => {
		const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
		logs[name] = "";
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (logs[name] += chunk));
		child.on("exit", (code) => settle(code));
	});
}

const plugin = (name, args, env) => run(name, [join(root, "scripts", "plugin.mjs"), ...args], env);

before(async () => {
	work = fs.mkdtempSync(join(tmpdir(), "pi-native-plugin-test-"));
	native = join(work, "native");
	hosted = join(work, "hosted");
	const hostScript = join(work, "pi-ext-host.mjs");
	assert.equal(await run("host", [join(root, "scripts", "build-ext-host.mjs"), "--outfile", hostScript]), 0, logs.host);
	process.env.PI_SCRIPTC_EXT_HOST = hostScript;
	process.env.PI_SCRIPTC_NODE = process.execPath;
	// Where Pi reads its own version, which a plugin must have been built for.
	process.env.PI_PACKAGE_DIR = join(root, "upstream", "pi", "packages", "coding-agent");
	const built = process.env.PI_SCRIPTC_TEST_PLUGIN;
	const [nativeStatus, hostedStatus] = await Promise.all([
		built ? fs.promises.cp(built, native, { recursive: true }).then(() => 0) : plugin("native", ["build", ...sources, "-o", native]),
		plugin("hosted", ["build", "--node", ...sources, "-o", hosted]),
		buildHarness(join(work, "harness-reference.mjs"), [realJitiLoaders, keepPiAiSideEffects]).then((bundle) => (ref = bundle)),
		buildHarness(join(work, "harness-factory.mjs"), [keepPiAiSideEffects]).then((bundle) => (fac = bundle)),
	]);
	assert.equal(nativeStatus, 0, logs.native);
	assert.equal(hostedStatus, 0, logs.hosted);
}, { timeout: 600_000 });

after(async () => {
	if (fac) await fac.shutdownExtensionSidecar();
	if (work) fs.rmSync(work, { recursive: true, force: true });
});

/** Runs `use` with the host's stderr collected, and shuts every host down after it. */
async function withHosts(use) {
	const lines = [];
	fac.setExtensionSidecarStderr((line) => lines.push(line));
	try {
		return await use(lines);
	} finally {
		fac.setExtensionSidecarStderr(undefined);
		await fac.shutdownExtensionSidecar();
	}
}

async function reference() {
	const log = console.log;
	const write = process.stdout.write;
	console.log = () => {};
	process.stdout.write = function (chunk, ...rest) {
		return String(chunk).startsWith("probe:") || write.call(process.stdout, chunk, ...rest);
	};
	try {
		const { world, eventBus, loaded } = await loadWorld(ref, sources, work);
		assert.deepEqual(loaded.errors, []);
		return await scenario(world, eventBus);
	} finally {
		console.log = log;
		process.stdout.write = write;
	}
}

for (const kind of ["native", "hosted"]) {
	test(`${kind} plugins behave like the same extensions inside Pi's process`, { timeout: 120_000 }, async () => {
		const expected = await reference();
		await withHosts(async (stderr) => {
			const dir = kind === "native" ? native : hosted;
			const { world, eventBus, loaded } = await loadWorld(fac, entries(dir), work);
			assert.deepEqual(loaded.errors, []);
			const actual = await scenario(world, eventBus);
			if (process.env.EXT_HOST_TEST_DUMP) process.stderr.write(`${JSON.stringify(actual, null, 1)}\n${stderr.join("\n")}\n`);
			for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
				assert.deepEqual(actual[i], expected[i], `step ${i}: ${expected[i]?.[0] ?? actual[i]?.[0]}`);
			}
			assert.ok(stderr.includes("probe: console.log during load"));
			assert.ok(stderr.includes("probe: process.stdout.write during load"));
			assert.deepEqual(stderr.filter((line) => line.startsWith("(") || line.startsWith("[")), [
				`[pi-ext-host] ${join(dir, "todo.js")}: tool renderers (todo) is not supported for dynamic extensions`,
			]);
		});
	});
}

/** A copy of the native plugin directory whose manifest `edit` may change. */
function variant(name, edit) {
	const dir = join(work, name);
	fs.cpSync(native, dir, { recursive: true });
	const file = join(dir, "pi-plugin.json");
	const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
	edit?.(manifest, (entry) => manifest.plugins.find((item) => item.entry === entry));
	fs.writeFileSync(file, JSON.stringify(manifest));
	return dir;
}

/** The same, with every message to the executable also written to the returned file. */
function recorded(name) {
	const dir = variant(name);
	const file = join(dir, "requests");
	fs.renameSync(join(dir, "pi-plugin"), join(dir, "real"));
	fs.writeFileSync(join(dir, "pi-plugin"), `#!/bin/sh\ntee -a "${file}" | "${join(dir, "real")}"\n`, { mode: 0o755 });
	return { dir, requests: () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []) };
}

const bash = (command) => ({ type: "tool_call", toolName: "bash", toolCallId: "b", input: { command } });

test("registering costs no process: the first call starts it, and later calls and plugins share it", async () => {
	const { dir, requests } = recorded("lazy");
	await withHosts(async (stderr) => {
		const { world, loaded } = await loadWorld(fac, [join(dir, "hello.js"), join(dir, "permission-gate.js"), join(dir, "todo.js")], work);
		assert.deepEqual(loaded.errors, []);
		assert.deepEqual(world.runner.getAllRegisteredTools().map((t) => t.definition.name), ["hello", "todo"]);
		assert.equal(world.runner.hasHandlers("tool_call"), true);
		await world.runner.emit({ type: "agent_start" });
		assert.equal(fac.isExtensionSidecarRunning(), false);
		assert.deepEqual(requests(), []);

		// Calls that arrive while the process starts wait for the same import.
		const hello = tool(world, "hello");
		const greetings = await Promise.all(["A", "B"].map((name) => hello.execute(name, { name })));
		assert.deepEqual(greetings.map(text), ["Hello, A!", "Hello, B!"]);
		assert.equal(fac.isExtensionSidecarRunning(), true);
		assert.deepEqual(requests().map((r) => r.method), ["import", "tool", "tool"]);
		assert.deepEqual(await world.runner.emitToolCall(bash("sudo ls")), { block: true, reason: "Blocked by user" });
		const imports = requests().filter((r) => r.method === "import").map((r) => basename(r.params.path));
		assert.deepEqual(imports, ["hello.js", "permission-gate.js"], "todo was not needed");
		assert.deepEqual(stderr.filter((line) => line.startsWith("[pi-plugin]")), []);
	});
});

test("a call carries only the context fields the plugin's source reads", async () => {
	const { dir, requests } = recorded("fields");
	await withHosts(async () => {
		const { world, loaded } = await loadWorld(fac, entries(dir), work);
		assert.deepEqual(loaded.errors, []);
		await world.runner.emitToolCall(bash("ls"));
		await tool(world, "hello").execute("h", { name: "x" });
		await tool(world, "todo").execute("t", { action: "list" });
		const sent = new Map();
		const names = new Map(requests().filter((r) => r.method === "import").map((r, ext) => [ext, basename(r.params.path)]));
		for (const { method, params } of requests()) if (method !== "import") sent.set(names.get(params.ext), Object.keys(params.ctx ?? {}).sort());
		assert.deepEqual(sent.get("permission-gate.js"), ["flags", "hasUI"]);
		assert.deepEqual(sent.get("protected-paths.js"), ["flags"]);
		assert.deepEqual(sent.get("hello.js"), ["flags"]);
		// Plugins of one process share the fields it has already received, so a later call carries only what changed.
		assert.deepEqual(sent.get("probe.js"), ["activeTools", "cwd", "flags", "isIdle", "mode", "model", "session", "sessionName", "systemPrompt", "theme", "thinkingLevel"]);
		assert.deepEqual(sent.get("todo.js"), ["flags"], "mode and session went to probe.ts before");
	});
});

test("reading a field that the manifest leaves out is an error, not an old value", async () => {
	const dir = variant("undeclared", (_manifest, plugin) => {
		plugin("permission-gate.js").context = [];
	});
	await withHosts(async () => {
		const { world } = await loadWorld(fac, [join(dir, "permission-gate.js")], work);
		await assert.rejects(async () => {
			const result = await world.runner.emitToolCall(bash("sudo ls"));
			throw new Error(JSON.stringify(result) + JSON.stringify(world.errors));
		}, /built to run without \\?"hasUI/);
	});
});

test("a plugin that cannot run natively says so once and runs its JavaScript in Node, or fails in a build without Node", async () => {
	const { target } = JSON.parse(fs.readFileSync(join(native, "pi-plugin.json"), "utf8"));
	for (const [name, edit, reason] of [
		["old-pi", (m) => (m.pi = "1.0.0"), /it was built for Pi 1\.0\.0, this is Pi/],
		["old-protocol", (m) => (m.protocol = "pi-ext-host/0"), /it speaks pi-ext-host\/0/],
		["other-target", (m) => (m.target = "darwin-arm64"), new RegExp(`it was built for darwin-arm64, this is ${target}`)],
		["no-executable", (m) => (m.executable = "gone"), /gone is missing/],
		["bad-schema", (m) => (m.schema = "pi-scriptc/plugin@9"), /unknown schema/],
	]) {
		const dir = variant(name, edit);
		const files = [join(dir, "hello.js"), join(dir, "todo.js")];
		await withHosts(async (stderr) => {
			const { world, loaded } = await loadWorld(fac, files, work);
			assert.deepEqual(loaded.errors, []);
			assert.equal(text(await tool(world, "hello").execute("h", { name: "Node" })), "Hello, Node!");
			const said = stderr.filter((line) => line.startsWith("[pi-plugin]"));
			assert.equal(said.length, 1, said.join("\n"));
			assert.match(said[0], reason);
		});
		process.env.PI_SCRIPTC_NODE_HOSTS = "0";
		try {
			await withHosts(async () => {
				const { errors } = await fac.loadExtensions(files, work, fac.createEventBus());
				assert.equal(errors.length, 2);
				assert.match(errors[0].error, reason);
			});
		} finally {
			delete process.env.PI_SCRIPTC_NODE_HOSTS;
		}
	}
	process.env.PI_SCRIPTC_NODE_HOSTS = "0";
	const node = process.env.PI_SCRIPTC_NODE;
	process.env.PI_SCRIPTC_NODE = join(work, "no-node-here");
	try {
		await withHosts(async () => {
			const { world, loaded } = await loadWorld(fac, [...entries(native), join(examples, "hello.ts")], work);
			assert.equal(loaded.errors.length, 1);
			assert.match(loaded.errors[0].error, /npm run plugin -- build/);
			assert.equal(text(await tool(world, "hello").execute("h", { name: "native" })), "Hello, native!");
		});
	} finally {
		delete process.env.PI_SCRIPTC_NODE_HOSTS;
		process.env.PI_SCRIPTC_NODE = node;
	}
});

test("a manifest that no longer matches gives way to what the plugin registers", async () => {
	const dir = variant("changed", (_manifest, plugin) => {
		plugin("hello.js").descriptor.tools[0].description = "An older description";
	});
	await withHosts(async (stderr) => {
		const { world } = await loadWorld(fac, [join(dir, "hello.js")], work);
		assert.equal(world.runner.getToolDefinition("hello").description, "An older description");
		assert.equal(text(await tool(world, "hello").execute("h", { name: "x" })), "Hello, x!");
		assert.match(world.runner.getToolDefinition("hello").description, /simple greeting/i);
		assert.ok(stderr.some((line) => /registered something else than when it was built/.test(line)), stderr.join("\n"));
	});
});

test("each plugin directory has its own process, and one that dies leaves the others alone", async () => {
	const [one, two] = [variant("one"), variant("two")];
	await withHosts(async () => {
		const first = await loadWorld(fac, [join(one, "hello.js"), join(one, "probe.js")], work);
		const second = await loadWorld(fac, [join(two, "todo.js")], work);
		const running = () => fs.readdirSync("/proc").filter((pid) => {
			try {
				return /^\d+$/.test(pid) && [one, two].some((dir) => fs.readlinkSync(`/proc/${pid}/exe`).startsWith(dir));
			} catch {
				return false;
			}
		});
		await tool(second.world, "todo").execute("t", { action: "add", text: "survive" });
		const pids = running();
		assert.equal(pids.length, 2);
		const victim = pids.find((pid) => fs.readlinkSync(`/proc/${pid}/exe`).startsWith(one));
		const pending = tool(first.world, "slow_count").execute("s", { n: 100, ms: 1000 });
		process.kill(Number(victim), "SIGKILL");
		await assert.rejects(pending, /Extension host killed by SIGKILL/);
		await assert.rejects(tool(first.world, "hello").execute("h", { name: "x" }), /not running/);
		assert.match(text(await tool(second.world, "todo").execute("t", { action: "list" })), /survive/);
		assert.ok(await waitFor(() => running().length === 1));
		// Loading it again, as /reload does, starts a new process.
		const again = await loadWorld(fac, [join(one, "hello.js")], work);
		assert.equal(text(await tool(again.world, "hello").execute("h", { name: "again" })), "Hello, again!");
	});
});

test("two live users of a cached lazy factory get distinct instances in the same host", async () => {
	await withHosts(async () => {
		fac.clearExtensionCache();
		const load = async () => {
			const loaded = await fac.loadExtensionsCached([join(native, "todo.js")], work, fac.createEventBus());
			assert.deepEqual(loaded.errors, []);
			return loaded.extensions[0].tools.get("todo").definition;
		};
		const before = await load();
		await before.execute("a", { action: "add", text: "first instance" }, undefined, undefined, undefined);
		const again = await load();
		assert.match(text(await again.execute("b", { action: "list" }, undefined, undefined, undefined)), /No todos/);
		assert.match(text(await before.execute("c", { action: "list" }, undefined, undefined, undefined)), /first instance/);
		fac.clearExtensionCache();
	});
});
