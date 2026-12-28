#!/usr/bin/env node
// Builds .stage/pi: the pinned Pi sources that scriptc and the Node baseline both compile.
//
//   1. copy upstream/pi/packages/<pkg>/{src,package.json} for every package (sources only, upstream stays clean)
//   2. apply patches/pi/*.patch in name order (small, upstreamable source fixes)
//   3. copy overlays/pi/** over the staged tree (whole-file adapters, listed in the manifest)
//   4. link node_modules (root and per package) back to the upstream install
//   5. generate the standalone models.json check with TypeBox
//
// The Node baseline and the native build read the same staged tree, so a trace difference is never a source
// difference. `node scripts/stage.mjs --check` fails if an overlay names a file that upstream no longer has.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { generateModelCheck } from "./gen-model-check.mjs";
import { writePluginTypes } from "./plugin-types.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const upstream = path.join(root, "upstream", "pi");
const finalStage = path.join(root, ".stage", "pi");
// Built next to the live tree and swapped in at the end, so a build reading .stage/pi never sees a half-staged tree.
const stage = `${finalStage}.next`;
const patchesDir = path.join(root, "patches", "pi");
const overlaysDir = path.join(root, "overlays", "pi");
const checkOnly = process.argv.includes("--check");

/** Directory link: a junction on Windows (no admin rights needed; absolute target), a symlink elsewhere. */
function linkDir(target, link) {
	fs.symlinkSync(path.resolve(target), link, process.platform === "win32" ? "junction" : "dir");
}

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
	if (fs.existsSync(pkgModules)) linkDir(pkgModules, path.join(dst, "node_modules"));
}
linkDir(path.join(upstream, "node_modules"), path.join(stage, "node_modules"));
// Pi's generated model data (git-ignored upstream, hydrated from the network) comes from vendor/pi-model-data, so
// every checkout stages the same catalog. See vendor/pi-model-data/README.md.
const modelDataSource = path.join(root, "vendor", "pi-model-data");
const modelDataTarget = path.join(stage, "packages", "ai", "src", "providers", "data");
fs.rmSync(modelDataTarget, { recursive: true, force: true });
fs.cpSync(modelDataSource, modelDataTarget, { recursive: true, filter: (p) => path.basename(p) !== "README.md" });
const modelDataManifest = JSON.parse(fs.readFileSync(path.join(modelDataSource, ".manifest.json"), "utf8"));
// The repository's own sources (experiments, src, test fixtures such as extensions importing "typebox") resolve
// bare dependencies from Pi's install too.
const rootModules = path.join(root, "node_modules");
let rootModulesExists = false;
try {
	fs.lstatSync(rootModules);
	rootModulesExists = true;
} catch {}
if (!rootModulesExists) linkDir(path.join(upstream, "node_modules"), rootModules);

// Small fixes to installed dependencies: declarations.json changes only type declarations, javascript.json rewrites
// single expressions without changing their result. Idempotent: a file that already holds the fixed text is left
// alone; one that holds neither text fails the stage, so an upgraded dependency is noticed instead of silently
// unpatched.
function patchDependencies(name) {
	const { patches } = JSON.parse(fs.readFileSync(path.join(root, "patches", "deps", name), "utf8"));
	return patches.map((patch) => {
		const file = path.join(upstream, "node_modules", patch.package, patch.file);
		const text = fs.readFileSync(file, "utf8");
		if (!text.includes(patch.to)) {
			const parts = text.split(patch.from);
			if (parts.length < 2) throw new Error(`patches/deps: ${patch.package}/${patch.file} holds neither the original nor the fixed text`);
			if (parts.length > 2) throw new Error(`patches/deps: ${patch.package}/${patch.file} holds the original text more than once`);
			fs.writeFileSync(file, parts.join(patch.to));
		}
		const version = JSON.parse(fs.readFileSync(path.join(upstream, "node_modules", patch.package, "package.json"), "utf8")).version;
		return { package: patch.package, version, file: patch.file };
	});
}
const depDeclarationRecords = patchDependencies("declarations.json");
const depJavaScriptRecords = patchDependencies("javascript.json");

const patches = fs.existsSync(patchesDir)
	? fs
			.readdirSync(patchesDir)
			.filter((f) => f.endsWith(".patch"))
			.sort()
	: [];
for (const patch of patches) {
	// `git apply` (portable: Git for Windows has it, `patch` may be missing) run from the repository root with
	// --directory, so paths resolve inside the staged tree; --verbose makes a skipped file visible, and a hunk that
	// does not apply fails the whole stage.
	const stageDir = path.relative(root, stage).split(path.sep).join("/");
	const result = spawnSync(
		"git",
		["apply", "--verbose", "--whitespace=nowarn", "-p1", `--directory=${stageDir}`, path.join(patchesDir, patch)],
		{ cwd: root, encoding: "utf8" },
	);
	const log = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	if (result.status !== 0 || /^Skipped patch/m.test(log)) {
		throw new Error(`patch ${patch} did not apply cleanly:\n${log}`);
	}
}

for (const rel of overlayFiles) {
	const dst = path.join(stage, rel);
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	fs.copyFileSync(path.join(overlaysDir, rel), dst);
}
writePluginTypes(stage);

// tsconfig.json maps every package export of the staged workspace to its TypeScript source, so scriptc, esbuild
// and tsc resolve "@earendil-works/*" exactly as the published packages do, but from staged sources.
const paths = {};
for (const pkg of fs.readdirSync(path.join(stage, "packages")).sort()) {
	const manifestPath = path.join(stage, "packages", pkg, "package.json");
	if (!fs.existsSync(manifestPath)) continue;
	const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	if (manifest.exports === undefined && fs.existsSync(path.join(stage, "packages", pkg, "src", "index.ts"))) {
		paths[manifest.name] = [`./.stage/pi/packages/${pkg}/src/index.ts`];
	}
	for (const [key, value] of Object.entries(manifest.exports ?? {})) {
		const target = typeof value === "string" ? value : (value.import ?? value.default);
		if (typeof target !== "string" || !target.startsWith("./dist/")) continue;
		const source = target.replace("./dist/", "src/").replace(/\.js$/, ".ts");
		paths[manifest.name + (key === "." ? "" : key.slice(1))] = [`./.stage/pi/packages/${pkg}/${source}`];
	}
}
// Resolve Pi's exports against the tree being prepared, even if an older stage exists.
const modelCheck = await generateModelCheck(
	stage,
	Object.fromEntries(Object.entries(paths).map(([name, [file]]) => [
		name, [path.join(stage, path.relative(finalStage, path.resolve(root, file)))],
	])),
);

paths["pi-src/*"] = ["./.stage/pi/packages/*"];
// scriptc can lower a local CommonJS loader in the entry package, but loses its
// named exports inside a nested package (including the staged Pi packages).
paths["pi-scriptc-semver"] = ["./src/worker/load-semver.cjs"];
// Without the adapter (tsconfig.upstream-sdk.json) the renamed highlight.js imports reach the real library.
paths["pi-scriptc-highlight/*"] = ["./upstream/pi/node_modules/highlight.js/lib/*"];
// Profile substitutions: module specifiers whose implementation the native profile replaces. `real` is what Pi
// itself uses (tsconfig.upstream-sdk.json, and the extension host, which must behave like Pi: scripts/build-ext-host.mjs
// reads .stage/profile-substitutions.json); `native` is the profile's stand-in (tsconfig.json: the native build and
// the Node bundle it is compared against).
const substitutions = [
	{
		// patch 0014: jiti's resolution options. The native process imports extensions through the Node sidecar.
		specifier: "pi-scriptc-extension-resolution",
		real: ".stage/pi/packages/coding-agent/src/core/extensions/extension-module-resolution.ts",
		native: ".stage/pi/packages/coding-agent/src/pi-scriptc/extension-resolution-sidecar.ts",
	},
	{
		// patch 0015: statically register Chat Completions, Responses and Anthropic Messages.
		specifier: "pi-scriptc-builtin-apis",
		real: ".stage/pi/packages/ai/src/api/builtin-apis.ts",
		native: ".stage/pi/packages/ai/src/pi-scriptc/builtin-apis-native.ts",
	},
	{
		// patch 0016: compat.ts's re-exports of other APIs, image generation and legacy aliases.
		specifier: "pi-scriptc-compat-surface",
		real: ".stage/pi/packages/ai/src/compat-surface.ts",
		native: ".stage/pi/packages/ai/src/pi-scriptc/compat-surface-native.ts",
	},
	{
		// OpenRouter catalog personalization, used only for the built-in OpenRouter provider (not in the profile).
		specifier: "@earendil-works/pi-ai/providers/openrouter",
		real: ".stage/pi/packages/ai/src/providers/openrouter.ts",
		native: ".stage/pi/packages/ai/src/pi-scriptc/openrouter-native.ts",
	},
	{
		// The native worker includes OpenAI and Anthropic chat models alongside models.json and extensions.
		specifier: "@earendil-works/pi-ai/providers/all",
		real: ".stage/pi/packages/ai/src/providers/all.ts",
		native: ".stage/pi/packages/ai/src/pi-scriptc/providers-all-native.ts",
	},
	{
		// Patch 0020 keeps Pi's terminal and editor, replacing the optional Node
		// platform helpers and separating keyboard events from byte streams.
		specifier: "pi-scriptc-tui-platform",
		real: ".stage/pi/packages/tui/src/native-platform.ts",
		native: ".stage/pi/packages/tui/src/pi-scriptc/terminal-native.ts",
	},
];
for (const substitution of substitutions) paths[substitution.specifier] = [`./${substitution.real}`];
// Adapters that stand in for an npm package (see docs/architecture.md). tsconfig.upstream-sdk.json leaves them out,
// so the Node baseline can also run against the real package.
const adapters = {
	"@anthropic-ai/sdk": ["./.stage/pi/packages/ai/src/pi-scriptc/anthropic-lite.ts"],
	"@anthropic-ai/sdk/resources/beta/messages/messages.js": ["./.stage/pi/packages/ai/src/pi-scriptc/anthropic-types.ts"],
	openai: ["./.stage/pi/packages/ai/src/pi-scriptc/openai-lite.ts"],
	"openai/resources/chat/completions.js": ["./.stage/pi/packages/ai/src/pi-scriptc/openai-chat-types.ts"],
	"openai/resources/responses/responses.js": ["./.stage/pi/packages/ai/src/pi-scriptc/openai-responses-types.ts"],
	chalk: ["./.stage/pi/packages/coding-agent/src/pi-scriptc/chalk-lite.ts"],
	"@silvia-odwyer/photon-node": ["./.stage/pi/packages/coding-agent/src/pi-scriptc/photon-lite.ts"],
	ignore: ["./.stage/pi/packages/coding-agent/src/pi-scriptc/ignore-lite.ts"],
	"proper-lockfile": ["./.stage/pi/packages/coding-agent/src/pi-scriptc/proper-lockfile-lite.ts"],
	"hosted-git-info": ["./.stage/pi/packages/coding-agent/src/pi-scriptc/hosted-git-info-lite.ts"],
	"cross-spawn": ["./.stage/pi/packages/coding-agent/src/pi-scriptc/cross-spawn-lite.ts"],
	diff: ["./.stage/pi/packages/coding-agent/src/pi-scriptc/diff-lite.ts"],
	// patch 0009 imports highlight.js through "pi-scriptc-highlight/*".
	"pi-scriptc-highlight/core.js": ["./.stage/pi/packages/coding-agent/src/pi-scriptc/highlight-lite.ts"],
	"pi-scriptc-highlight/index.js": ["./.stage/pi/packages/coding-agent/src/pi-scriptc/highlight-lite.ts"],
	"pi-scriptc-highlight/languages/*": ["./.stage/pi/packages/coding-agent/src/pi-scriptc/highlight-lite-language.ts"],
	...Object.fromEntries(substitutions.map((substitution) => [substitution.specifier, [`./${substitution.native}`]])),
};
const tsconfig = {
	extends: "./upstream/pi/tsconfig.base.json",
	compilerOptions: {
		noEmit: true,
		module: "NodeNext",
		moduleResolution: "NodeNext",
		rewriteRelativeImportExtensions: false,
		typeRoots: ["./upstream/pi/node_modules/@types"],
		paths,
	},
	include: [
		"experiments",
		"src",
		"extensions",
		"test",
		".stage/pi/packages/coding-agent/src/utils/highlight-js.d.ts",
		".stage/pi/packages/coding-agent/src/bun/quickjs-wasm.d.ts",
	],
};
fs.writeFileSync(
	path.join(root, "tsconfig.json"),
	`${JSON.stringify(
		{
			...tsconfig,
			compilerOptions: { ...tsconfig.compilerOptions, paths: { ...paths, ...adapters } },
			exclude: ["src/plugin-host"],
		},
		null,
		"\t",
	)}\n`,
);
fs.writeFileSync(path.join(root, "tsconfig.upstream-sdk.json"), `${JSON.stringify(tsconfig, null, "\t")}\n`);
// Separately compiled plugins see Pi's extension types and the plugin SDK where the worker sees Pi's own sources.
// scripts/plugin.mjs extends this from the private directory of each build.
fs.writeFileSync(
	path.join(root, "tsconfig.plugins.json"),
	`${JSON.stringify(
		{
			...tsconfig,
			compilerOptions: {
				...tsconfig.compilerOptions,
				paths: {
					...paths,
					...adapters,
					"@earendil-works/pi-coding-agent": ["./src/plugin-host/sdk.ts"],
					"@earendil-works/pi-ai": ["./src/plugin-host/pi-ai.ts"],
					"pi-src/coding-agent/src/core/extensions/types.ts": [
						"./.stage/pi/packages/coding-agent/src/core/extensions/plugin-types.ts",
					],
				},
			},
			include: ["src/plugin-host", "src/worker/load-semver.d.ts", ...tsconfig.include.filter((file) => file.startsWith(".stage/"))],
		},
		null,
		"\t",
	)}\n`,
);

fs.mkdirSync(path.join(root, ".stage"), { recursive: true });
fs.writeFileSync(path.join(root, ".stage", "profile-substitutions.json"), `${JSON.stringify(substitutions, null, 2)}\n`);

const upstreamSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: upstream, encoding: "utf8" }).trim();
const stageManifest = {
	modelCheckSha256: sha256(modelCheck),
	upstream: { repo: "https://github.com/earendil-works/pi", sha: upstreamSha },
	patches: patches.map((p) => ({ file: `patches/pi/${p}`, sha256: sha256(path.join(patchesDir, p)) })),
	dependencyDeclarationPatches: depDeclarationRecords,
	dependencyJavaScriptPatches: depJavaScriptRecords,
	modelData: {
		dir: "vendor/pi-model-data",
		generatedAt: modelDataManifest.generatedAt,
		manifestSha256: sha256(path.join(modelDataSource, ".manifest.json")),
	},
	overlays: overlayKinds.map((o) => ({
		file: `overlays/pi/${o.path}`,
		replaces: o.replaces ? o.path : null,
		sha256: sha256(path.join(overlaysDir, o.path)),
	})),
};
fs.writeFileSync(path.join(root, ".stage", "stage-manifest.json"), `${JSON.stringify(stageManifest, null, 2)}\n`);

// src/generated/build-info.ts: what the worker reports in --version-json and in its run manifest.
let scriptcVersion = "unknown";
try {
	scriptcVersion = JSON.parse(
		fs.readFileSync(path.join(root, "toolchain", "node_modules", "scriptc", "package.json"), "utf8"),
	).version;
} catch {
	try {
		scriptcVersion = JSON.parse(fs.readFileSync(path.join(root, "toolchain", "package.json"), "utf8")).dependencies?.scriptc ?? "unknown";
	} catch {}
}
const stageDigest = createHash("sha256").update(JSON.stringify(stageManifest)).digest("hex");
const buildInfo = {
	upstreamSha,
	patches: patches.map((p) => p.replace(/\.patch$/, "")),
	overlayCount: overlayFiles.length,
	scriptcVersion,
	stageDigest,
};
fs.mkdirSync(path.join(root, "src", "generated"), { recursive: true });
fs.writeFileSync(
	path.join(root, "src", "generated", "build-info.ts"),
	`// GENERATED by scripts/stage.mjs. Do not edit.
export interface BuildInfo {
	upstreamSha: string;
	patches: string[];
	overlayCount: number;
	scriptcVersion: string;
	stageDigest: string;
}

export const BUILD_INFO: BuildInfo = ${JSON.stringify(buildInfo, null, "\t")};
`,
);
fs.rmSync(finalStage, { recursive: true, force: true });
fs.renameSync(stage, finalStage);
console.log(
	`staged Pi ${upstreamSha.slice(0, 12)}: ${patches.length} patches, ${overlayFiles.length} overlay files -> .stage/pi`,
);
// extensions/registry.ts (the compiled-in static extensions) is generated too; the worker imports it.
execFileSync(process.execPath, [path.join(root, "scripts", "gen-static-registry.mjs")], { stdio: "inherit" });
