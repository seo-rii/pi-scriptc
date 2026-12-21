#!/usr/bin/env node
// Build the headless worker (src/worker/cli.ts) both ways from the same staged sources:
//   out/node/pi-worker.mjs   Node bundle (esbuild) - the reference the native binary is compared against
//   out/native/pi-native     native binary (scriptc)
//   out/*/pi-package/        Pi's package files (package.json, docs, themes) that each artifact reads
// and the dynamic extension host both runs share, next to the native binary: out/native/pi-ext-host.mjs.
//
// Usage: node scripts/build-worker.mjs [--node-only] [--native-only] [--out <dir>]
// The native build needs toolchain/ (npm ci --prefix toolchain) and takes several minutes.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { esbuild, keepPiAiSideEffects } from "./build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const nodeOnly = args.includes("--node-only");
const nativeOnly = args.includes("--native-only");
const outIndex = args.indexOf("--out");
const out = outIndex >= 0 ? resolve(args[outIndex + 1]) : join(root, "out");
const isWindows = process.platform === "win32";
// SCRIPTC_TARGET (scriptc's cross-compilation target, e.g. x86_64-windows-gnu) decides the native binary's name: a
// Windows worker cross-built on Linux is pi-native.exe, as the conformance harness looks for it on Windows.
const targetsWindows = process.env.SCRIPTC_TARGET ? /windows/.test(process.env.SCRIPTC_TARGET) : isWindows;

// bundle.mjs passes an isolated entry with its own imports. Never replace the normal registry for this build.
const bundleIndex = args.indexOf("--bundle-entry");
const entry = bundleIndex < 0 ? join(root, "src", "worker", "cli.ts") : resolve(args[bundleIndex + 1]);
if (bundleIndex < 0) {
	execFileSync(process.execPath, [join(root, "scripts", "gen-static-registry.mjs")], { stdio: "inherit" });
}
fs.mkdirSync(join(out, "node"), { recursive: true });
fs.mkdirSync(join(out, "native"), { recursive: true });

// pi-package/ beside each artifact: Pi's package files in the layout of its npm package, without the JavaScript.
// src/worker/package-dir.ts points PI_PACKAGE_DIR here, so both runtimes report the same name and version and name
// the same docs in the system prompt, wherever the artifact is copied.
function writePiPackage(dir) {
	const target = join(dir, "pi-package");
	const upstreamPackage = join(root, "upstream", "pi", "packages", "coding-agent");
	const stagedSrc = join(root, ".stage", "pi", "packages", "coding-agent", "src");
	fs.rmSync(target, { recursive: true, force: true });
	fs.mkdirSync(target, { recursive: true });
	for (const name of ["package.json", "README.md", "CHANGELOG.md"]) fs.copyFileSync(join(upstreamPackage, name), join(target, name));
	for (const name of ["docs", "examples"]) fs.cpSync(join(upstreamPackage, name), join(target, name), { recursive: true });
	const themeDir = join(target, "dist", "modes", "interactive", "theme");
	fs.mkdirSync(themeDir, { recursive: true });
	for (const name of fs.readdirSync(join(stagedSrc, "modes", "interactive", "theme"))) {
		if (name.endsWith(".json")) fs.copyFileSync(join(stagedSrc, "modes", "interactive", "theme", name), join(themeDir, name));
	}
	fs.cpSync(join(stagedSrc, "modes", "interactive", "assets"), join(target, "dist", "modes", "interactive", "assets"), { recursive: true });
	fs.cpSync(join(stagedSrc, "core", "export-html"), join(target, "dist", "core", "export-html"), {
		recursive: true,
		filter: (p) => !p.endsWith(".ts"),
	});
}
if (bundleIndex < 0 || !nativeOnly) writePiPackage(join(out, "node"));
if (bundleIndex < 0 || !nodeOnly) writePiPackage(join(out, "native"));

if (!nativeOnly) {
	await esbuild.build({
		absWorkingDir: root,
		entryPoints: [entry],
		nodePaths: bundleIndex < 0 ? [] : [join(root, "node_modules")],
		outfile: join(out, "node", "pi-worker.mjs"),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		banner: {
			js: 'import { createRequire as __piWorkerCreateRequire } from "node:module"; const require = __piWorkerCreateRequire(import.meta.url);',
		},
		external: ["@silvia-odwyer/photon-node", "bufferutil", "utf-8-validate", "kerberos", "supports-color"],
		legalComments: "none",
		logLevel: "warning",
		plugins: [keepPiAiSideEffects],
	});
	if (bundleIndex < 0) console.log(join(out, "node", "pi-worker.mjs"));
}
if (!nativeOnly && bundleIndex < 0) {
	execFileSync(
		process.execPath,
		[join(root, "scripts", "build-ext-host.mjs"), "--outfile", join(out, "native", "pi-ext-host.mjs")],
		{ stdio: "inherit" },
	);
}

if (!nodeOnly) {
	// The compiler executable itself (the package's bin is bin/scriptc.exe on every platform), run without a shell:
	// through cmd.exe (.bin/scriptc.cmd) the quotes of --define=...="1" are stripped and scriptc refuses the value.
	const bin = join(root, "toolchain", "node_modules", "scriptc", "bin", "scriptc.exe");
	const output = join(out, "native", targetsWindows ? "pi-native.exe" : "pi-native");
	const started = Date.now();
	const log = join(out, "native", "pi-native.build.txt");
	try {
		const text = execFileSync(
			bin,
			[
				"build", entry, '--define=process.env.PI_SCRIPTC_NATIVE="1"',
				"--npm-static", "semver",
				...(bundleIndex < 0 ? [] : ["--strip", "--no-keep-llvm"]), "-o", output,
			],
			{
				cwd: root,
				encoding: "utf8",
				maxBuffer: 256 * 1024 * 1024,
				stdio: ["ignore", "pipe", "pipe"],
				// The toolchain's bin dir (the Node 24 scriptc was installed with) on PATH, as the adapter tests run it.
				env: { ...process.env, PATH: `${join(root, "toolchain", "node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}` },
			},
		);
		fs.writeFileSync(log, text);
	} catch (error) {
		// How scriptc ended, too: a crash or an out-of-memory kill leaves no output of its own.
		const ended = `scriptc ended: status=${error.status ?? "none"} signal=${error.signal ?? "none"} code=${error.code ?? "none"}`;
		fs.writeFileSync(log, `${error.stdout ?? ""}${error.stderr ?? ""}\n${ended}\n${error.message ?? ""}\n`);
		console.error(`native build failed (${ended})` + (bundleIndex < 0 ? ", see " + log : ""));
		console.error(`${error.stdout ?? ""}${error.stderr ?? ""}`.split("\n").filter((l) => /error|SC\d{4}/.test(l)).slice(0, 40).join("\n"));
		process.exit(1);
	}
	const label = bundleIndex < 0 ? output : "Compiled native worker";
	console.log(`${label} (${(fs.statSync(output).size / 1024 / 1024).toFixed(1)} MiB, ${((Date.now() - started) / 1000).toFixed(0)} s)`);
}
