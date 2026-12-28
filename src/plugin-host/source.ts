/** What scripts/plugin-analysis.mjs puts into a plugin's source before it is compiled. */
import * as path from "node:path";
import { pathToFileURL } from "node:url";

/** A JSON value as `unknown`, from where a cast converts it to a record of the declared type. */
export function untyped(value: unknown): unknown {
	return value;
}

/** import.meta of a plugin: its JavaScript file, which is next to the executable that runs in its place. */
export function pluginModule(entry: string): { url: string; dirname: string; filename: string } {
	const dirname = path.dirname(process.execPath);
	const filename = path.join(dirname, entry);
	return { url: pathToFileURL(filename).href, dirname, filename };
}
