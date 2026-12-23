// Ship the same Photon module for the CLI and the on-demand image processor.
// Its CommonJS entry reads the WASM file next to itself on every platform.
import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { esbuild } from "./build-ext-host.mjs";

const root = resolve(import.meta.dirname, "..");
const requireFromPi = createRequire(join(root, "upstream/pi/package.json"));

/** Returns esbuild's metafile. It has no entry for Photon, which is copied. */
export async function buildImageHost(packageDir) {
	const dist = join(packageDir, "dist");
	const photon = join(dist, "photon");
	const entry = requireFromPi.resolve("@silvia-odwyer/photon-node");
	mkdirSync(photon, { recursive: true });
	copyFileSync(entry, join(photon, "photon_rs.cjs"));
	for (const file of ["photon_rs_bg.wasm", "LICENSE.md"]) {
		copyFileSync(join(dirname(entry), file), join(photon, file));
	}
	const { metafile } = await esbuild.build({
		absWorkingDir: root,
		metafile: true,
		entryPoints: [join(root, "src/image-host/host.mjs")],
		outfile: join(dist, "image-host.cjs"),
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "node22",
		plugins: [{
			name: "bundled-photon",
			setup(build) {
				// The helper has a known WASM location, so it can skip Pi's Bun fallback and fs patches.
				build.onLoad({ filter: /[\\/]utils[\\/]photon\.ts$/ }, () => ({
					contents: 'export const loadPhoton = async () => require("@silvia-odwyer/photon-node");',
				}));
				build.onResolve({ filter: /^@silvia-odwyer\/photon-node$/ }, () => ({
					path: "./photon/photon_rs.cjs", external: true,
				}));
				// Only the unused terminal display functions in image-convert.ts import the TUI.
				build.onResolve({ filter: /^@earendil-works\/pi-tui$/ }, ({ path }) => ({
					path, external: true, sideEffects: false,
				}));
			},
		}],
	});
	return metafile;
}
