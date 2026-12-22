#!/usr/bin/env node
// A bundle has its own entry and output, independent of extensions/registry.ts and out/native.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { resolveExtensions } from "./bundle-inputs.mjs";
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
	const result = spawnSync(process.execPath, [join(root, "scripts", script), ...args], { cwd: root, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(script + " failed, see diagnostics above");
}

function within(dir, path) {
	const rel = relative(dir, path);
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

// Use the checkout's tsconfig and installed Pi modules even for a loose external .ts file.
// Preserve the enclosing package so relative imports between its subdirectories keep working.
function importPath(work, file, links) {
	let target = file;
	if (!within(root, file)) {
		let base = dirname(file);
		for (let dir = base; dir !== dirname(dir); dir = dirname(dir)) {
			if (fs.existsSync(join(dir, "package.json"))) {
				base = dir;
				break;
			}
		}
		// Entries from one package must import shared modules through the same path.
		if (!links.has(base)) {
			const link = join(work, "plugin-" + links.size);
			fs.symlinkSync(base, link, process.platform === "win32" ? "junction" : "dir");
			links.set(base, link);
		}
		target = join(links.get(base), relative(base, file));
	}
	const specifier = relative(work, target).split(sep).join("/");
	return specifier.startsWith("../") ? specifier : "./" + specifier;
}

function writeEntry(work, extensions) {
	const links = new Map();
	const imports = extensions.map(({ name, path }) => ({ name, path: importPath(work, path, links) }));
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

// Only replace a previous distribution if it still contains exactly the files we wrote.
function manifestText(dir, runtime, extensions) {
	const info = { schema, runtime, extensions };
	const hash = createHash("sha256").update(JSON.stringify(info));
	function visit(path) {
		const stat = fs.lstatSync(join(dir, path));
		if (stat.isDirectory()) {
			hash.update("dir\0" + path + "\0");
			for (const item of fs.readdirSync(join(dir, path)).sort()) visit(join(path, item));
		} else if (stat.isFile()) {
			hash.update("file\0" + path + "\0" + stat.size + "\0").update(fs.readFileSync(join(dir, path)));
		} else {
			throw new Error("Unexpected file in bundle: " + path);
		}
	}
	for (const path of fs.readdirSync(dir).sort()) if (path !== "bundle.json") visit(path);
	return JSON.stringify({ ...info, sha256: hash.digest("hex") }, null, 2) + "\n";
}

function outputState(dir, cwd) {
	if (dir === join(root, "out")) throw new Error("Use a subdirectory of out such as --out out/team");
	const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (!stat) return null;
	if (stat.isDirectory() && ![cwd, process.cwd()].some((p) => within(fs.realpathSync(dir), fs.realpathSync(p)))) {
		if (!fs.readdirSync(dir).length) return "";
		const marker = join(dir, "bundle.json");
		if (fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile()) {
			const text = fs.readFileSync(marker, "utf8");
			try {
				const previous = JSON.parse(text);
				if (previous?.schema === schema && text === manifestText(dir, previous.runtime, previous.extensions)) return text;
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error;
			}
		}
	}
	throw new Error("Refusing to overwrite " + dir + ". Use --out with an empty directory or an unchanged pi-scriptc bundle.");
}

function publish(build, dist, out, cwd, initial) {
	const old = join(build, "previous");
	if (outputState(out, cwd) !== initial) throw new Error("Bundle output changed during the build: " + out);
	const replace = initial !== null;
	if (replace) fs.renameSync(out, old);
	try {
		fs.renameSync(dist, out);
	} catch (error) {
		if (replace) fs.renameSync(old, out);
		throw error;
	}
	if (replace) fs.rmSync(old, { recursive: true });
}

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
	const initial = outputState(out, cwd);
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
		fs.writeFileSync(join(dist, "bundle.json"), manifestText(dist, runtime, names));
		publish(build, dist, out, cwd, initial);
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
