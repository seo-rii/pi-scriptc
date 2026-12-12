#!/usr/bin/env node
// Bundle the dynamic extension host (src/ext-host/host.ts) into one self-contained file, dist/pi-ext-host.mjs.
//
// Usage: node scripts/build-ext-host.mjs [--outfile <path>] [--sourcemap]
//
// Like Pi's own Node bundle (upstream/pi/scripts/build-coding-agent-bundle.mjs) it defines PI_BUNDLED_NODE, so the
// original loader takes its "embedded modules" path: extensions resolve @earendil-works/* and typebox to the
// copies inside the bundle (virtual-modules.ts) and jiti is loaded from its static entry. Unlike Pi's bundle, jiti
// (with its Babel transform) is bundled in rather than left external, so nothing has to sit next to the output
// file and no node_modules lookup happens at run time. Only Node built-ins stay external.
//
// Uses esbuild from upstream/pi/node_modules; needs no npm install.

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromPi = createRequire(join(root, "upstream", "pi", "package.json"));
const esbuild = requireFromPi("esbuild");

const args = process.argv.slice(2);
let outfile = join(root, "dist", "pi-ext-host.mjs");
let sourcemap = false;
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--outfile") outfile = resolve(args[++i]);
	else if (args[i] === "--sourcemap") sourcemap = true;
	else {
		console.error(`unknown argument: ${args[i]}`);
		process.exit(2);
	}
}

mkdirSync(dirname(outfile), { recursive: true });

// pi-ai's package.json lists its side-effect modules by their dist/*.js names, so bare imports of the staged
// sources (`import "./providers/images/register-builtins.ts"`) would be dropped. Keep them.
const sideEffectSources = /[\\/]packages[\\/]ai[\\/]src[\\/](compat|images|providers[\\/]images[\\/]register-builtins)\.ts$/;
const keepPiAiSideEffects = {
	name: "keep-pi-ai-side-effects",
	setup(build) {
		build.onResolve({ filter: /(compat|images|register-builtins)(\.ts)?$/ }, async (args) => {
			if (args.pluginData === "keep-pi-ai-side-effects") return undefined;
			const resolved = await build.resolve(args.path, {
				importer: args.importer,
				kind: args.kind,
				resolveDir: args.resolveDir,
				pluginData: "keep-pi-ai-side-effects",
			});
			if (resolved.errors.length > 0 || !sideEffectSources.test(resolved.path)) return undefined;
			return { path: resolved.path, sideEffects: true };
		});
	},
};

const result = await esbuild.build({
	absWorkingDir: root,
	entryPoints: [join(root, "src", "ext-host", "host.ts")],
	outfile,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	define: { PI_BUNDLED_NODE: "true" },
	// CommonJS dependencies (jiti's Babel, undici, ...) call require() for built-ins.
	banner: {
		js: 'import { createRequire as __piExtHostCreateRequire } from "node:module"; const require = __piExtHostCreateRequire(import.meta.url);',
	},
	// Optional native accelerators/peers that their callers load lazily and treat as absent when missing.
	external: ["@silvia-odwyer/photon-node", "bufferutil", "utf-8-validate", "kerberos", "supports-color"],
	legalComments: "none",
	logLevel: "warning",
	metafile: true,
	plugins: [keepPiAiSideEffects],
	sourcemap,
});

const bytes = Object.values(result.metafile.outputs).reduce((sum, output) => sum + output.bytes, 0);
console.log(`${outfile} (${(bytes / 1024 / 1024).toFixed(1)} MiB)`);
