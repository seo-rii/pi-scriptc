// Separately compiled plugins in a built worker, as a user installs them: -e, `install`, `remove` and the extensions
// directory. test/native-plugin.test.mjs covers the behavior of the plugins.
//
//   node scripts/build-worker.mjs --node-only      (or a full build)
//   node --test test/native-plugin-cli.test.mjs
//
// Tests every worker in out/ or PI_SCRIPTC_OUT. PI_SCRIPTC_TEST_PLUGINS names a directory with prebuilt counter/
// and greeter/ packages for the worker's platform. To test a cross-build on Linux, set PI_SCRIPTC_TEST_WINE to
// the Wine executable and use Linux paths for those directories and, optionally, PI_SCRIPTC_TEST_WIN_NODE (node.exe).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { variants } from "../scripts/variants.mjs";
import { binaries, nativeVariant, outDir, root, runTerminal, startServer } from "./conformance/harness.mjs";

const wine = process.env.PI_SCRIPTC_TEST_WINE;
const windows = process.platform === "win32" || Boolean(wine);
const built = process.env.PI_SCRIPTC_TEST_PLUGINS && resolve(process.env.PI_SCRIPTC_TEST_PLUGINS);
const nodeExe = wine ? process.env.PI_SCRIPTC_TEST_WIN_NODE && resolve(process.env.PI_SCRIPTC_TEST_WIN_NODE) : process.execPath;
const native = wine ? join(outDir, "native/pi-native.exe") : binaries.native;
if (wine) assert.ok(built, "PI_SCRIPTC_TEST_WINE needs Windows packages in PI_SCRIPTC_TEST_PLUGINS");
if (wine || process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1") assert.ok(fs.existsSync(native), `Missing worker: ${native}`);
const workers = wine
	? [["native", [resolve(wine), native]]]
	: Object.entries({ native: [native], node: [process.execPath, binaries.node] }).filter(([runtime]) => fs.existsSync(binaries[runtime]));
if (!workers.length) test("native plugin CLI", { skip: "no worker in " + outDir });
const examples = join(root, fs.existsSync(join(root, ".stage/pi")) ? ".stage/pi" : "upstream/pi", "packages/coding-agent/examples/extensions");
const plugins = {
	counter: [`word-count=${join(root, "extensions/static/word-count.ts")}`, `protected-paths=${join(examples, "protected-paths.ts")}`],
	greeter: [`hello=${join(examples, "hello.ts")}`],
};

// Wine maps the Linux root to Z:. Its launcher and the fixture server still take Linux paths.
const workerPath = (path) => wine && path.startsWith("/") ? `Z:${path.replaceAll("/", "\\")}` : path;

let work;
before(() => {
	if (!workers.length) return;
	work = fs.mkdtempSync(join(tmpdir(), "pi native plugin-"));
	for (const [name, inputs] of Object.entries(plugins)) {
		const dir = join(work, name);
		if (built) fs.cpSync(join(built, name), dir, { recursive: true });
		else execFileSync(process.execPath, [join(root, "scripts/plugin.mjs"), "build", ...inputs, "-o", dir], { stdio: ["ignore", "ignore", "inherit"] });
		if (windows) {
			assert.ok(fs.statSync(join(dir, "pi-plugin.exe")).isFile(), `Missing Windows plugin: ${name}`);
			continue;
		}
		// On POSIX, record each start of the plugin's process.
		fs.renameSync(join(dir, "pi-plugin"), join(dir, "real"));
		fs.writeFileSync(join(dir, "pi-plugin"), `#!/bin/sh\necho ${name} >> "$STARTS"\necho $$ >> "$STARTS.pids"\nexec "\${0%/*}/real" "$@"\n`, { mode: 0o755 });
	}
});
after(() => {
	if (work) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
});

const call = (name, args) => ({ toolCalls: [{ id: `call-${name}`, name, arguments: args }] });
const count = call("word_count", { text: "one two" });
const greet = call("hello", { name: "you" });
const hasPty = !windows && process.platform === "linux" &&
	spawnSync("script", ["--version"], { encoding: "utf8" }).stdout?.includes("util-linux");

function capabilities(runtime) {
	if (runtime === "native") return variants[nativeVariant()];
	// --node-only has no native build.json, and an old native worker may be a different variant.
	const help = execFileSync(process.execPath, [binaries.node, "--help"], { encoding: "utf8" });
	return { nodeHosts: help.includes("--node-tui "), terminal: help.includes("--resume ") };
}

for (const [runtime, command] of workers) {
	const { nodeHosts, terminal } = capabilities(runtime);

	/** Runs the worker several times with the same settings. Each run has its own model answers. */
	async function session(t, allowNode = false) {
		const home = fs.mkdtempSync(join(work, "home-"));
		const agent = join(home, "agent");
		fs.mkdirSync(agent);
		const starts = join(home, "starts");
		const node = windows ? (allowNode ? nodeExe : join(home, "missing-node.exe")) : join(home, "node");
		if (!windows) fs.writeFileSync(node, `#!/bin/sh\necho node >> "$STARTS"\necho $$ >> "$STARTS.pids"\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
		const env = {
			HOME: home, TMPDIR: home, PATH: join(home, "empty"), LANG: "C.UTF-8", NO_COLOR: "1", STARTS: starts,
			USERPROFILE: workerPath(home), TEMP: workerPath(home), TMP: workerPath(home), SystemRoot: process.env.SystemRoot,
			PI_CODING_AGENT_DIR: workerPath(agent), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
			PI_SCRIPTC_NODE: workerPath(node), PI_SCRIPTC_EXT_HOST: workerPath(binaries.extHost),
		};
		if (wine) {
			env.WINEPREFIX = process.env.WINEPREFIX || join(work, "prefix");
			env.WINEDEBUG = "-all";
			env.WINEDLLOVERRIDES = process.env.WINEDLLOVERRIDES || "mscoree,mshtml=";
		}
		const pi = (...args) => {
			const result = spawnSync(command[0], [...command.slice(1), ...args.map(workerPath)], { cwd: home, env, encoding: "utf8", timeout: 60_000 });
			assert.ifError(result.error);
			return result;
		};
		// A fresh Wine prefix writes setup messages to stderr. Keep them separate from plugin diagnostics.
		if (wine && !fs.existsSync(join(env.WINEPREFIX, "system.reg"))) {
			execFileSync(command[0], ["cmd", "/d", "/c", "ver"], { cwd: home, env, stdio: "ignore", timeout: 90_000 });
		}
		async function fixture(turns) {
			const server = await startServer(turns, home);
			t.after(() => server.stop());
			fs.writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
				baseUrl: server.baseUrl, api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture-model" }],
			} } }));
			return server;
		}
		return {
			home, agent, pi, starts,
			async interact(turns, steps) {
				const server = await fixture(turns);
				const worker = runtime === "node" ? '"$NODE" "$WORKER"' : '"$WORKER"';
				const args = "--model fixture/fixture-model --no-session --no-mcp --static-extensions none --tui-mode regular";
				const display = await runTerminal(`${worker} ${args}`, steps, {
					cwd: home, env: { ...env, WORKER: binaries[runtime], NODE: process.execPath },
					// Replacing a session can start two Node hosts and load two versions of the extension.
					timeoutMs: allowNode ? 60_000 : undefined,
				});
				return { display, requests: await server.requests() };
			},
			/** Prompts once. Also checks the exact process starts on platforms with shell wrappers. */
			async ask(turns, expectedStarts, ...args) {
				const server = await fixture([...turns, { text: ["done"] }]);
				fs.rmSync(starts, { force: true });
				const { status, stdout, stderr } = pi("--model", "fixture/fixture-model", "--no-session", ...args, "-p", "go");
				assert.equal(status, 0, stderr);
				assert.equal(stdout.trim(), "done");
				if (!windows) {
					const started = fs.existsSync(starts) ? fs.readFileSync(starts, "utf8").trim().split("\n").sort() : [];
					assert.deepEqual(started, expectedStarts);
				}
				const requests = await server.requests();
				server.stop();
				const last = requests.at(-1).body.messages.at(-1);
				return {
					tools: requests[0].body.tools.map((tool) => tool.function.name).filter((name) => ["word_count", "hello"].includes(name)).sort(),
					result: last.role === "tool" ? last.content : undefined,
					stderr,
				};
			},
		};
	}

	test(`${runtime}: -e runs plugins without Node, and starts only those that are needed`, async (t) => {
		const { home, ask } = await session(t);
		const manifest = join(home, "run.json");
		const [counter, greeter] = ["counter", "greeter"].map((name) => join(work, name));
		// CreateProcess cannot run a shell wrapper. Leave the path in place for discovery, but make an early
		// launch fail. The worker must advertise hello from its manifest even though only counter can start.
		const idle = windows ? join(home, "idle") : greeter;
		if (windows) {
			fs.cpSync(greeter, idle, { recursive: true, filter: (file) => basename(file) !== "pi-plugin.exe" });
			fs.mkdirSync(join(idle, "pi-plugin.exe"));
		}
		assert.deepEqual(await ask([count], ["counter"], "-e", counter, "-e", idle), {
			tools: ["hello", "word_count"], result: "2 words, 1 lines, 7 characters", stderr: "",
		});
		assert.deepEqual(await ask([], [], "-e", idle, "--run-manifest", manifest), { tools: ["hello"], result: undefined, stderr: "" });
		assert.equal(JSON.parse(fs.readFileSync(manifest, "utf8")).extensions.dynamicHost, "native-plugin");
		assert.deepEqual(await ask([greet], ["greeter"], "-e", greeter), { tools: ["hello"], result: "Hello, you!", stderr: "" });
	});

	test(`${runtime}: plugins are installed and removed one by one`, async (t) => {
		const { home, agent, pi, ask } = await session(t);
		assert.deepEqual(await ask([], []), { tools: [], result: undefined, stderr: "" });
		for (const name of ["counter", "greeter"]) {
			const { status, stderr } = pi("install", join(work, name));
			assert.equal(status, 0, stderr);
		}
		assert.match(pi("list").stdout, /counter[\s\S]*greeter/);
		const manifest = join(home, "run.json");
		assert.deepEqual(await ask([count], ["counter"], "--run-manifest", manifest), {
			tools: ["hello", "word_count"], result: "2 words, 1 lines, 7 characters", stderr: "",
		});
		assert.equal(JSON.parse(fs.readFileSync(manifest, "utf8")).extensions.dynamicHost, "native-plugin");
		assert.equal(pi("remove", join(work, "counter")).status, 0);
		assert.deepEqual(await ask([greet], ["greeter"]), { tools: ["hello"], result: "Hello, you!", stderr: "" });
		assert.equal(pi("remove", join(work, "greeter")).status, 0);
		assert.deepEqual(await ask([], []), { tools: [], result: undefined, stderr: "" });

		// The same directory, dropped into the user's extensions.
		fs.cpSync(join(work, "counter"), join(agent, "extensions/counter"), { recursive: true });
		assert.deepEqual(await ask([count], ["counter"]), {
			tools: ["word_count"], result: "2 words, 1 lines, 7 characters", stderr: "",
		});
		fs.rmSync(join(agent, "extensions/counter"), { recursive: true, maxRetries: 5 });
		assert.deepEqual(await ask([], []), { tools: [], result: undefined, stderr: "" });
		assert.ok(fs.existsSync(home));
	});

	for (const [action, replace] of [["/reload", true], ["/reload", false], ["/new", true], ["/new", false]]) {
		const ready = action === "/reload" ? "Reloaded keybindings" : "New session started";
		const change = replace ? "replaces a plugin at the same path" : "removes a plugin";
		test(`${runtime}: ${action} ${change} and stops its old host`, { skip: !terminal || !hasPty }, async (t) => {
			const { home, agent, starts, interact } = await session(t);
			const installed = join(agent, "extensions", "current");
			const install = (name) => fs.cpSync(join(work, name), installed, { recursive: true });
			install("counter");
			let oldHostRunning;
			const { requests } = await interact([count, { text: ["count-done"] }, ...(replace ? [greet] : []), { text: ["all-done"] }], [
				["clear/exit", "count\r"],
				["count-done", action + "\r", () => {
					fs.renameSync(installed, join(home, "old-counter"));
					if (replace) install("greeter");
				}],
				[ready, "finish\r", () => {
					// Check before the next tool call and before exiting the worker, which also closes every pipe.
					const pid = fs.readFileSync(starts + ".pids", "utf8").trim().split("\n")[0];
					oldHostRunning = fs.existsSync(`/proc/${pid}`);
				}],
				["all-done", "\x04"],
			]);
			assert.equal(oldHostRunning, false);
			assert.equal(fs.readFileSync(starts, "utf8"), replace ? "counter\ngreeter\n" : "counter\n");
			assert.equal(requests[1].body.messages.at(-1).content, "2 words, 1 lines, 7 characters");
			const names = requests[2].body.tools.map((tool) => tool.function.name);
			assert.ok(!names.includes("word_count"));
			assert.equal(names.includes("hello"), replace);
			if (replace) assert.equal(requests[3].body.messages.at(-1).content, "Hello, you!");
		});
	}

	for (const [action, reason, ready] of [
		["reload", "reload", "Reloaded keybindings"],
		["newSession", "new", "replacement-ready"],
		["fork", "fork", "Forked to new session"],
		// Pi can overwrite the session_start notification before the terminal draws it.
		["switchSession", "resume", "Resumed session"],
	]) {
		test(`${runtime}: an extension command can await ctx.${action}() in the retiring host`, {
			skip: !terminal || !hasPty || !nodeHosts,
		}, async (t) => {
			const { home, agent, starts, interact } = await session(t, true);
			const dir = join(agent, "extensions");
			fs.mkdirSync(dir);
			const path = join(dir, "reload.ts");
			const target = join(home, "resume.jsonl");
			if (action === "switchSession") {
				const header = { type: "session", id: "resume-id", version: 3, cwd: home, timestamp: new Date().toISOString() };
				fs.writeFileSync(target, JSON.stringify(header) + "\n");
			}
			const args = action === "fork" ? 'ctx.sessionManager.getLeafId(), { position: "at" }'
				: action === "switchSession" ? JSON.stringify(target) : "";
			fs.writeFileSync(path, `
				import { appendFileSync } from "node:fs";
				export default function (pi) {
					pi.on("session_shutdown", (event) => appendFileSync("events", event.reason + "\\n"));
					pi.registerCommand("replace", { handler: async (_args, ctx) => {
						await ctx.${action}(${args});
						appendFileSync("events", "returned\\n");
					} });
				}
			`);
			// Fork needs an existing message. Make one before replacing the source on disk.
			const { display } = await interact([{ text: ["before-command"] }, { text: ["after-command"] }], [
				["clear/exit", "start\r"],
				["before-command", "/replace\r", () => fs.writeFileSync(path, `
					export default function (pi) {
						pi.on("session_start", (_event, ctx) => ctx.ui.notify("replacement-ready"));
						pi.registerCommand("updated", { handler: async (_args, ctx) => ctx.ui.notify("new-command") });
					}
				`)],
				[ready, "/updated\r"],
				["new-command", "finish\r"],
				["after-command", "\x04", async () => {
					const [old, current] = fs.readFileSync(starts + ".pids", "utf8").trim().split("\n");
					assert.ok(current && fs.existsSync(`/proc/${current}`));
					await t.waitFor(() => assert.ok(!fs.existsSync(`/proc/${old}`)), { timeout: 5000 });
				}],
			]);
			assert.doesNotMatch(display, /Extension host (?:exited|is not running)/);
			assert.equal(fs.readFileSync(join(home, "events"), "utf8"), `${reason}\nreturned\n`);
			assert.equal(fs.readFileSync(starts, "utf8"), "node\nnode\n");
		});
	}

	test(`${runtime}: a cancelled session switch keeps the original extension host`, {
		skip: !terminal || !hasPty || !nodeHosts,
	}, async (t) => {
		const { agent, starts, interact } = await session(t, true);
		const dir = join(agent, "extensions");
		fs.mkdirSync(dir);
		fs.writeFileSync(join(dir, "stay.ts"), `
			export default function (pi) {
				let calls = 0;
				pi.on("session_before_switch", () => ({ cancel: true }));
				pi.registerCommand("stay", { handler: async (_args, ctx) => {
					if ((await ctx.newSession()).cancelled) ctx.ui.notify("stayed-" + ++calls);
				} });
			}
		`);
		await interact([], [["clear/exit", "/stay\r"], ["stayed-1", "/stay\r"], ["stayed-2", "\x04"]]);
		assert.equal(fs.readFileSync(starts, "utf8"), "node\n");
	});

	test(`${runtime}: a plugin built for another platform reports its JavaScript fallback`, {
		skip: !nodeHosts || !nodeExe,
	}, async (t) => {
		const { home, ask } = await session(t, true);
		const foreign = join(home, "foreign");
		fs.cpSync(join(work, "greeter"), foreign, { recursive: true });
		const path = join(foreign, "pi-plugin.json");
		const info = JSON.parse(fs.readFileSync(path, "utf8"));
		info.target = "other-platform";
		fs.writeFileSync(path, JSON.stringify(info));
		const manifest = join(home, "run.json");
		const { result, stderr } = await ask([greet], ["node"], "-e", foreign, "--run-manifest", manifest);
		assert.equal(result, "Hello, you!");
		assert.match(stderr, /it was built for other-platform/);
		assert.equal(JSON.parse(fs.readFileSync(manifest, "utf8")).extensions.dynamicHost, "node-sidecar");
	});

	const mixed = !nodeHosts ? "is refused with the way out" : nodeExe ? "runs in the Node host" : "reports a missing Node host";
	test(`${runtime}: a TypeScript extension beside a plugin ${mixed}`, async (t) => {
		const { home, ask, pi } = await session(t, Boolean(nodeHosts && nodeExe));
		const source = join(home, "hello.ts");
		fs.copyFileSync(join(examples, "hello.ts"), source);
		const args = ["-e", join(work, "counter"), "-e", source];
		if (nodeHosts && nodeExe) {
			const manifest = join(home, "run.json");
			const { tools, result } = await ask([count, greet], ["counter", "node"], ...args, "--run-manifest", manifest);
			assert.deepEqual({ tools, result }, { tools: ["hello", "word_count"], result: "Hello, you!" });
			assert.equal(JSON.parse(fs.readFileSync(manifest, "utf8")).extensions.dynamicHost, "mixed");
		} else {
			const { stderr } = pi("--model", "fixture/fixture-model", "--no-session", ...args, "-p", "go");
			assert.match(stderr, nodeHosts ? /missing-node\.exe|Extension host failed to start/ : /only as native plugins.*plugin -- build/);
		}
	});
}
