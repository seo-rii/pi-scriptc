// Both CLI entry points accept the same compiled extensions and worker-only flags.
import type { ExtensionFactory } from "pi-src/coding-agent/src/core/extensions/types.ts";

export function fail(message: string): never {
	process.stderr.write(`Error: ${message}\n`);
	process.exit(1);
}

interface WorkerFlags {
	nodeTui: boolean;
	staticExtensions: string | undefined;
	runManifest: string | undefined;
	piArgs: string[];
}

export function takeWorkerFlags(args: string[]): WorkerFlags {
	const piArgs: string[] = [];
	let nodeTui = false;
	let staticExtensions: string | undefined;
	let runManifest: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			piArgs.push(...args.slice(i));
			break;
		}
		if (arg === "--node-tui") {
			nodeTui = true;
			continue;
		}
		if (arg === "--static-extensions" || arg === "--run-manifest") {
			const value = args[i + 1];
			if (value === undefined) fail(`${arg} requires a value`);
			if (arg === "--static-extensions") staticExtensions = value;
			else runManifest = value;
			i++;
			continue;
		}
		piArgs.push(arg);
	}
	return { nodeTui, staticExtensions, runManifest, piArgs };
}

export interface StaticExtension {
	name: string;
	factory: ExtensionFactory;
}

export function selectStaticExtensions(available: StaticExtension[], spec: string): StaticExtension[] {
	if (spec === "none" || spec === "") return [];
	if (spec === "all") return [...available];
	const selected: StaticExtension[] = [];
	for (const name of spec.split(",")) {
		const trimmed = name.trim();
		const found = available.find((extension) => extension.name === trimmed);
		if (!found) fail(`Unknown static extension "${trimmed}" (available: ${available.map((e) => e.name).join(", ")})`);
		selected.push(found);
	}
	return selected;
}
