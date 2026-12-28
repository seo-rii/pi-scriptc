// Separately compiled plugins in a built worker, as a user installs them: -e, `install`, `remove` and the extensions
// directory, with a Node that records when it is used. test/native-plugin.test.mjs covers the behavior of the plugins.
//
//   node scripts/build-worker.mjs --node-only      (or a full build)
//   node --test test/native-plugin-cli.test.mjs
//
// Tests every worker that is there, in out/ or PI_SCRIPTC_OUT. PI_SCRIPTC_TEST_PLUGINS names a directory with plugins
// from an earlier run.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { variants } from "../scripts/variants.mjs";
import { binaries, nativeVariant, outDir, root, startServer } from "./conformance/harness.mjs";

const workers = Object.entries({ native: [binaries.native], node: [process.execPath, binaries.node] })
	.filter(([runtime]) => fs.existsSync(binaries[runtime]));
const skip = process.platform === "win32" ? "records the starts with shell scripts" : workers.length === 0 && "no worker in " + outDir;
const examples = join(root, ".stage/pi/packages/coding-agent/examples/extensions");
const plugins = {
	counter: [`word-count=${join(root, "extensions/static/word-count.ts")}`, `protected-paths=${join(examples, "protected-paths.ts")}`],
	greeter: [`hello=${join(examples, "hello.ts")}`],
};

let work;
before(() => {
	if (skip) return;
	work = fs.mkdtempSync(join(tmpdir(), "pi native plugin-"));
	const built = process.env.PI_SCRIPTC_TEST_PLUGINS && resolve(process.env.PI_SCRIPTC_TEST_PLUGINS);
	for (const [name, inputs] of Object.entries(plugins)) {
		const dir = join(work, name);
		if (built) fs.cpSync(join(built, name), dir, { recursive: true });
		else execFileSync(process.execPath, [join(root, "scripts/plugin.mjs"), "build", ...inputs, "-o", dir], { stdio: ["ignore", "ignore", "inherit"] });
		// Record each start of the plugin's process.
		fs.renameSync(join(dir, "pi-plugin"), join(dir, "real"));
		fs.writeFileSync(join(dir, "pi-plugin"), `#!/bin/sh\necho ${name} >> "$STARTS"\nexec "\${0%/*}/real" "$@"\n`, { mode: 0o755 });
	}
});
after(() => {
	if (work) fs.rmSync(work, { recursive: true, force: true });
});

const call = (name, args) => ({ toolCalls: [{ id: `call-${name}`, name, arguments: args }] });
const count = call("word_count", { text: "one two" });
const greet = call("hello", { name: "you" });

for (const [runtime, command] of workers) {
	const nodeHosts = runtime === "node" || variants[nativeVariant()].nodeHosts;

	/** Runs the worker several times with the same settings. Each run has its own model answers. */
	async function session(t) {
		const home = fs.mkdtempSync(join(work, "home-"));
		const agent = join(home, "agent");
		fs.mkdirSync(agent);
		const starts = join(home, "starts");
		const node = join(home, "node");
		fs.writeFileSync(node, `#!/bin/sh\necho node >> "$STARTS"\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
		const env = {
			HOME: home, TMPDIR: home, PATH: join(home, "empty"), LANG: "C.UTF-8", NO_COLOR: "1", STARTS: starts,
			PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_SCRIPTC_NODE: node, PI_SCRIPTC_EXT_HOST: binaries.extHost,
		};
		const pi = (...args) => spawnSync(command[0], [...command.slice(1), ...args], { cwd: home, env, encoding: "utf8", timeout: 60_000 });
		return {
			home, agent, pi,
			/** Prompts once. Returns the tools that the model saw, the last tool result, what started and stderr. */
			async ask(turns, ...args) {
				const server = await startServer([...turns, { text: ["done"] }], home);
				t.after(() => server.stop());
				fs.writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
					baseUrl: server.baseUrl, api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture-model" }],
				} } }));
				fs.rmSync(starts, { force: true });
				const { status, stdout, stderr } = pi("--model", "fixture/fixture-model", "--no-session", ...args, "-p", "go");
				assert.equal(status, 0, stderr);
				assert.equal(stdout.trim(), "done");
				const requests = await server.requests();
				server.stop();
				const last = requests.at(-1).body.messages.at(-1);
				return {
					tools: requests[0].body.tools.map((tool) => tool.function.name).filter((name) => ["word_count", "hello"].includes(name)).sort(),
					result: last.role === "tool" ? last.content : undefined,
					started: fs.existsSync(starts) ? fs.readFileSync(starts, "utf8").trim().split("\n").sort() : [],
					stderr,
				};
			},
		};
	}

	test(`${runtime}: -e runs plugins without Node, and starts only those that are needed`, { skip }, async (t) => {
		const { ask } = await session(t);
		const [counter, greeter] = ["counter", "greeter"].map((name) => join(work, name));
		assert.deepEqual(await ask([count], "-e", counter, "-e", greeter), {
			tools: ["hello", "word_count"], result: "2 words, 1 lines, 7 characters", started: ["counter"], stderr: "",
		});
		assert.deepEqual(await ask([], "-e", greeter), { tools: ["hello"], result: undefined, started: [], stderr: "" });
		assert.deepEqual(await ask([greet], "-e", greeter), { tools: ["hello"], result: "Hello, you!", started: ["greeter"], stderr: "" });
	});

	test(`${runtime}: plugins are installed and removed one by one`, { skip }, async (t) => {
		const { home, agent, pi, ask } = await session(t);
		assert.deepEqual((await ask([])), { tools: [], result: undefined, started: [], stderr: "" });
		for (const name of ["counter", "greeter"]) {
			const { status, stderr } = pi("install", join(work, name));
			assert.equal(status, 0, stderr);
		}
		assert.match(pi("list").stdout, /counter[\s\S]*greeter/);
		assert.deepEqual((await ask([count])).tools, ["hello", "word_count"]);
		assert.equal(pi("remove", join(work, "counter")).status, 0);
		assert.deepEqual(await ask([greet]), { tools: ["hello"], result: "Hello, you!", started: ["greeter"], stderr: "" });
		assert.equal(pi("remove", join(work, "greeter")).status, 0);
		assert.deepEqual((await ask([])).tools, []);

		// The same directory, dropped into the user's extensions.
		fs.cpSync(join(work, "counter"), join(agent, "extensions/counter"), { recursive: true });
		assert.deepEqual(await ask([count]), {
			tools: ["word_count"], result: "2 words, 1 lines, 7 characters", started: ["counter"], stderr: "",
		});
		fs.rmSync(join(agent, "extensions/counter"), { recursive: true });
		assert.deepEqual(await ask([]), { tools: [], result: undefined, started: [], stderr: "" });
		assert.ok(fs.existsSync(home));
	});

	test(`${runtime}: a TypeScript extension beside a plugin ${nodeHosts ? "runs in the Node host" : "is refused with the way out"}`, { skip }, async (t) => {
		const { home, ask, pi } = await session(t);
		const source = join(home, "hello.ts");
		fs.copyFileSync(join(examples, "hello.ts"), source);
		const args = ["-e", join(work, "counter"), "-e", source];
		if (nodeHosts) {
			const { tools, result, started } = await ask([count, greet], ...args);
			assert.deepEqual({ tools, result, started }, { tools: ["hello", "word_count"], result: "Hello, you!", started: ["counter", "node"] });
		} else {
			const { stderr } = pi("--model", "fixture/fixture-model", "--no-session", ...args, "-p", "go");
			assert.match(stderr, /only as native plugins.*plugin -- build/);
		}
	});
}
