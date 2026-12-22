// Rebuilding requires the checkout and its build toolchain. Never look for a
// build script in the directory where a user happened to run the worker.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { artifactDir } from "./package-dir.ts";
import { HAS_NODE_HOSTS } from "./variant.ts";

export function runBundle(args: string[]): void {
	if (!HAS_NODE_HOSTS) {
		console.error("This build does not start Node. Run npm run bundle in the pi-scriptc checkout.");
		process.exit(1);
	}
	const root = process.env.PI_SCRIPTC_ROOT || resolve(artifactDir, "../..");
	const script = join(root, "scripts", "bundle.mjs");
	if (!existsSync(script) || !existsSync(join(root, "src", "worker", "cli.ts")) ||
		!existsSync(join(root, "extensions", "static.json"))) {
		console.error("Usage: pi-native bundle <name|path>... [-o DIR]");
		console.error("Building needs the pi-scriptc checkout. Set PI_SCRIPTC_ROOT to its path or run npm run bundle there.");
		process.exit(1);
	}
	const pinned = join(root, "toolchain", "node_modules", "node", "bin", process.platform === "win32" ? "node.exe" : "node");
	const node = process.env.PI_SCRIPTC_NODE || (existsSync(pinned) ? pinned : "node");
	const result = spawnSync(node, [script, ...args], { stdio: ["inherit", "inherit", "inherit"], encoding: "utf8" });
	if (result.error) {
		console.error("Cannot start the Node build tool: " + result.error.message);
		process.exit(1);
	}
	process.exit(result.status ?? 1);
}
