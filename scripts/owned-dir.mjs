// Output directories that a build may replace: only one that still contains exactly the files an earlier build wrote.
// `owned` is { root, schema, marker, what }: the checkout, the manifest's schema and file name, and the word for messages.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { within } from "./bundle-inputs.mjs";

/** The manifest of a finished directory: `info` and a hash over every other file. */
export function manifestText({ schema, marker, what }, dir, info) {
	const content = { schema, ...info };
	const hash = createHash("sha256").update(JSON.stringify(content));
	function visit(path) {
		const stat = fs.lstatSync(join(dir, path));
		if (stat.isDirectory()) {
			hash.update("dir\0" + path + "\0");
			for (const item of fs.readdirSync(join(dir, path)).sort()) visit(join(path, item));
		} else if (stat.isFile()) {
			hash.update("file\0" + path + "\0" + stat.size + "\0").update(fs.readFileSync(join(dir, path)));
		} else {
			throw new Error(`Unexpected file in ${what}: ${path}`);
		}
	}
	for (const path of fs.readdirSync(dir).sort()) if (path !== marker) visit(path);
	return JSON.stringify({ ...content, sha256: hash.digest("hex") }, null, 2) + "\n";
}

/** null: absent. "": empty. Else the manifest of an unchanged earlier output. Anything else is an error. */
export function outputState(owned, dir, cwd) {
	const { root, schema, marker, what } = owned;
	if (dir === join(root, "out")) throw new Error("Use a subdirectory of out such as --out out/team");
	const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (!stat) return null;
	if (stat.isDirectory() && ![cwd, process.cwd()].some((p) => within(fs.realpathSync(dir), fs.realpathSync(p)))) {
		if (!fs.readdirSync(dir).length) return "";
		const manifest = join(dir, marker);
		if (fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) {
			const text = fs.readFileSync(manifest, "utf8");
			try {
				const { schema: found, sha256: _hash, ...info } = JSON.parse(text) ?? {};
				if (found === schema && text === manifestText(owned, dir, info)) return text;
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error;
			}
		}
	}
	throw new Error(`Refusing to overwrite ${dir}. Use --out with an empty directory or an unchanged pi-scriptc ${what}.`);
}

export function publish(owned, build, dist, out, cwd, initial) {
	const old = join(build, "previous");
	if (outputState(owned, out, cwd) !== initial) throw new Error(`Output changed during the build: ${out}`);
	const replace = initial !== null;
	if (replace) fs.renameSync(out, old);
	try {
		fs.renameSync(dist, out);
	} catch (error) {
		if (replace) fs.renameSync(old, out);
		throw error;
	}
	if (replace) fs.rmSync(old, { recursive: true });
}
