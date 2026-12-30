// `pi-native plugin build` without a native compilation, except for the last test: what the builder derives from an
// extension's source, what it refuses, and how it treats an existing directory. test/native-plugin.test.mjs runs the
// native result. Run after staging Pi.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const cli = join(root, "scripts", "plugin.mjs");
let work;
let env;

before(() => {
	// The space is on purpose.
	work = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pi plugin-")));
	const host = join(work, "pi-ext-host.mjs");
	const built = spawnSync(process.execPath, [join(root, "scripts/build-ext-host.mjs"), "--outfile", host], { encoding: "utf8" });
	assert.equal(built.status, 0, built.stderr);
	env = { ...process.env, PI_SCRIPTC_EXT_HOST: host };
	for (const key of ["INIT_CWD", "npm_lifecycle_event"]) delete env[key];
});

after(() => fs.rmSync(work, { recursive: true, force: true }));

function run(args, { error, extraEnv, cwd = work } = {}) {
	return new Promise((settle, reject) => {
		const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...env, ...extraEnv } });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", reject);
		child.on("exit", (code) => {
			try {
				if (error) {
					assert.notEqual(code, 0, stdout);
					assert.match(stderr, error);
				} else assert.equal(code, 0, stderr);
				settle(stdout);
			} catch (failure) {
				reject(failure);
			}
		});
	});
}

const imports = 'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\n';
const extension = (body, head = "") => `${imports}${head}export default function (pi: ExtensionAPI) {\n${body}\n}\n`;
const tool = (name, execute, context = "ctx") => `	pi.registerTool({
		name: "${name}", label: "T", description: "T", parameters: Type.Object({ value: Type.String() }),
		async execute(_id, params, _signal, _onUpdate, ${context}) { ${execute} },
	});`;
const typebox = 'import { Type } from "typebox";\n';
const answer = 'return { content: [{ type: "text", text: params.value }], details: {} };';

function write(dir, files) {
	fs.mkdirSync(join(work, dir), { recursive: true });
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(join(work, dir, name), text);
	return Object.keys(files).map((name) => join(work, dir, name));
}

const manifest = (dir) => JSON.parse(fs.readFileSync(join(work, dir, "pi-plugin.json"), "utf8"));

test("the source decides when a plugin starts and which context fields its calls carry", async () => {
	const cases = {
		// name: [source, lazy, context fields or undefined for all]
		plain: [extension(tool("plain", answer), typebox), true, []],
		reads: [extension(tool("reads", `ctx.ui.notify(ctx.cwd); if (ctx.hasUI && ctx.model) ctx.abort(); ${answer}`), typebox), true, ["cwd", "hasUI", "model"]],
		history: [extension(tool("history", `const { sessionManager } = ctx; void sessionManager.getBranch().length; ${answer}`), typebox), true, ["session"]],
		catalog: [extension(tool("catalog", `void ctx.modelRegistry.getAll().length; ${answer}`), typebox), true, ["models"]],
		lookup: [extension(tool("lookup", `void ctx.modelRegistry.find("openai", params.value); ${answer}`), typebox), true, ["model", "models", "scopedModels"]],
		colors: [extension('	pi.on("agent_end", (_event, { ui }) => { ui.setStatus("x", ui.theme.fg("accent", "done")); });'), true, ["theme"]],
		callback: [extension('	pi.on("agent_end", (_event, { cwd: dir, isIdle }) => { if (isIdle()) void dir; });'), true, ["cwd", "isIdle"]],
		nested: [extension('	pi.on("agent_end", (_event, ctx) => { const { ui: { theme }, modelRegistry: { getAll } } = ctx; void theme; void getAll; });'), true, ["models", "theme"]],
		method: [extension(tool("method", `void hasUI; ${answer}`, "{ hasUI }"), typebox), true, ["hasUI"]],
		rest: [extension('	pi.on("agent_end", (_event, { cwd, ...other }) => { if (other.hasUI) void cwd; });'), true, undefined],
		trust: [extension('	pi.on("project_trust", (_event, ctx) => { if (ctx.hasUI) ctx.ui.notify(ctx.cwd); return { trusted: "undecided" }; });'), true, ["cwd", "hasUI"]],
		methods: [extension('	pi.on("agent_end", () => { if (pi.getActiveTools().length > 0) pi.setSessionName(String(pi.getThinkingLevel())); });'), true, ["activeTools", "thinkingLevel"]],
		helper: [extension('	pi.on("agent_end", (_event, ctx) => show(ctx));', 'import type { ExtensionContext } from "@earendil-works/pi-coding-agent";\nfunction show(ctx: ExtensionContext) { if (ctx.isIdle()) ctx.ui.notify("idle"); }\n'), true, ["isIdle"]],
		escapes: [extension('	pi.on("agent_end", (_event, ctx) => { kept.push(ctx); });', "const kept: unknown[] = [];\n"), true, undefined],
		computed: [extension('	pi.on("agent_end", (_event, ctx) => { const key = process.argv[2] as "cwd"; void ctx[key]; });'), true, undefined],
		reading: [extension('	pi.on("agent_end", () => { void text; });', 'import { readFileSync } from "node:fs";\nconst text = readFileSync("/etc/hostname", "utf8");\n'), false, []],
		environment: [extension('	if (process.env.HOME) pi.on("agent_end", () => {});'), false, []],
		timer: [extension("	setInterval(() => {}, 1000).unref();"), false, []],
		"no-api": ["export default function () { setInterval(() => {}, 1000).unref(); }", false, []],
		"default-arg": [`${imports}export default function (pi: ExtensionAPI, value = Date.now()) { pi.on("agent_end", () => { void value; }); }`, false, []],
		"computed-key": [extension('	const values = { [Date.now()]: 1 }; pi.on("agent_end", () => { void values; });'), false, []],
		"class-key": [extension('	class Example { [Date.now()]() {} } pi.on("agent_end", () => { void Example; });'), false, []],
		waits: [`${imports}export default async function (pi: ExtensionAPI) {\n	await Promise.resolve();\n	pi.on("agent_end", () => {});\n}\n`, false, []],
		emits: [extension('	pi.events.emit("hello", {});'), false, []],
	};
	const files = write("cases", Object.fromEntries(Object.entries(cases).map(([name, [source]]) => [`${name}.ts`, source])));
	const output = await run(["build", "--node", "-o", "cases-out", ...files]);
	const { plugins, target, executable } = manifest("cases-out");
	assert.equal(target, undefined);
	assert.equal(executable, undefined);
	const found = Object.fromEntries(plugins.map(({ entry, start, context }) => [entry.replace(".js", ""), [start === "lazy", context && [...context].sort()]]));
	assert.deepEqual(found, Object.fromEntries(Object.entries(cases).map(([name, [, lazy, context]]) => [name, [lazy, context]])), output);
	for (const [name, reason] of [["reading", /reading\.ts:3: .*readFileSync/], ["timer", /timer\.ts:3: .*setInterval/]]) {
		assert.match(output.slice(output.indexOf(`  ${name} <-`)), reason);
	}

	// What the plugin directory says must not depend on the machine it was built on.
	const text = fs.readFileSync(join(work, "cases-out", "pi-plugin.json"), "utf8");
	for (const path of [work, root, process.env.HOME]) assert.ok(!text.includes(path), path);
	const packageJson = JSON.parse(fs.readFileSync(join(work, "cases-out", "package.json"), "utf8"));
	assert.deepEqual(packageJson.pi.extensions, Object.keys(cases).map((name) => `./${name}.js`));
});

test("the options override the source, but not what the plugin does when the builder runs it", async () => {
	const [hidden] = write("hidden", {
		"hidden.ts": extension(`${tool("hidden", answer)}\n	console.log("loading");\n	pi.events.emit("loaded", {});`, typebox),
	});
	await run(["build", "--node", "--lazy", "-o", "hidden-out", hidden], {
		error: /hidden cannot start lazily: it causes pi\.events\.emit\(loaded\), console output while it loads/,
	});
	assert.equal(fs.existsSync(join(work, "hidden-out")), false);
	await run(["build", "--node", "-o", "hidden-out", hidden]);
	assert.equal(manifest("hidden-out").plugins[0].start, "eager");

	const [plain] = write("flags", { "plain.ts": extension(tool("plain", `void ctx.cwd; ${answer}`), typebox) });
	await run(["build", "--node", "--eager", "--full-context", "-o", "flags-out", plain]);
	assert.equal(manifest("flags-out").plugins[0].start, "eager");
	assert.equal(manifest("flags-out").plugins[0].context, undefined);
});

test("an existing directory is replaced only when it holds an unchanged plugin, and a failed build leaves it alone", async () => {
	const [good, broken] = write("own", {
		"good.ts": extension(tool("good", answer), typebox),
		"broken.ts": extension('	throw new Error("broken on purpose");'),
	});
	const out = join(work, "own-out");
	await run(["build", "--node", "-o", "own-out", good]);
	const first = fs.readFileSync(join(out, "pi-plugin.json"), "utf8");
	await run(["build", "--node", "-o", "own-out", broken], { error: /broken: broken on purpose/ });
	assert.equal(fs.readFileSync(join(out, "pi-plugin.json"), "utf8"), first);
	await run(["build", "--node", "-o", "own-out", `renamed=${good}`]);
	assert.deepEqual(fs.readdirSync(out).sort(), ["package.json", "pi-plugin.json", "renamed.js"]);
	fs.writeFileSync(join(out, "notes.txt"), "mine");
	await run(["build", "--node", "-o", "own-out", good], { error: /own-out/ });
	assert.equal(fs.readFileSync(join(out, "notes.txt"), "utf8"), "mine");
	fs.mkdirSync(join(work, "foreign"));
	fs.writeFileSync(join(work, "foreign", "file"), "mine");
	await run(["build", "--node", "-o", "foreign", good], { error: /foreign/ });
	assert.deepEqual(fs.readdirSync(join(work, "foreign")), ["file"]);
	assert.deepEqual(fs.readdirSync(work).filter((name) => name.startsWith(".pi-plugin-")), []);
});

test("--asset copies what an extension reads from its own directory", async () => {
	fs.mkdirSync(join(work, "assets", "data"), { recursive: true });
	fs.writeFileSync(join(work, "assets", "data", "words.txt"), "words");
	const [reader] = write("assets", {
		"reader.ts": extension(tool("reader", 'void readFileSync(new URL("./data/words.txt", import.meta.url)); ' + answer), `import { readFileSync } from "node:fs";\n${typebox}`),
	});
	assert.match(await run(["build", "--node", "-o", "assets-out", reader]), /need --asset/);
	assert.doesNotMatch(await run(["build", "--node", "-o", "assets-out", reader, "--asset", "assets/data"]), /need --asset/);
	assert.equal(fs.readFileSync(join(work, "assets-out", "data", "words.txt"), "utf8"), "words");
	await run(["build", "--node", "-o", "assets-out", reader, "--asset", "own"], { error: /not in the directory of an extension: own/ });
	await run(["build", "--node", "-o", "assets-out", reader, "--asset", "none"], { error: /does not exist: none/ });
});

test("arguments are checked first, and npm run resolves paths from the caller's directory", async () => {
	assert.match(await run(["--help"]), /plugin build \[options\]/);
	await run(["build"], { error: /plugin: / });
	await run(["publish"], { error: /Unknown command publish/ });
	await run(["build", "--lazy", "--eager", "word-count"], { error: /not both/ });
	await run(["build", "--node", "missing.ts"], { error: /missing\.ts/ });
	write("npm", { "local.ts": extension(tool("local", answer), typebox) });
	await run(["build", "--node", "local.ts", "-o", "local-out"], {
		cwd: root, extraEnv: { npm_lifecycle_event: "plugin", INIT_CWD: join(work, "npm") },
	});
	assert.equal(manifest("npm/local-out").plugins[0].entry, "local.js");
});

test("recording Windows registrations requires Wine only for cross-compiled executables", { skip: process.platform === "win32" }, async () => {
	const extraEnv = { SCRIPTC_TARGET: "x86_64-windows-gnu", PI_SCRIPTC_WINE: "" };
	const build = ["build", "word-count", "-o", "cross"];
	await run(build, { extraEnv, error: /Set PI_SCRIPTC_WINE/ });
	await run(build, { extraEnv: { ...extraEnv, PI_SCRIPTC_WINE: join(work, "no-wine") }, error: /Cannot run PI_SCRIPTC_WINE/ });
	await run(["build", "con=word-count", "-o", "cross"], {
		extraEnv: { ...extraEnv, PI_SCRIPTC_WINE: process.execPath }, error: /Windows reserves con\.js/,
	});
	assert.ok(!fs.existsSync(join(work, "cross")));
	await run([...build, "--node"], { extraEnv });
	assert.equal(manifest("cross").target, undefined);
	assert.equal(manifest("cross").executable, undefined);
});

test("check reports what the compiler refuses at its place in the original file", async (t) => {
	if (!fs.existsSync(join(root, "toolchain/node_modules/scriptc/bin/scriptc.exe"))) return t.skip("no native toolchain");
	const [refused] = write("refused", {
		"refused.ts": extension('	pi.on("agent_end", () => {\n		execFile("true", [], (error, stdout) => { void error; void stdout; });\n		void createRequire(import.meta.url);\n	});',
			'import { execFile } from "node:child_process";\nimport { createRequire } from "node:module";\n'),
	});
	const before = fs.readdirSync(join(root, "out"));
	await run(["check", refused], { error: /refused[\\/]refused\.ts:7:\d+ - error SC\d+: .*createRequire/ });
	for (const name of fs.readdirSync(join(root, "out"))) {
		if (before.includes(name)) continue;
		assert.match(name, /^\.plugin-entry-\w+\.check\.txt$/);
		fs.rmSync(join(root, "out", name));
	}
});
