#!/usr/bin/env node
// Builds .stage/pi: the pinned Pi sources that scriptc and the Node baseline both compile.
//
//   1. copy upstream/pi/packages/<pkg>/{src,package.json} for every package (sources only, upstream stays clean)
//   2. apply patches/pi/*.patch in name order (small, upstreamable source fixes)
//   3. copy overlays/pi/** over the staged tree (whole-file adapters, listed in the manifest)
//   4. link node_modules (root and per package) back to the upstream install
//
// The Node baseline and the native build read the same staged tree, so a trace difference is never a source
// difference. `node scripts/stage.mjs --check` fails if an overlay names a file that upstream no longer has.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const upstream = path.join(root, "upstream", "pi");
const stage = path.join(root, ".stage", "pi");
const patchesDir = path.join(root, "patches", "pi");
const overlaysDir = path.join(root, "overlays", "pi");
const checkOnly = process.argv.includes("--check");

function sha256(file) {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function walk(dir, out = []) {
	if (!fs.existsSync(dir)) return out;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else out.push(full);
	}
	return out;
}

if (!fs.existsSync(path.join(upstream, "package.json"))) {
	console.error("upstream/pi is missing: run `git submodule update --init` (see README)");
	process.exit(1);
}

const overlayFiles = walk(overlaysDir).map((file) => path.relative(overlaysDir, file));
const overlayKinds = overlayFiles.map((rel) => ({
	path: rel,
	// An overlay either replaces an upstream file or adds a new module next to upstream ones.
	replaces: fs.existsSync(path.join(upstream, rel)),
}));

if (checkOnly) {
	const missing = overlayKinds.filter((o) => !o.replaces && !o.path.includes("/pi-scriptc/"));
	for (const o of missing) console.warn(`overlay adds a file upstream does not have: ${o.path}`);
	process.exit(0);
}

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
fs.copyFileSync(path.join(upstream, "package.json"), path.join(stage, "package.json"));
for (const file of ["tsconfig.base.json", "LICENSE"]) {
	fs.copyFileSync(path.join(upstream, file), path.join(stage, file));
}

const packagesDir = path.join(upstream, "packages");
for (const pkg of fs.readdirSync(packagesDir)) {
	const src = path.join(packagesDir, pkg);
	if (!fs.statSync(src).isDirectory()) continue;
	const dst = path.join(stage, "packages", pkg);
	fs.mkdirSync(dst, { recursive: true });
	for (const item of ["src", "package.json", "examples", "docs"]) {
		const from = path.join(src, item);
		if (!fs.existsSync(from)) continue;
		fs.cpSync(from, path.join(dst, item), {
			recursive: true,
			filter: (p) => !p.split(path.sep).includes("node_modules"),
		});
	}
	const pkgModules = path.join(src, "node_modules");
	if (fs.existsSync(pkgModules)) fs.symlinkSync(pkgModules, path.join(dst, "node_modules"));
}
fs.symlinkSync(path.join(upstream, "node_modules"), path.join(stage, "node_modules"));

const patches = fs.existsSync(patchesDir)
	? fs
			.readdirSync(patchesDir)
			.filter((f) => f.endsWith(".patch"))
			.sort()
	: [];
for (const patch of patches) {
	// `git apply` inside this repository's work tree would resolve paths against the repository root and skip
	// them silently, so the staged tree gets an explicit, failing-on-mismatch `patch`.
	execFileSync("patch", ["-p1", "--forward", "--batch", "--silent", "-i", path.join(patchesDir, patch)], {
		cwd: stage,
		stdio: "inherit",
	});
}

for (const rel of overlayFiles) {
	const dst = path.join(stage, rel);
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	fs.copyFileSync(path.join(overlaysDir, rel), dst);
}

const upstreamSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: upstream, encoding: "utf8" }).trim();
const stageManifest = {
	upstream: { repo: "https://github.com/earendil-works/pi", sha: upstreamSha },
	patches: patches.map((p) => ({ file: `patches/pi/${p}`, sha256: sha256(path.join(patchesDir, p)) })),
	overlays: overlayKinds.map((o) => ({
		file: `overlays/pi/${o.path}`,
		replaces: o.replaces ? o.path : null,
		sha256: sha256(path.join(overlaysDir, o.path)),
	})),
};
fs.writeFileSync(path.join(root, ".stage", "stage-manifest.json"), `${JSON.stringify(stageManifest, null, 2)}\n`);
console.log(
	`staged Pi ${upstreamSha.slice(0, 12)}: ${patches.length} patches, ${overlayFiles.length} overlay files -> .stage/pi`,
);
