#!/usr/bin/env node
// Builds extensions into a directory that an installed pi-native loads without being rebuilt (docs/native-plugins.md):
// a Pi package with one JavaScript file per extension, one native executable that serves them, and pi-plugin.json,
// which src/pi-scriptc/native-plugin.ts reads.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { basename, delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { piModulePaths, resolveExtensions, within } from "./bundle-inputs.mjs";
import { manifestText, outputState, publish } from "./owned-dir.mjs";

const root = resolve(import.meta.dirname, "..");
const PROTOCOL = "pi-ext-host/1";
const owned = { root, schema: "pi-scriptc/plugin@1", marker: "pi-plugin.json", what: "plugin" };
const help = [
	"Usage: pi-native plugin build [options] <name|path|name=path>...",
	"       pi-native plugin check <name|path|name=path>...",
	"       npm run plugin -- build [options] <name|path|name=path>...",
	"",
	"Compile extensions into a directory that pi-native loads with -e, from settings or from an extensions directory.",
	"pi-native itself is not rebuilt, and running the plugin needs no Node. check only reports what would be built and",
	"what the compiler refuses.",
	"  -e, --extension SPEC  Add a file, Pi extension directory or stock name (repeatable)",
	"  -o, --out DIR         Plugin directory (default: out/plugins/<first name> in the checkout)",
	"      --asset PATH      Copy a file or directory that an extension reads from its own directory (repeatable)",
	"      --eager           Start the plugin's process when pi-native starts, not with the first call",
	"      --lazy            Start it with the first call even if the source does not show that this is safe",
	"      --full-context    Send the whole extension context, not just the fields the source reads",
	"      --node            Write no executable: the plugin runs in the Node host, but starts lazily where it can",
	"  -h, --help            Show this help",
	"",
	"For a Linux to Windows cross-build use the worker's SCRIPTC_TARGET=x86_64-windows-gnu toolchain and",
	"set PI_SCRIPTC_WINE to Wine's executable to run the plugin during registration.",
	"",
	"Examples",
	"  pi-native plugin build ./tools/index.ts -o ./dist/tools && pi-native -e ./dist/tools",
	"  pi-native plugin build word-count protected-paths -o ~/.pi/agent/extensions/basics",
].join("\n");

const quoted = (value) => JSON.stringify(value);

/** The compiler options of tsconfig.plugins.json for a project in `work`, where Pi's package means the plugin SDK. */
function writeTsconfig(file, files) {
	const base = JSON.parse(fs.readFileSync(join(root, "tsconfig.plugins.json"), "utf8"));
	const paths = { ...base.compilerOptions.paths };
	// A plugin outside the checkout may not have the packages that Pi provides.
	for (const [name, path] of piModulePaths(root)) if (name.includes("typebox")) paths[name] ??= [path];
	fs.writeFileSync(file, `${JSON.stringify({
		extends: "../../tsconfig.plugins.json",
		compilerOptions: {
			paths: Object.fromEntries(Object.entries(paths).map(([name, targets]) => [name, targets.map((target) => resolve(root, target))])),
		},
		files,
		include: base.include.filter((path) => path.endsWith(".d.ts")).map((path) => join(root, path)),
	}, null, "\t")}\n`);
}

function nearest(dir, name) {
	for (let at = dir; ; at = dirname(at)) {
		if (fs.existsSync(join(at, name))) return join(at, name);
		if (at === dirname(at)) return undefined;
	}
}

/** Copy one plugin's modules to `dir`, in the same relative places. Returns the directory they came from. */
function writeSources(dir, extension, sources) {
	let base = dirname(extension.path);
	while (![...sources.keys()].every((file) => within(base, file))) base = dirname(base);
	const runtime = join(root, "src/plugin-host/source.ts");
	for (const [file, { text, edited }] of sources) {
		const copy = join(dir, relative(base, file));
		fs.mkdirSync(dirname(copy), { recursive: true });
		const specifier = relative(dirname(copy), runtime).split(sep).join("/");
		const names = `import { pluginModule as __piPluginModule, untyped as __piUntyped } from ${quoted(specifier)}; const __piModule = __piPluginModule(${quoted(extension.file)}); `;
		fs.writeFileSync(copy, edited ? names + text : text);
	}
	const manifest = nearest(base, "package.json");
	if (manifest) fs.copyFileSync(manifest, join(dir, "package.json"));
	const modules = nearest(base, "node_modules");
	if (modules && dirname(modules) !== root) fs.symlinkSync(modules, join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
	return base;
}

function writeEntry(entry, extensions) {
	const plugins = extensions.map(({ file }, i) => `\t{ entry: ${quoted(file)}, factory: plugin${i} },`);
	fs.writeFileSync(entry, [
		'import { runPlugins } from "../../src/plugin-host/runtime.ts";',
		...extensions.map(({ copy }, i) => `import plugin${i} from ${quoted(`./${copy}`)};`),
		"",
		"runPlugins([",
		...plugins,
		"]);",
		"",
	].join("\n"));
}

/** Where each asset goes: the place it has relative to its extension, beside that extension's JavaScript. */
function placeAssets(paths, extensions, cwd) {
	return paths.map((given) => {
		const path = resolve(cwd, given);
		if (!fs.existsSync(path)) throw new Error(`Asset does not exist: ${given}`);
		const homes = extensions.map((extension) => dirname(extension.path)).filter((dir) => dir !== path && within(dir, path));
		if (homes.length === 0) throw new Error(`Asset is not in the directory of an extension: ${given}`);
		return { path, to: relative(homes.sort((a, b) => b.length - a.length)[0], path) };
	});
}

/** Compile to `output`. With `checkOnly`, stop before machine code, which cannot fail for the plugin's sake. */
function compile(entry, output, log, checkOnly, places) {
	const bin = join(root, "toolchain/node_modules/scriptc/bin/scriptc.exe");
	const { stdout, stderr, error, status, signal } = spawnSync(bin, [
		"build", entry, '--define=process.env.PI_SCRIPTC_NATIVE="1"', "--npm-static", "semver", "-o", output,
		...(checkOnly ? ["--emit=ir"] : ["--strip", "--no-keep-llvm"]),
	], {
		cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
		env: {
			// The type checker stays behind for ten minutes with up to 1.6 GiB, for the next build in the same directory.
			// Every plugin build has a directory of its own.
			SCRIPTC_CHECKER_SERVER: "0",
			...process.env,
			PATH: join(root, "toolchain/node_modules/.bin") + delimiter + (process.env.PATH ?? ""),
		},
	});
	let text = `${stdout ?? ""}${stderr ?? ""}`;
	for (const [copy, original] of places) text = text.replaceAll(copy, original);
	if (!error && status === 0) return;
	fs.writeFileSync(log, text + `\nstatus=${status ?? "none"} signal=${signal ?? "none"} ${error?.message ?? ""}\n`);
	const lines = text.split("\n").filter((line) => /error SC\d{4}/.test(line)).slice(0, 20);
	throw new Error(["the native compiler refused the plugin:", ...lines, `Full output: ${log}`].join("\n"));
}

/** The JavaScript of one extension. Pi's packages stay imports, which both Pi and the Node host resolve. */
async function writeJavaScript(extension, dist) {
	const { default: esbuild } = await import(new URL("../upstream/pi/node_modules/esbuild/lib/main.js", import.meta.url).href);
	await esbuild.build({
		absWorkingDir: root,
		entryPoints: [extension.path],
		outfile: join(dist, extension.file),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		external: [...new Set([...piModulePaths(root)].map(([name]) => name))],
		legalComments: "inline",
		logLevel: "error",
	});
}

/** Run each factory twice so a registration that varies between loads forces an eager start. */
async function record(command, args, dir, extensions, wine) {
	// The recorder counts stderr as a factory side effect. Keep Wine's startup diagnostics and any
	// handles inherited by its boot helpers out of the plugin's pipes, preserving plugin stderr.
	const env = wine ? { ...process.env, WINEDEBUG: "-all" } : process.env;
	if (wine) {
		const boot = spawnSync(wine, ["cmd", "/d", "/c", "ver"], { env, stdio: "ignore", timeout: 90_000 });
		if (boot.status !== 0) throw new Error(`Could not initialize Wine for plugin registration: ${boot.error?.message ?? boot.signal ?? boot.status}`);
	}
	// Not the caller's directory: a registration that depends on it must not be recorded unnoticed.
	const cwd = fs.mkdtempSync(join(dir, ".record-"));
	// With Wine's default Z: drive the two programs see the same files under different absolute paths.
	const hostPath = (file) => wine ? `Z:${file.replaceAll("/", "\\")}` : file;
	const child = spawn(wine ?? command, wine ? [command, ...args] : args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
	const waiting = new Map();
	const seen = new Map();
	const of = (ext) => {
		if (!seen.has(ext)) seen.set(ext, { channels: [], effects: [] });
		return seen.get(ext);
	};
	let stderr = "";
	let current;
	const exited = new Promise((settle) => {
		child.on("error", (error) => settle(error.message));
		child.on("exit", (code, signal) => settle(signal ?? `exit code ${code}`));
	});
	void exited.then((reason) => {
		for (const { reject } of waiting.values()) reject(new Error(`the plugin's process ended (${reason})\n${stderr}`));
	});
	child.stdin.on("error", () => {});
	child.stderr.setEncoding("utf8").on("data", (text) => {
		stderr += text;
		if (current) current.output += text;
	});
	createInterface({ input: child.stdout }).on("line", (line) => {
		const message = JSON.parse(line);
		if (message.notify === "bus_subscribe") of(message.ext).channels.push(message.channel);
		else if (message.notify === "bus_emit") of(message.ext).effects.push(`pi.events.emit(${message.channel})`);
		else if (message.method === "action") {
			of(message.params.ext).effects.push(message.params.name);
			child.stdin.write(`${JSON.stringify({ id: message.id, error: { message: "not available while the plugin is built" } })}\n`);
		} else if (waiting.has(message.id)) {
			const { settle, reject } = waiting.get(message.id);
			waiting.delete(message.id);
			if (message.error) reject(new Error(message.error.message));
			else settle(message.result);
		}
	});
	let id = 0;
	const request = (method, params) => new Promise((settle, reject) => {
		const name = `b${++id}`;
		waiting.set(name, { settle, reject });
		child.stdin.write(`${JSON.stringify({ id: name, method, params })}\n`);
	});
	const load = async (extension) => {
		current = { output: "" };
		const result = await request("import", { protocol: PROTOCOL, cwd: hostPath(cwd), path: hostPath(join(dir, extension.file)), flags: {} });
		if (result.kind !== "ok") throw new Error(`${extension.name}: ${result.message ?? "no default-exported factory function"}`);
		const { ext: index, path: _path, resolvedPath: _resolved, sourceInfo: _source, ...registered } = result.extension;
		const { channels, effects } = of(index);
		if (current.output) effects.push("console output");
		registered.handlers = registered.handlers.map(({ event, ids }) => ({ event, ids: ids.map((_id, i) => i + 1) }));
		return { registered, channels, effects };
	};
	const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
	try {
		const results = [];
		for (const extension of extensions) {
			const first = await load(extension);
			const second = await load(extension);
			if (JSON.stringify(first.registered) !== JSON.stringify(second.registered)) first.effects.push("registrations that differ between runs");
			results.push(first);
		}
		await Promise.race([request("shutdown"), exited]);
		child.stdin.end();
		await exited;
		return results;
	} finally {
		clearTimeout(timer);
		child.kill("SIGKILL");
		fs.rmSync(cwd, { recursive: true, force: true });
	}
}

function describeStart({ lazy, lazyReason, context, contextReason }) {
	return [
		`start: ${lazy ? "with the first call" : `with pi-native (${lazyReason})`}`,
		`context: ${context ? context.join(", ") || "none" : `all fields (${contextReason})`}`,
	];
}

async function build(argv, checkOnly) {
	const { values, tokens } = parseArgs({
		args: argv, allowPositionals: true, tokens: true,
		options: {
			extension: { type: "string", short: "e", multiple: true },
			out: { type: "string", short: "o" },
			asset: { type: "string", multiple: true },
			eager: { type: "boolean" },
			lazy: { type: "boolean" },
			"full-context": { type: "boolean" },
			node: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) return console.log(help);
	if (values.lazy && values.eager) throw new Error("Use --lazy or --eager, not both");
	const cwd = (process.env.npm_lifecycle_event === "plugin" && process.env.INIT_CWD) || process.cwd();
	let wine;
	if (!checkOnly && !values.node && process.platform !== "win32" && process.env.SCRIPTC_TARGET?.includes("windows")) {
		if (process.env.SCRIPTC_TARGET !== "x86_64-windows-gnu") throw new Error("Only x86_64-windows-gnu is supported for Windows cross-builds");
		wine = process.env.PI_SCRIPTC_WINE;
		if (!wine) throw new Error("Set PI_SCRIPTC_WINE to the Wine executable to record Windows plugin registrations");
		if (wine.includes("/")) wine = resolve(cwd, wine);
		if (spawnSync(wine, ["--version"], { stdio: "ignore" }).status !== 0) throw new Error(`Cannot run PI_SCRIPTC_WINE: ${wine}`);
	}
	const specs = tokens.filter((t) => t.kind === "positional" || t.name === "extension").map((t) => t.value);
	if (!fs.existsSync(join(root, "upstream/pi/node_modules/esbuild"))) throw new Error("Install Pi dependencies with npm ci --prefix upstream/pi");
	if (!values.node && !fs.existsSync(join(root, "toolchain/node_modules/scriptc/bin/scriptc.exe"))) {
		throw new Error("Install the native toolchain with npm ci --prefix toolchain");
	}
	// A checkout upgraded from a worker without plugins can have a staged Pi but no generated SDK types.
	const types = join(root, ".stage/pi/packages/coding-agent/src/core/extensions/plugin-types.ts");
	if (!fs.existsSync(join(root, "tsconfig.plugins.json")) || !fs.existsSync(types)) {
		const { status } = spawnSync(process.execPath, [join(root, "scripts/stage.mjs")], { cwd: root, stdio: "inherit" });
		if (status !== 0) throw new Error("stage.mjs failed, see diagnostics above");
	}
	const extensions = resolveExtensions(specs, { cwd, root }).map((extension) => ({ ...extension, file: `${extension.name}.js` }));
	if (wine || process.platform === "win32") {
		const device = extensions.find(({ name }) => /^(con|nul|prn|aux|com[1-9]|lpt[1-9])$/.test(name));
		if (device) throw new Error(`Windows reserves ${device.file}. Use name=path with a different extension name.`);
	}
	const out = values.out === undefined ? join(root, "out/plugins", extensions[0].name) : resolve(cwd, values.out);
	const initial = checkOnly ? null : outputState(owned, out, cwd);
	const assets = placeAssets(values.asset ?? [], extensions, cwd);
	const { analyzePlugins } = await import("./plugin-analysis.mjs");

	fs.mkdirSync(join(root, "out"), { recursive: true });
	const work = fs.mkdtempSync(join(root, "out/.plugin-entry-"));
	let stage;
	try {
		const analysis = join(work, "analysis.json");
		writeTsconfig(analysis, extensions.map((extension) => extension.path));
		const places = [];
		analyzePlugins(analysis, extensions.map((extension) => extension.path)).forEach((found, i) => {
			const extension = extensions[i];
			extension.lazy = !values.eager && (values.lazy || found.lazy);
			extension.lazyReason = values.eager ? "--eager" : found.lazyReason;
			extension.context = values["full-context"] ? undefined : found.context;
			extension.contextReason = values["full-context"] ? "--full-context" : found.contextReason;
			const dir = join(work, `p${i}`);
			const base = writeSources(dir, extension, found.sources);
			extension.copy = [`p${i}`, ...relative(base, extension.path).split(sep)].join("/");
			places.push([dir + sep, base + sep]);
			extension.readsFiles = [...found.sources.values()].some(({ text, edited }) => edited && text.includes("__piModule."));
		});
		const entry = join(work, "entry.ts");
		writeEntry(entry, extensions);
		writeTsconfig(join(work, "tsconfig.json"), ["entry.ts"]);
		console.log(`${checkOnly ? "Checking" : "Building"} ${values.node ? "Node" : "native"} plugin${checkOnly ? "" : ` in ${out}`}`);
		for (const extension of extensions) {
			console.log(`  ${extension.name} <- ${extension.path}`);
			for (const line of describeStart(extension)) console.log(`    ${line}`);
			if (extension.readsFiles && assets.length === 0) console.log("    uses import.meta: files that it reads from its own directory need --asset");
		}
		if (checkOnly) {
			if (!values.node) compile(entry, join(work, "plugin.ir"), join(root, "out", `${basename(work)}.check.txt`), true, places);
			return console.log("The native compiler accepts it");
		}

		fs.mkdirSync(dirname(out), { recursive: true });
		stage = fs.mkdtempSync(join(dirname(out), ".pi-plugin-"));
		const dist = join(stage, "plugin");
		fs.mkdirSync(dist);
		const info = { protocol: PROTOCOL, pi: JSON.parse(fs.readFileSync(join(root, "upstream/pi/packages/coding-agent/package.json"), "utf8")).version };
		await Promise.all(extensions.map((extension) => writeJavaScript(extension, dist)));
		fs.writeFileSync(join(dist, "package.json"), `${JSON.stringify({
			name: basename(out), private: true, type: "module", pi: { extensions: extensions.map(({ file }) => `./${file}`) },
		}, null, 2)}\n`);
		for (const { path, to } of assets) {
			const target = join(dist, to);
			if (fs.existsSync(target)) throw new Error(`Asset would replace ${to} of the plugin`);
			fs.cpSync(path, target, { recursive: true, dereference: true });
		}
		let host;
		if (values.node) {
			const script = process.env.PI_SCRIPTC_EXT_HOST || join(root, "out/native/pi-ext-host.mjs");
			if (!fs.existsSync(script)) throw new Error("--node needs the Node host. Build it with node scripts/build-worker.mjs --node-only, or set PI_SCRIPTC_EXT_HOST.");
			host = [process.execPath, [script]];
		} else {
			info.target = wine ? "win32-x64" : `${process.platform}-${process.arch}`;
			info.executable = wine || process.platform === "win32" ? "pi-plugin.exe" : "pi-plugin";
			const executable = join(dist, info.executable);
			compile(entry, executable, join(root, "out", `${basename(stage)}.build.txt`), false, places);
			host = [executable, []];
		}
		const recorded = await record(...host, dist, extensions, wine);
		info.plugins = extensions.map((extension, i) => {
			const { registered, channels, effects } = recorded[i];
			if (extension.lazy && effects.length > 0) {
				const found = [...new Set(effects)].join(", ");
				if (values.lazy) throw new Error(`${extension.name} cannot start lazily: it causes ${found} while it loads`);
				console.log(`  ${extension.name} starts with pi-native: it causes ${found} while it loads`);
				extension.lazy = false;
			}
			for (const item of registered.unsupported) console.log(`  ${extension.name}: ${item} is not supported outside pi-native's process`);
			return {
				entry: extension.file,
				start: extension.lazy ? "lazy" : "eager",
				descriptor: {
					ext: 0, path: extension.file, resolvedPath: extension.file,
					sourceInfo: { path: extension.file, source: "local", scope: "temporary", origin: "top-level" },
					...registered,
				},
				channels,
				...(extension.context ? { context: extension.context } : {}),
			};
		});
		fs.writeFileSync(join(dist, owned.marker), manifestText(owned, dist, info));
		publish(owned, stage, dist, out, cwd, initial);
		const size = info.executable ? ` (${(fs.statSync(join(out, info.executable)).size / 1024 / 1024).toFixed(1)} MiB executable)` : "";
		console.log(`Built ${out}${size}. Try it with: pi-native -e ${out}`);
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
		// A failed rollback must leave the old plugin recoverable.
		if (stage && !fs.existsSync(join(stage, "previous"))) fs.rmSync(stage, { recursive: true, force: true });
	}
}

try {
	const [command, ...rest] = process.argv.slice(2);
	if (command === "build" || command === "check") await build(rest, command === "check");
	else if (command === undefined || command === "-h" || command === "--help") console.log(help);
	else throw new Error(`Unknown command ${command}. See --help.`);
} catch (error) {
	console.error(`plugin: ${error.message}`);
	process.exitCode = 1;
}
