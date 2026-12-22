// Bundle the original Pi CLI alongside the worker. Use upstream TypeScript and
// its path mappings, so the interactive terminal and SDKs use their real APIs.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { esbuild, keepPiAiSideEffects } from "./build-ext-host.mjs";

const root = resolve(import.meta.dirname, "..");
const upstream = join(root, "upstream", "pi");
const agent = join(upstream, "packages", "coding-agent", "src");
const requirePi = createRequire(join(upstream, "package.json"));
const optional = ["bufferutil", "utf-8-validate", "kerberos", "supports-color"];
const photon = "../photon/photon_rs.cjs";

const cliSources = {
	name: "cli-sources",
	setup(build) {
		// Use the same read-only fork behavior as the native worker. Resolve its
		// imports from upstream so Pi still gets the interactive implementations.
		build.onLoad({ filter: /[\\/]core[\\/]session-manager\.ts$/ }, ({ path }) => {
			if (path !== join(agent, "core", "session-manager.ts")) return;
			return {
				contents: readFileSync(join(root, ".stage/pi/packages/coding-agent/src/core/session-manager.ts"), "utf8"),
				loader: "ts", resolveDir: dirname(path),
			};
		});
		build.onResolve({ filter: /^pi-src\// }, ({ path }) => ({
			path: join(upstream, "packages", path.slice("pi-src/".length)),
		}));
		build.onResolve({ filter: /^\.\/data\/[^/]+\.json$/ }, ({ path, resolveDir }) => {
			if (resolveDir !== join(upstream, "packages", "ai", "src", "providers")) return;
			return { path: join(root, "vendor", "pi-model-data", path.slice("./data/".length)) };
		});
		// buildImageHost ships Photon and its WASM together under pi-package/dist.
		build.onResolve({ filter: /^@silvia-odwyer\/photon-node$/ }, () => ({ path: photon, external: true }));
		// Match Pi's Node bundle for dynamic imports of this CommonJS package.
		build.onResolve({ filter: /^https-proxy-agent$/ }, ({ kind, path }) =>
			kind === "dynamic-import" ? { path, namespace: "proxy" } : undefined,
		);
		build.onLoad({ filter: /.*/, namespace: "proxy" }, () => ({
			contents: 'export { HttpsProxyAgent } from "https-proxy-agent";',
			resolveDir: upstream,
		}));
	},
};

export function cliHostOptions() {
	return {
		absWorkingDir: root,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22.19",
		tsconfig: join(upstream, "tsconfig.json"),
		nodePaths: [join(upstream, "node_modules")],
		define: { PI_BUNDLED_NODE: "true" },
		banner: {
			js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
		},
		alias: { "jiti/static": requirePi.resolve("jiti") },
		external: optional,
		minifySyntax: true,
		minifyWhitespace: true,
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		plugins: [keepPiAiSideEffects, cliSources],
	};
}

/** Returns the metafiles of both builds. */
export async function buildCliHost(dir, entry) {
	const outdir = join(dir, "pi-package", "dist", "cli-host");
	const options = cliHostOptions();
	const workerEntry = resolve(entry);
	const hostMain = join(root, "src", "cli-host", "main.mjs");
	const main = {
		name: "cli-entry",
		setup(build) {
			// Preserve the normal or private registry and its default selection.
			build.onResolve({ filter: /\/main\.ts$/ }, ({ importer, path }) => {
				if (importer === workerEntry && resolve(dirname(importer), path) === join(root, "src", "worker", "main.ts")) {
					return { path: hostMain };
				}
			});
			// Pi's CLI has its own screens, so the host ignores the worker's.
			build.onResolve({ filter: /\/terminal\.ts$/ }, ({ importer }) =>
				importer === workerEntry ? { path: "terminal", namespace: "unused" } : undefined,
			);
			build.onLoad({ filter: /.*/, namespace: "unused" }, () => ({ contents: "export const terminalUI = undefined;" }));
		},
	};
	const result = await esbuild.build({
		...options,
		plugins: [main, ...options.plugins],
		entryPoints: { cli: workerEntry, "image-resize-worker": join(agent, "utils", "image-resize-worker.ts") },
		outdir,
		// OAuth flows, SDKs and Jiti should load only when first needed. Keep the
		// workers in the same directory as the modules resolving their URLs.
		splitting: true,
		chunkNames: "[name]-[hash]",
	});
	// A changed entry shape must not silently bundle a worker that launches itself.
	if (!Object.keys(result.metafile.inputs).some((file) => resolve(root, file) === hostMain)) {
		throw new Error("The worker entry did not import the CLI host");
	}
	for (const output of Object.values(result.metafile.outputs)) {
		for (const { external, path } of output.imports) {
			if (external && !isBuiltin(path) && !optional.includes(path) && path !== photon) {
				throw new Error("Unexpected external dependency in Pi CLI host: " + path);
			}
		}
	}
	// Pi loads codemode from a data URL, so this worker must be self-contained
	// and must not use the banner with createRequire(import.meta.url).
	const worker = await esbuild.build({
		...options,
		banner: undefined,
		entryPoints: [join(agent, "extensions", "codemode", "worker.ts")],
		outfile: join(outdir, "codemode-worker.js"),
	});
	for (const output of Object.values(worker.metafile.outputs)) {
		if (output.imports.some(({ kind, path }) => kind !== "import-statement" || !isBuiltin(path))) {
			throw new Error("Codemode worker must only import Node built-ins");
		}
	}
	writeFileSync(join(dir, "pi-package", "dist", "pi-cli-host.mjs"), [
		'import { fileURLToPath } from "node:url";',
		'process.env.PI_PACKAGE_DIR ||= fileURLToPath(new URL("../", import.meta.url));',
		'await import("./cli-host/cli.js");',
		"",
	].join("\n"));
	return [result.metafile, worker.metafile];
}
