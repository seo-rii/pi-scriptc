/**
 * The artifact of `pi-native plugin build` (docs/native-plugins.md), as the worker reads it.
 *
 * It is an ordinary Pi package: package.json names one JavaScript entry per extension, so discovery, settings and `-e`
 * find it without knowing about native code, and stock Pi can run it. pi-plugin.json next to the entries says which
 * executable serves them, and what each extension registered and reads, so the worker can register an extension before
 * its process runs.
 *
 * Compiled by scriptc: the same restricted style as ext-sidecar.ts.
 */

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { VERSION } from "../config.ts";
import { EXT_HOST_PROTOCOL, type ExtensionDescriptor, isRecord, readString } from "./ext-host-protocol.ts";

export const PLUGIN_MANIFEST = "pi-plugin.json";
export const PLUGIN_SCHEMA = "pi-scriptc/plugin@1";

/** Written by scripts/plugin.mjs, which checks the same members. */
export interface PluginManifest {
	schema: string;
	protocol: string;
	/** The Pi version whose extension types the executable was compiled against. */
	pi: string;
	/** `<platform>-<arch>` of the executable. Absent for a plugin that runs in the Node host. */
	target?: string;
	/** File name of the executable. Absent for a plugin that runs in the Node host. */
	executable?: string;
	plugins: PluginEntry[];
}

export interface PluginEntry {
	/** File name of the extension's JavaScript, which package.json lists. */
	entry: string;
	/** `lazy`: register from `descriptor` and start the process with the first call. `eager`: start it to load. */
	start: string;
	/** What the extension registered when it was built. Its `ext` and handler ids are placeholders. */
	descriptor: ExtensionDescriptor;
	/** pi.events channels it subscribed to while loading. */
	channels: string[];
	/** The CtxSnapshot fields its source reads. Absent: the source does not tell, so its calls carry all of them. */
	context?: string[];
}

export interface FoundPlugin {
	/** Undefined: run the JavaScript in the Node host. */
	executable: string | undefined;
	plugin: PluginEntry | undefined;
	/** Why an executable that is there cannot be used. */
	problem: string | undefined;
}

const NOT_A_PLUGIN: FoundPlugin = { executable: undefined, plugin: undefined, problem: undefined };

function readManifest(file: string): PluginManifest {
	const value: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!isRecord(value) || !Array.isArray(value.plugins)) throw new Error("not a plugin manifest");
	const schema = readString(value, "schema");
	if (schema !== PLUGIN_SCHEMA) throw new Error(`unknown schema ${String(schema)}`);
	return value as unknown as PluginManifest;
}

/** What pi-plugin.json says about an extension file. A file without a manifest beside it is not a plugin. */
export function findNativePlugin(modulePath: string): FoundPlugin {
	const dir = path.dirname(modulePath);
	const file = path.join(dir, PLUGIN_MANIFEST);
	if (!existsSync(file)) return NOT_A_PLUGIN;
	let manifest: PluginManifest;
	try {
		manifest = readManifest(file);
	} catch (error) {
		return {
			executable: undefined,
			plugin: undefined,
			problem: `${file}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const name = path.basename(modulePath);
	const plugin = manifest.plugins.find((item) => item.entry === name);
	if (!plugin) return NOT_A_PLUGIN;
	const target = `${process.platform}-${process.arch}`;
	let problem: string | undefined;
	if (manifest.protocol !== EXT_HOST_PROTOCOL) problem = `it speaks ${manifest.protocol}, this pi speaks ${EXT_HOST_PROTOCOL}`;
	else if (manifest.pi !== VERSION) problem = `it was built for Pi ${manifest.pi}, this is Pi ${VERSION}`;
	else if (manifest.target !== undefined && manifest.target !== target) problem = `it was built for ${manifest.target}, this is ${target}`;
	else if (manifest.executable !== undefined && !existsSync(path.join(dir, manifest.executable))) problem = `${manifest.executable} is missing`;
	if (problem !== undefined) return { executable: undefined, plugin: undefined, problem: `${dir}: ${problem}` };
	return {
		executable: manifest.executable === undefined ? undefined : path.join(dir, manifest.executable),
		plugin,
		problem: undefined,
	};
}
