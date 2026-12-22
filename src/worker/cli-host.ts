import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fail } from "./flags.ts";
import { artifactDir } from "./package-dir.ts";
import { HAS_NODE_HOSTS } from "./variant.ts";

// Run pinned Pi in the foreground. Inheriting the terminal preserves raw input,
// prompt masking, window size and colors. Resolve executable code relative to the
// worker, independent of overrides for project, agent and documentation paths.
export function runCliHost(args: string[]): never {
	if (!HAS_NODE_HOSTS) {
		fail(
			"This build does not include the Node CLI for auth, --list-models, --node-tui and saved OAuth accounts. " +
			"Select a model with an API key, or use the standard pi-native build.",
		);
	}
	const entry = join(artifactDir, "pi-package", "dist", "pi-cli-host.mjs");
	if (!existsSync(entry)) fail("Missing Pi CLI host. Copy the matching pi-package directory next to the worker.");
	const node = process.env.PI_SCRIPTC_NODE || (process.env.PI_SCRIPTC_NATIVE === "1" ? "node" : process.execPath);
	const env: NodeJS.ProcessEnv =
		process.env.NODE_COMPILE_CACHE === undefined && process.env.NODE_DISABLE_COMPILE_CACHE !== "1"
			? { ...process.env, NODE_COMPILE_CACHE: join(tmpdir(), "node-compile-cache") }
			: process.env;
	const result = spawnSync(node, [entry, ...args], { env, stdio: ["inherit", "inherit", "inherit"], encoding: "utf8" });
	if (result.error) fail("Cannot start the Pi CLI host. Install Node 22.19+ or set PI_SCRIPTC_NODE to its executable.");
	process.exit(result.status ?? 1);
}
