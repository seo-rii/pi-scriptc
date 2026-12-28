// Resolve explicit bundle inputs without importing any extension code.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

function readManifest(file) {
	try {
		const data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
		if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("expected a JSON object");
		return data;
	} catch (error) {
		throw new Error(`Invalid manifest ${file}: ${error.message}`);
	}
}

function isExtensionFile(path) {
	return /\.m?[tj]s$/.test(path) && !/\.d\.m?ts$/.test(path);
}

// Like Pi's extensions/ layout, only look one level deep. A nested package
// can declare more entries, but a directory of helpers is not an extension.
function discover(dir, parents) {
	const files = [];
	for (const name of readdirSync(dir).sort()) {
		if (name.startsWith(".") || name === "node_modules") continue;
		const child = join(dir, name);
		const stat = statSync(child, { throwIfNoEntry: false });
		if (stat?.isDirectory() || (stat?.isFile() && isExtensionFile(name))) {
			files.push(...entryPoints(child, parents, "child"));
		}
	}
	if (!files.length) throw new Error("No extension entry points in " + dir);
	return files;
}

function entryPoints(input, parents = [], origin = "argument") {
	const stat = statSync(input, { throwIfNoEntry: false });
	if (!stat) throw new Error(`Extension not found: ${input}`);
	const path = realpathSync(input);
	if (!stat.isDirectory()) {
		if (!stat.isFile() || !isExtensionFile(path)) {
			throw new Error(`Expected a .ts, .js, .mts or .mjs extension entry point: ${path}`);
		}
		// TypeScript can silently substitute an adjacent .ts for an explicit .js import.
		const alternatives = path.endsWith(".js") ? [".ts", ".tsx"] : path.endsWith(".mjs") ? [".mts"] : [];
		for (const suffix of alternatives) {
			const source = path.slice(0, -extname(path).length) + suffix;
			if (existsSync(source)) throw new Error(`Ambiguous entry ${path}. Specify ${source} or move the JS build to a separate directory.`);
		}
		return [path];
	}

	if (parents.includes(path)) throw new Error(`Recursive extension directory: ${path}`);
	const next = [...parents, path];
	const manifest = join(path, "package.json");
	const pkg = existsSync(manifest) ? readManifest(manifest) : undefined;
	const entries = pkg?.pi?.extensions;
	if (entries !== undefined) {
		if (!Array.isArray(entries) || !entries.length || entries.some((e) => typeof e !== "string" || !e.trim())) {
			throw new Error(`Expected a non-empty pi.extensions array of paths in ${manifest}`);
		}
		return entries.flatMap((entry) => entryPoints(resolve(path, entry), next, "manifest"));
	}
	for (const index of ["index.ts", "index.js"]) {
		const file = join(path, index);
		if (existsSync(file)) return entryPoints(file, next);
	}
	if (origin === "child") return [];
	if (origin === "manifest" || basename(input) === "extensions") return discover(path, next);
	const dir = join(path, "extensions");
	if (pkg && pkg.pi === undefined && statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
		return entryPoints(dir, next, "manifest");
	}
	throw new Error(`No pi.extensions, index.ts or index.js in ${path}`);
}

function inferredName(file) {
	const stem = basename(file, extname(file));
	const base = stem === "index" ? basename(dirname(file)) : stem;
	return base.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/[ _.]+/g, "-").toLowerCase();
}

/** Resolve stock names and [name=]path arguments in their original order. */
export function resolveExtensions(specs, { cwd, root }) {
	if (!specs.length) throw new Error("Specify at least one extension name or path");
	const extensions = join(root, "extensions");
	const stock = readManifest(join(extensions, "static.json")).extensions;
	const staged = join(root, ".stage/pi/packages");
	const packages = existsSync(staged) ? staged : join(root, "upstream/pi/packages");
	const names = new Set();
	const files = new Set();
	const result = [];
	for (const spec of specs) {
		// An '=' inside a path (e.g. ./dir=x/file.ts) is literal.
		const match = /^([^=/\\]*)=(.*)$/s.exec(spec);
		const alias = match?.[1];
		const source = match?.[2] ?? spec;
		if (!source.trim()) throw new Error(`Missing extension path: ${spec}`);
		const builtIn = stock.find((entry) => entry.name === source);
		let input = resolve(cwd, source);
		if (builtIn) {
			input = builtIn.path.startsWith("pi-src/")
				? resolve(packages, builtIn.path.slice("pi-src/".length))
				: resolve(extensions, builtIn.path);
		}
		const paths = entryPoints(input);
		if (alias !== undefined && paths.length !== 1) throw new Error(`A name must refer to one extension: ${spec}`);
		for (const path of paths) {
			const name = alias ?? builtIn?.name ?? inferredName(path);
			if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name === "all" || name === "none") {
				throw new Error(`Invalid or reserved extension name "${name}" for ${path}. Use name=path with a lowercase name.`);
			}
			if (files.has(path)) throw new Error(`Duplicate extension file: ${path}`);
			if (names.has(name)) throw new Error(`Duplicate extension name "${name}". Use name=path to disambiguate.`);
			names.add(name);
			files.add(path);
			result.push({ name, path });
		}
	}
	return result;
}

export function within(dir, path) {
	const rel = relative(dir, path);
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

// Use the checkout's tsconfig and installed Pi modules even for a loose external .ts file.
// Preserve the enclosing package so relative imports between its subdirectories keep working.
export function importPath(root, work, file, links) {
	let target = file;
	if (!within(root, file)) {
		let base = dirname(file);
		for (let dir = base; dir !== dirname(dir); dir = dirname(dir)) {
			if (existsSync(join(dir, "package.json"))) {
				base = dir;
				break;
			}
		}
		// Entries from one package must import shared modules through the same path.
		if (!links.has(base)) {
			const link = join(work, "plugin-" + links.size);
			symlinkSync(base, link, process.platform === "win32" ? "junction" : "dir");
			links.set(base, link);
		}
		target = join(links.get(base), relative(base, file));
	}
	const specifier = relative(work, target).split(sep).join("/");
	return specifier.startsWith("../") ? specifier : "./" + specifier;
}

/** The packages Pi provides to an extension, which its own package need not install, with where the checkout has them. */
export function piModulePaths(root) {
	const source = readFileSync(join(root, ".stage/pi/packages/coding-agent/src/core/extensions/virtual-modules.ts"), "utf8");
	const names = [...source.matchAll(/^\s*"?([@\w/-]+)"?: bundled/gm)].map((match) => match[1]);
	if (!names.includes("typebox")) throw new Error("Pi's list of provided modules has changed: update piModulePaths");
	return names.map((name) => [name, name.replace(/^@sinclair\//, "")]).map(([name, installed]) => [name, `./node_modules/${installed}`]);
}
