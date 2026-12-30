#!/usr/bin/env node
// A bundle has its own entry and output, independent of extensions/registry.ts and out/native.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { importPath, resolveExtensions } from "./bundle-inputs.mjs";
import { manifestText, outputState, publish } from "./owned-dir.mjs";
import { renderRegistry } from "./gen-static-registry.mjs";

const root = resolve(import.meta.dirname, "..");
const schema = "pi-scriptc/bundle@1";
const help = [
	"Usage: pi-native bundle [options] <name|path|name=path>...",
	"       npm run bundle -- [options] <name|path|name=path>...",
	"",
	"Build a native worker with just the selected extensions, enabled by default.",
	"  -e, --extension SPEC  Add a file, Pi extension directory or stock name (repeatable)",
	"  -o, --out DIR         Distribution directory (default: out/bundle in the checkout)",
	"      --list            Show stock extensions available by name",
	"      --dry-run         Resolve and print the selection without building",
	"      --node-only       Build a Node preview instead of a native executable",
	"  -h, --help            Show this help",
	"",
	"Examples",
	"  pi-native bundle word-count -e team=./tools/index.ts -o ./dist/team",
	"  pi-native bundle ~/.pi/agent/extensions --dry-run",
	"Run the result with --static-extensions none to disable all bundled extensions.",
].join("\n");

function run(script, args = []) {
	const result = spawnSync(process.execPath, [join(root, "scripts", script), ...args], {
		// As in plugin.mjs: this build's directory is gone afterwards, so no other build can use its type checker.
		cwd: root, stdio: "inherit", env: { SCRIPTC_CHECKER_SERVER: "0", ...process.env },
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(script + " failed, see diagnostics above");
}

function writeEntry(work, extensions) {
	const links = new Map();
	const imports = extensions.map(({ name, path }) => ({ name, path: importPath(root, work, path, links) }));
	const entry = join(work, "entry.ts");
	fs.writeFileSync(entry, [
		'import "../../src/worker/package-dir.ts";',
		'import { main } from "../../src/worker/main.ts";',
		'import { terminalUI } from "../../src/worker/terminal.ts";',
		renderRegistry(imports, "../../src/worker/main.ts"),
		"void main(process.argv.slice(2), STATIC_EXTENSIONS, true, terminalUI);",
		"",
	].join("\n"));
	return entry;
}

const owned = { root, schema, marker: "bundle.json", what: "bundle" };

function main() {
	const { values, tokens } = parseArgs({
		allowPositionals: true, tokens: true,
		options: {
			extension: { type: "string", short: "e", multiple: true },
			out: { type: "string", short: "o" },
			"dry-run": { type: "boolean" },
			"node-only": { type: "boolean" },
			list: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) return console.log(help);
	if (values.list) {
		const config = JSON.parse(fs.readFileSync(join(root, "extensions/static.json"), "utf8"));
		for (const entry of config.extensions) console.log(entry.name + "\t" + entry.path);
		return;
	}
	const specs = tokens.filter((t) => t.kind === "positional" || t.name === "extension").map((t) => t.value);
	const cwd = (process.env.npm_lifecycle_event === "bundle" && process.env.INIT_CWD) || process.cwd();
	const out = values.out === undefined ? join(root, "out/bundle") : resolve(cwd, values.out);
	const runtime = values["node-only"] ? "node" : "native";
	let extensions = resolveExtensions(specs, { cwd, root });
	const showPlan = (verb) => {
		console.log(verb + " " + runtime + " bundle in " + out);
		for (const entry of extensions) console.log("  " + entry.name + " <- " + entry.path);
	};
	if (values["dry-run"]) return showPlan("Would build");
	const initial = outputState(owned, out, cwd);
	if (!fs.existsSync(join(root, "upstream/pi/node_modules/esbuild"))) {
		throw new Error("Install Pi dependencies with npm ci --prefix upstream/pi");
	}
	if (runtime === "native" && !fs.existsSync(join(root, "toolchain/node_modules/scriptc/bin/scriptc.exe"))) {
		throw new Error("Install the native toolchain with npm ci --prefix toolchain");
	}
	if (!fs.existsSync(join(root, ".stage/pi")) || !fs.existsSync(join(root, "src/generated/build-info.ts"))) {
		run("stage.mjs");
		extensions = resolveExtensions(specs, { cwd, root });
	}
	showPlan("Building");
	fs.mkdirSync(dirname(out), { recursive: true });
	fs.mkdirSync(join(root, "out"), { recursive: true });
	const build = fs.mkdtempSync(join(dirname(out), ".pi-bundle-"));
	let work;
	try {
		work = fs.mkdtempSync(join(root, "out/.bundle-entry-"));
		const entry = writeEntry(work, extensions);
		try {
			run("build-worker.mjs", ["--bundle-entry", entry, "--out", build, "--" + runtime + "-only"]);
		} catch (error) {
			const log = join(build, "native", "pi-native.build.txt");
			if (fs.existsSync(log)) {
				const saved = join(root, "out", basename(build) + ".build.txt");
				fs.copyFileSync(log, saved);
				console.error("Compiler log saved to " + saved);
			}
			throw error;
		}
		const dist = join(build, runtime);
		const executable = runtime === "node" ? "pi-worker.mjs" : fs.existsSync(join(dist, "pi-native.exe")) ? "pi-native.exe" : "pi-native";
		fs.accessSync(join(dist, executable));
		for (const name of ["pi-native.build.txt", "pi-native.ll", "pi-native.exe.ll"]) {
			fs.rmSync(join(dist, name), { force: true });
		}
		const names = extensions.map((e) => e.name);
		fs.writeFileSync(join(dist, "bundle.json"), manifestText(owned, dist, { runtime, extensions: names }));
		publish(owned, build, dist, out, cwd, initial);
		console.log("Built " + join(out, executable) + " with " + names.join(", ") + " enabled");
	} finally {
		if (work) fs.rmSync(work, { recursive: true, force: true });
		// A failed rollback must leave the old bundle recoverable.
		if (!fs.existsSync(join(build, "previous"))) fs.rmSync(build, { recursive: true, force: true });
	}
}

try {
	main();
} catch (error) {
	console.error("bundle: " + error.message);
	process.exitCode = 1;
}
