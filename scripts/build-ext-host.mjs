#!/usr/bin/env node
// Bundle the dynamic extension host (src/ext-host/host.ts) into one self-contained file, dist/pi-ext-host.mjs.
//
// Usage: node scripts/build-ext-host.mjs [--outfile <path>] [--sourcemap]
//
// Like Pi's own Node bundle (upstream/pi/scripts/build-coding-agent-bundle.mjs) it defines PI_BUNDLED_NODE, so the
// original loader takes its "embedded modules" path: extensions resolve @earendil-works/* and typebox to the
// copies inside the bundle (virtual-modules.ts). Both jiti and its lazy Babel transform are bundled in, so
// nothing has to sit next to the output file and no node_modules lookup happens to load jiti at run time.
//
// The staged tree replaces core/extensions/jiti-loader.ts and jiti-static-loader.ts with pi-scriptc's sidecar importer
// (overlays/pi/.../src/pi-scriptc/ext-sidecar.ts) for the native build. The host is the sidecar, so it must load
// extensions with the REAL jiti: the realJitiLoaders plugin points loader.ts's two relative imports at
// upstream/pi/packages/coding-agent/src/core/extensions/jiti-*.ts.
//
// Uses esbuild from upstream/pi/node_modules; needs no npm install. Importing this module (the test does, for the
// plugins) does not build anything.

import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromPi = createRequire(join(root, "upstream", "pi", "package.json"));
export const esbuild = requireFromPi("esbuild");

// pi-ai's package.json lists its side-effect modules by their dist/*.js names, so bare imports of the staged
// sources (`import "./providers/images/register-builtins.ts"`) would be dropped. Keep them.
const sideEffectSources = /[\\/]packages[\\/]ai[\\/]src[\\/](compat|images|providers[\\/](images|classifiers)[\\/]register-builtins)\.ts$/;
export const keepPiAiSideEffects = {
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

const upstreamExtensions = join(root, "upstream", "pi", "packages", "coding-agent", "src", "core", "extensions");
/**
 * Resolve loader.ts's `./jiti-loader.ts` / `./jiti-static-loader.ts` to upstream's originals (real jiti), and its
 * profile substitutions (.stage/profile-substitutions.json, written by scripts/stage.mjs) to the real modules
 * instead of the native profile's stand-ins that tsconfig.json maps them to.
 */
export const realJitiLoaders = {
	name: "real-jiti-loaders",
	setup(build) {
		build.onResolve({ filter: /^\.\/jiti-(static-)?loader\.ts$/ }, (args) => {
			if (!/[\\/]core[\\/]extensions[\\/]loader\.ts$/.test(args.importer)) return undefined;
			return { path: join(upstreamExtensions, args.path.slice(2)) };
		});
		// Profile substitutions (scripts/stage.mjs): the host behaves like Pi, so it gets the real modules.
		const substitutions = JSON.parse(readFileSync(join(root, ".stage", "profile-substitutions.json"), "utf8"));
		for (const substitution of substitutions) {
			const filter = new RegExp(`^${substitution.specifier.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`);
			build.onResolve({ filter }, () => ({ path: join(root, substitution.real) }));
		}
	},
};

// Jiti checks "id in virtualModules", then reads just that property. Keep Pi's own
// alias table, but turn its namespace imports into synchronous, lazy getters. A
// tiny re-export gives Jiti the original ESM namespace, including live bindings
// and identity across aliases, instead of esbuild's CommonJS interop wrapper.
export const lazyVirtualModules = {
	name: "lazy-virtual-modules",
	setup(build) {
		const dir = join(root, ".stage", "pi", "packages", "coding-agent", "src", "core", "extensions");
		build.onLoad({ filter: /[\\/]extensions[\\/]virtual-modules\.ts$/ }, ({ path }) => {
			if (path !== join(dir, "virtual-modules.ts")) return undefined;
			const original = readFileSync(path, "utf8");
			const source = original.replace(
				/^import \* as (\w+) from "([^"]+)";$/gm,
				(_, name, id) => `const ${name} = () => require(${JSON.stringify("host-namespace:" + id)}).value;`,
			);
			if (source === original || /^\s*import\b/m.test(source)) {
				throw new Error("Unexpected Pi virtual module imports. Update the host's lazy module loader.");
			}
			return {
				loader: "ts",
				contents: `${source}
					for (const [name, load] of Object.entries(VIRTUAL_MODULES)) {
						Object.defineProperty(VIRTUAL_MODULES, name, { get: load });
					}`,
			};
		});
		build.onResolve({ filter: /^host-namespace:/ }, ({ path }) => ({
			path: path.slice("host-namespace:".length),
			namespace: "host-namespace",
		}));
		build.onLoad({ filter: /.*/, namespace: "host-namespace" }, ({ path }) => ({
			contents: `export * as value from ${JSON.stringify(path)};`,
			resolveDir: dir,
		}));
	},
};

async function main() {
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

	const { outputs } = await buildExtHost(outfile, sourcemap);
	const bytes = Object.values(outputs).reduce((sum, output) => sum + output.bytes, 0);
	console.log(`${outfile} (${(bytes / 1024 / 1024).toFixed(1)} MiB)`);
}

/** Returns esbuild's metafile. */
export async function buildExtHost(outfile, sourcemap = false) {
	mkdirSync(dirname(outfile), { recursive: true });
	const { metafile } = await esbuild.build({
		absWorkingDir: root,
		entryPoints: [join(root, "src", "ext-host", "host.ts")],
		outfile,
		bundle: true,
		platform: "node",
		// Within the .mjs wrapper, keep built-ins local to their consumers. ESM
		// output would hoist even node:http2 and the other optional SDK imports.
		format: "iife",
		target: "node22",
		// Keep identifier names visible to extensions while shrinking the source V8 has to parse.
		minifyWhitespace: true,
		minifySyntax: true,
		// jiti's CJS entry uses a literal require() for Babel, so esbuild can bundle the transform
		// without initializing it when jiti's filesystem cache already contains the extension.
		alias: { "jiti/static": requireFromPi.resolve("jiti") },
		tsconfig: join(root, "tsconfig.json"),
		define: { PI_BUNDLED_NODE: "true", "import.meta": "__piExtHostMeta" },
		// CommonJS dependencies (jiti's Babel, undici, ...) call require() for built-ins.
		banner: {
			js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const __piExtHostMeta = import.meta;',
		},
		// Optional native accelerators/peers that their callers load lazily and treat as absent when missing.
		external: ["@silvia-odwyer/photon-node", "bufferutil", "utf-8-validate", "kerberos", "supports-color"],
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		plugins: [lazyVirtualModules, realJitiLoaders, keepPiAiSideEffects],
		sourcemap,
	});
	return metafile;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
