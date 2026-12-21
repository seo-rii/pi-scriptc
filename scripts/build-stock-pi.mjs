// Build the pinned npm CLI for the in-process Node extension baseline. The caller
// owns an empty scratch directory and can remove it once the benchmarks finish.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const upstream = join(root, "upstream", "pi");
const packages = ["schema", "telemetry", "tui", "codemode", "mcp", "ai", "agent", "coding-agent"];

export function buildStockPi(dir) {
	const work = resolve(dir);
	if (readdirSync(work).length) throw new Error("Stock Pi requires an empty build directory");
	const upstreamSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: upstream, encoding: "utf8" }).trim();
	const changes = execFileSync("git", ["status", "--porcelain", "--", "packages", "scripts", "package*.json", "tsconfig.base.json"],
		{ cwd: upstream, encoding: "utf8" });
	if (changes) throw new Error("Stock Pi requires unmodified upstream/pi sources");
	const env = { ...process.env, HOME: work, PI_CODING_AGENT_DIR: join(work, ".agent"), PI_OFFLINE: "1" };
	const run = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, env });
	const link = (src, dest) => symlinkSync(src, dest, process.platform === "win32" ? "junction" : "dir");
	const modules = join(work, "node_modules");
	const copy = (file) => cpSync(join(upstream, file), join(work, file), { recursive: true });
	for (const file of ["package.json", "tsconfig.base.json", "scripts/package-files.mjs", "scripts/build-coding-agent-bundle.mjs"]) {
		copy(file);
	}

	// Keep third-party modules at their installed locations, but resolve Pi workspace
	// imports against the freshly compiled packages, even if upstream has a dist/.
	mkdirSync(join(modules, "@earendil-works"), { recursive: true });
	for (const name of readdirSync(join(upstream, "node_modules"))) {
		if (name !== "@earendil-works" && !name.startsWith(".")) link(join(upstream, "node_modules", name), join(modules, name));
	}
	for (const pkg of packages) {
		const folder = join("packages", pkg);
		const src = join(upstream, folder);
		const dest = join(work, folder);
		for (const file of ["package.json", "tsconfig.build.json"]) copy(join(folder, file));
		cpSync(join(src, "src"), join(dest, "src"), {
			recursive: true,
			filter: (path) => basename(path) !== "node_modules" && path !== join(src, "src/providers/data"),
		});
		if (existsSync(join(src, "node_modules"))) link(join(src, "node_modules"), join(dest, "node_modules"));
		const { name } = JSON.parse(readFileSync(join(dest, "package.json"), "utf8"));
		link(dest, join(modules, name));
	}

	// Pi's build:offline checks the vendored model catalog before compiling it.
	copy("packages/ai/scripts");
	const ai = join(work, "packages", "ai");
	cpSync(join(root, "vendor/pi-model-data"), join(ai, "src/providers/data"), {
		recursive: true,
		filter: (path) => basename(path) !== "README.md",
	});
	run(ai, "scripts/check-model-data.ts");
	const files = join(work, "scripts/package-files.mjs");
	for (const pkg of packages) {
		const cwd = join(work, "packages", pkg);
		run(cwd, join(modules, "typescript/bin/tsc"), "-p", "tsconfig.build.json");
		if (pkg === "ai") run(cwd, files, "copy", "src/providers/data", "dist/providers");
	}

	const agent = join(work, "packages/coding-agent");
	for (const file of ["README.md", "CHANGELOG.md", "docs", "examples", "schemas"]) copy(join("packages/coding-agent", file));
	run(agent, files, "copy", "src/modes/interactive/theme/*.json", "dist/modes/interactive/theme");
	run(agent, files, "copy", "src/modes/interactive/assets/*.png", "dist/modes/interactive/assets");
	run(agent, files, "copy", "src/core/export-html/template.*", "dist/core/export-html");
	run(agent, files, "copy", "src/core/export-html/vendor/*.js", "dist/core/export-html/vendor");
	run(work, "scripts/build-coding-agent-bundle.mjs");
	const { bin, version } = JSON.parse(readFileSync(join(agent, "package.json"), "utf8"));
	return { cli: join(agent, bin.pi), version, upstreamSha };
}
