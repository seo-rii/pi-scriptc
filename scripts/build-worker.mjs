#!/usr/bin/env node
// Build the headless worker (src/worker/cli.ts) both ways from the same staged sources:
//   out/node/pi-worker.mjs   Node bundle (esbuild) - the reference the native binary is compared against
//   out/native/pi-native     native binary (scriptc)
// and the dynamic extension host both runs share, next to the native binary: out/native/pi-ext-host.mjs.
//
// Usage: node scripts/build-worker.mjs [--node-only] [--native-only] [--out <dir>]
// The native build needs toolchain/ (npm ci --prefix toolchain) and takes several minutes.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { esbuild, keepPiAiSideEffects } from "./build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const nodeOnly = args.includes("--node-only");
const nativeOnly = args.includes("--native-only");
const outIndex = args.indexOf("--out");
const out = outIndex >= 0 ? resolve(args[outIndex + 1]) : join(root, "out");
const isWindows = process.platform === "win32";

execFileSync(process.execPath, [join(root, "scripts", "gen-static-registry.mjs")], { stdio: "inherit" });
fs.mkdirSync(join(out, "node"), { recursive: true });
fs.mkdirSync(join(out, "native"), { recursive: true });

if (!nativeOnly) {
	await esbuild.build({
		absWorkingDir: root,
		entryPoints: [join(root, "src", "worker", "cli.ts")],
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
	console.log(`${join(out, "node", "pi-worker.mjs")}`);
	execFileSync(
		process.execPath,
		[join(root, "scripts", "build-ext-host.mjs"), "--outfile", join(out, "native", "pi-ext-host.mjs")],
		{ stdio: "inherit" },
	);
}

if (!nodeOnly) {
	const bin = join(root, "toolchain", "node_modules", ".bin", isWindows ? "scriptc.cmd" : "scriptc");
	const output = join(out, "native", isWindows ? "pi-native.exe" : "pi-native");
	const started = Date.now();
	const log = join(out, "native", "pi-native.build.txt");
	try {
		const text = execFileSync(
			bin,
			["build", join(root, "src", "worker", "cli.ts"), '--define=process.env.PI_SCRIPTC_NATIVE="1"', "-o", output],
			{ cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, shell: isWindows, stdio: ["ignore", "pipe", "pipe"] },
		);
		fs.writeFileSync(log, text);
	} catch (error) {
		fs.writeFileSync(log, `${error.stdout ?? ""}${error.stderr ?? ""}`);
		console.error(`native build failed, see ${log}`);
		console.error(`${error.stdout ?? ""}${error.stderr ?? ""}`.split("\n").filter((l) => /error|SC\d{4}/.test(l)).slice(0, 40).join("\n"));
		process.exit(1);
	}
	console.log(`${output} (${(fs.statSync(output).size / 1024 / 1024).toFixed(1)} MiB, ${((Date.now() - started) / 1000).toFixed(0)} s)`);
}
