#!/usr/bin/env node
// Build the worker and its interactive terminal from the same staged sources:
//   out/node/pi-worker.mjs   Node bundle (esbuild) - the reference the native binary is compared against
//   out/native/pi-native     native binary (scriptc)
//   out/*/pi-package/        Pi's package files (package.json, docs, themes) that each artifact reads
// and the dynamic extension host both runs share, next to the native binary: out/native/pi-ext-host.mjs.
// out/native/build.json records the variant and the bundled npm packages for scripts/package-release.mjs.
//
// Usage: node scripts/build-worker.mjs [--node-only | --native-only] [--variant <name>] [--pgo [--pgo-native-plugin]] [--debug-artifacts] [--out <dir>]
// --variant leaves out the terminal, everything that uses Node, or both. See scripts/variants.mjs.
// --pgo-native-plugin adds a session with a separately compiled extension to Linux PGO training.
// The native build needs toolchain/ (npm ci --prefix toolchain) and takes several minutes.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCliHost } from "./build-cli-host.mjs";
import { buildExtHost, esbuild, keepPiAiSideEffects } from "./build-ext-host.mjs";
import { buildImageHost } from "./build-image-host.mjs";
import { bundledPackages } from "./licenses.mjs";
import { findVariant, variantDefines } from "./variants.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const nodeOnly = args.includes("--node-only");
const nativeOnly = args.includes("--native-only");
const debugArtifacts = args.includes("--debug-artifacts");
const pgo = args.includes("--pgo");
const pgoNativePlugin = args.includes("--pgo-native-plugin");
const variantIndex = args.indexOf("--variant");
const variantName = variantIndex < 0 ? "full" : args[variantIndex + 1];
const variant = findVariant(variantName);
const defines = variantDefines(variant);
const outIndex = args.indexOf("--out");
const out = outIndex >= 0 ? resolve(args[outIndex + 1]) : join(root, "out");
const isWindows = process.platform === "win32";
// SCRIPTC_TARGET (scriptc's cross-compilation target, e.g. x86_64-windows-gnu) decides the native binary's name: a
// Windows worker cross-built on Linux is pi-native.exe, as the conformance harness looks for it on Windows.
const targetsWindows = process.env.SCRIPTC_TARGET ? /windows/.test(process.env.SCRIPTC_TARGET) : isWindows;

// Compile the console reader into the executable. Only the Windows build needs
// this object. Keep it in a private directory so parallel bundles cannot clash.
function buildWindowsInput(dir) {
	const object = "console.o";
	const target = process.env.SCRIPTC_TARGET ?? "x86_64-windows-gnu";
	execFileSync("zig", [
		"cc", "-target", target, "-O2", "-c", join(root, "src/worker/windows-console.c"), "-o", object,
	], { cwd: dir, stdio: "inherit" });
	const file = join(dir, "console.json");
	fs.writeFileSync(file, JSON.stringify({
		ffi_format: 6,
		functions: [{ name: "piReadKeys", symbol: "pi_read_keys", params: ["mutable-bytes"], returns: "i32" }],
		libraries: ["./" + object],
	}));
	return file;
}

if (pgoNativePlugin && !pgo) throw new Error("--pgo-native-plugin requires --pgo");
if (pgo && (nodeOnly || process.platform !== "linux" || process.env.SCRIPTC_TARGET)) {
	throw new Error("--pgo needs a native Linux host build. Omit --node-only and unset SCRIPTC_TARGET.");
}
// scriptc accepts a linker driver executable. LLD uses LLVM's call graph to group frequently called functions.
const linker = join(root, "scripts", "link-lld.sh");
if (pgo && !process.env.SCRIPTC_LINKER) {
	fs.accessSync(linker, fs.constants.X_OK);
	if (spawnSync("ld.lld", ["--version"], { stdio: "ignore" }).status !== 0) {
		throw new Error("Install ld.lld for --pgo, or set SCRIPTC_LINKER to your own compiler driver.");
	}
}
if (pgo && !spawnSync("script", ["--version"], { encoding: "utf8" }).stdout?.includes("util-linux")) {
	throw new Error("Install util-linux script for --pgo. Its training uses the worker in a terminal.");
}

// bundle.mjs passes an isolated entry with its own imports. Never replace the normal registry for this build.
const bundleIndex = args.indexOf("--bundle-entry");
const entry = bundleIndex < 0
	? join(root, "src", "worker", variant.terminal ? "cli.ts" : "cli-headless.ts")
	: resolve(args[bundleIndex + 1]);
if (bundleIndex < 0) {
	execFileSync(process.execPath, [join(root, "scripts", "gen-static-registry.mjs")], { stdio: "inherit" });
}
fs.mkdirSync(join(out, "node"), { recursive: true });
fs.mkdirSync(join(out, "native"), { recursive: true });
// What the archive's licenses must cover: esbuild's reports, and the packages Pi ships as minified copies for HTML export.
const metafiles = [];
const copiedPackages = ["highlight.js", "marked", "marked-cjk-friendly"].map((name) => `upstream/pi/node_modules/${name}`);
if (variant.nodeHosts) copiedPackages.push("upstream/pi/node_modules/@silvia-odwyer/photon-node");

// pi-package/ beside each artifact: Pi's package files in the layout of its npm package, without the JavaScript.
// src/worker/package-dir.ts points PI_PACKAGE_DIR here, so both runtimes report the same name and version and name
// the same docs in the system prompt, wherever the artifact is copied.
async function writePiPackage(dir) {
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
	if (variant.nodeHosts) metafiles.push(await buildImageHost(target), ...(await buildCliHost(dir, entry)));
}
// The worker and the Node comparison use an identical, relocatable package.
// A private extension bundle only ships one of the two.
await writePiPackage(join(out, nativeOnly ? "native" : "node"));
if (bundleIndex < 0) {
	const other = join(out, nativeOnly ? "node" : "native", "pi-package");
	fs.rmSync(other, { recursive: true, force: true });
	fs.cpSync(join(out, nativeOnly ? "native" : "node", "pi-package"), other, { recursive: true });
}

// A native build needs no bundle, but compiles the packages this one names.
if (!nativeOnly || bundleIndex < 0) {
	const { metafile } = await esbuild.build({
		absWorkingDir: root,
		entryPoints: [entry],
		nodePaths: bundleIndex < 0 ? [] : [join(root, "node_modules")],
		outfile: join(out, "node", "pi-worker.mjs"),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		minifySyntax: true,
		minifyWhitespace: true,
		tsconfig: join(root, "tsconfig.json"),
		banner: {
			js: 'import { createRequire as __piWorkerCreateRequire } from "node:module"; const require = __piWorkerCreateRequire(import.meta.url);',
		},
		external: ["@silvia-odwyer/photon-node", "bufferutil", "utf-8-validate", "kerberos", "supports-color"],
		legalComments: "none",
		logLevel: "warning",
		define: defines,
		metafile: true,
		write: !nativeOnly,
		plugins: [keepPiAiSideEffects],
	});
	metafiles.push(metafile);
	if (!nativeOnly && bundleIndex < 0) console.log(join(out, "node", "pi-worker.mjs"));
}
if (bundleIndex < 0) {
	const host = join(out, "native", "pi-ext-host.mjs");
	fs.rmSync(host, { force: true });
	if (variant.nodeHosts) {
		metafiles.push(await buildExtHost(host));
		console.log(host);
	}
}

if (!nodeOnly) {
	// The compiler executable itself (the package's bin is bin/scriptc.exe on every platform), run without a shell:
	// through cmd.exe (.bin/scriptc.cmd) the quotes of --define=...="1" are stripped and scriptc refuses the value.
	const bin = join(root, "toolchain", "node_modules", "scriptc", "bin", "scriptc.exe");
	const output = join(out, "native", targetsWindows ? "pi-native.exe" : "pi-native");
	const started = Date.now();
	const log = join(out, "native", "pi-native.build.txt");
	const build = [
		"build", entry, '--define=process.env.PI_SCRIPTC_NATIVE="1"',
		`--define=process.env.PI_SCRIPTC_WINDOWS_CONSOLE="${targetsWindows ? "1" : "0"}"`,
		...Object.entries(defines).map(([name, value]) => `--define=${name}=${value}`),
		// Compile the lazy CommonJS imports in load-semver.cjs into the native executable.
		"--npm-static", "semver",
	];
	fs.writeFileSync(log, "");
	function scriptc(argv, env = {}) {
		const { stdout, stderr, error, status, signal } = spawnSync(bin, argv, {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env, ...env,
				PATH: `${join(root, "toolchain", "node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}`,
			},
		});
		const text = `${stdout ?? ""}${stderr ?? ""}`;
		fs.appendFileSync(log, text);
		if (error || status !== 0) {
			// A crash or an out-of-memory kill may leave no output of its own.
			const ended = `scriptc ended: status=${status ?? "none"} signal=${signal ?? "none"} code=${error?.code ?? "none"}`;
			fs.appendFileSync(log, `\n${ended}\n${error?.message ?? ""}\n`);
			console.error(text.split("\n").filter((l) => /error|SC\d{4}/.test(l)).slice(0, 40).join("\n"));
			throw new Error(`native build failed (${ended})` + (bundleIndex < 0 ? ", see " + log : ""));
		}
	}

	// Keep the instrumented binary, profiles and training session away from the shipped worker.
	const scratch = pgo || targetsWindows ? fs.mkdtempSync(join(out, ".build-")) : undefined;
	try {
		const release = debugArtifacts ? [] : ["--strip", "--no-keep-llvm"];
		if (targetsWindows) build.push("--ffi", buildWindowsInput(scratch));
		if (pgo) {
			const pattern = join(scratch, "%p.profraw");
			const profile = join(scratch, "worker.profdata");
			fs.mkdirSync(join(scratch, "native"));
			// The worker links only after a long compilation, and a profile runtime older than scriptc's LLVM writes empty
			// files. Take a small program through the same steps first.
			const probe = join(scratch, "probe");
			fs.writeFileSync(`${probe}.ts`, 'console.log("ok");\n');
			try {
				scriptc(["build", `${probe}.ts`, "--no-keep-llvm", "--profile-generate", `${probe}.raw`, "-o", probe]);
				execFileSync(probe, { stdio: "pipe" });
				scriptc(["merge-profiles", "-o", profile, `${probe}.raw`]);
			} catch (error) {
				throw new Error("--pgo needs Clang 19 or later with its profile runtime (libclang-rt-dev on Debian and Ubuntu).", { cause: error });
			}
			if (pgoNativePlugin) {
				// Only the worker is instrumented. The plugin is an ordinary, unshipped build of the training fixture.
				execFileSync(process.execPath, [
					join(root, "scripts/plugin.mjs"), "build", join(root, "test/fixtures/extensions/route-label.ts"),
					"-o", join(scratch, "route-label"),
				], { cwd: root, stdio: "inherit" });
			}
			console.log("Building the instrumented worker for offline profile collection");
			scriptc([...build, "--no-keep-llvm", "--profile-generate", pattern, "-o", join(scratch, "native", "pi-native")]);
			// Terminal drawing generates about 45 times the counts of print and RPC. Keep their existing
			// relative weights and give each extension session the weight of one headless session.
			const groups = [{ name: "headless", count: 2, weight: 48 }];
			if (variant.terminal) groups.push({ name: "terminal", count: 2, weight: 1 });
			const useHost = variant.nodeHosts && bundleIndex < 0;
			if (useHost) groups.push({ name: "plugin", count: 1, weight: 48 });
			if (pgoNativePlugin) groups.push({ name: "native-plugin", count: 1, weight: 48 });
			execFileSync(process.execPath, [join(root, "scripts", "train-worker.mjs"), ...groups.map((g) => g.name)], {
				stdio: "inherit",
				env: {
					// PATH is for the terminal driver. The worker itself gets an empty one.
					HOME: scratch, TMPDIR: scratch, LANG: "C.UTF-8", PATH: process.env.PATH,
					PI_SCRIPTC_OUT: scratch, PI_PACKAGE_DIR: join(out, "native", "pi-package"), LLVM_PROFILE_FILE: pattern,
					...(useHost ? { PI_SCRIPTC_EXT_HOST: join(out, "native", "pi-ext-host.mjs") } : {}),
				},
			});
			// merge-profiles has no weights. Repeat input paths instead of copying profile data.
			const profiles = groups.flatMap(({ name, count, weight }) => {
				const files = fs.readdirSync(scratch).filter((file) => file.startsWith(`${name}-`) && file.endsWith(".profraw"));
				if (files.length !== count) throw new Error(`Expected ${count} ${name} profiles, found ${files.length}`);
				return Array(weight).fill(files.map((file) => join(scratch, file))).flat();
			});
			scriptc(["merge-profiles", "-o", profile, ...profiles]);
			console.log("Building the optimized worker");
			release.push("--profile-use", profile);
		}
		scriptc([...build, ...release, "-o", output], pgo && !process.env.SCRIPTC_LINKER ? { SCRIPTC_LINKER: linker } : {});
	} finally {
		if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
	}
	if (bundleIndex < 0) {
		// scriptc adds ICU's data only for a program that uses it. Remove the file that a build of another variant left.
		const icu = "icudt78l.dat";
		if (!fs.readFileSync(output).includes(icu)) fs.rmSync(join(out, "native", icu), { force: true });
		fs.writeFileSync(join(out, "native", "build.json"), `${JSON.stringify({
			schema: "pi-scriptc/build@1",
			variant: variantName,
			target: process.env.SCRIPTC_TARGET ?? `${{ x64: "x86_64", arm64: "aarch64" }[process.arch]}-${isWindows ? "windows" : "linux"}-gnu`,
			pgo,
			...(pgoNativePlugin ? { pgoNativePlugin } : {}),
			packages: [...new Set([...bundledPackages(metafiles), ...copiedPackages])].sort(),
		}, null, 2)}\n`);
	}
	const label = bundleIndex < 0 ? output : "Compiled native worker";
	console.log(`${label} (${(fs.statSync(output).size / 1024 / 1024).toFixed(1)} MiB, ${((Date.now() - started) / 1000).toFixed(0)} s)`);
}
