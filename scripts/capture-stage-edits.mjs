#!/usr/bin/env node
// Turn edits made directly in the staged tree into repository changes.
//
//   node scripts/capture-stage-edits.mjs snapshot          copy .stage/pi to .stage/pi.base (before editing)
//   node scripts/capture-stage-edits.mjs status            list files that differ from the snapshot
//   node scripts/capture-stage-edits.mjs write <NNNN> <name> [--package <pkg>]... [--path <prefix>]...
//        write the differences as patches/pi/<NNNN>-<name>.patch (only files under the given packages or path
//        prefixes, relative to the staged tree, if any are given);
//        files that come from overlays/pi are copied back to the overlay instead of being patched.
//
// Patches are written relative to the staged tree (a/packages/..., b/packages/...), like the existing ones, and
// apply after every earlier patch: create them in order and restage (node scripts/stage.mjs) to check.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stage = path.join(root, ".stage", "pi");
const base = path.join(root, ".stage", "pi.base");
const overlays = path.join(root, "overlays", "pi");
const [command, ...args] = process.argv.slice(2);

function walk(dir, rel = "") {
	const out = [];
	for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
		if (entry.name === "node_modules") continue;
		const child = path.join(rel, entry.name);
		if (entry.isDirectory()) out.push(...walk(dir, child));
		else if (entry.isFile()) out.push(child.split(path.sep).join("/"));
	}
	return out;
}

function changedFiles() {
	const files = new Set([...walk(stage), ...walk(base)]);
	const changed = [];
	for (const file of [...files].sort()) {
		const a = path.join(base, file);
		const b = path.join(stage, file);
		const aText = fs.existsSync(a) ? fs.readFileSync(a, "utf8") : null;
		const bText = fs.existsSync(b) ? fs.readFileSync(b, "utf8") : null;
		if (aText !== bText) changed.push({ file, added: aText === null, removed: bText === null });
	}
	return changed;
}

if (command === "snapshot") {
	fs.rmSync(base, { recursive: true, force: true });
	fs.cpSync(stage, base, { recursive: true, filter: (p) => !p.split(path.sep).includes("node_modules") });
	console.log(`snapshot: ${base}`);
} else if (command === "status") {
	for (const change of changedFiles()) console.log(`${change.added ? "A" : change.removed ? "D" : "M"} ${change.file}`);
} else if (command === "write") {
	const [number, name] = args;
	if (!/^\d{4}$/.test(number ?? "") || !name) throw new Error("usage: write <NNNN> <name> [--package <pkg>]... [--path <prefix>]...");
	const prefixes = [];
	for (let i = 2; i < args.length; i++) {
		if (args[i] === "--package") prefixes.push(`packages/${args[++i]}/`);
		else if (args[i] === "--path") prefixes.push(args[++i]);
		else throw new Error(`unknown option: ${args[i]}`);
	}
	const selected = changedFiles().filter(
		(change) => prefixes.length === 0 || prefixes.some((prefix) => change.file.startsWith(prefix)),
	);
	let patch = "";
	for (const change of selected) {
		if (fs.existsSync(path.join(overlays, change.file))) {
			fs.copyFileSync(path.join(stage, change.file), path.join(overlays, change.file));
			console.log(`overlay updated: overlays/pi/${change.file}`);
			continue;
		}
		const a = change.added ? "/dev/null" : path.join(base, change.file);
		const b = change.removed ? "/dev/null" : path.join(stage, change.file);
		const diff = spawnSync("diff", ["-u", "--label", change.added ? "/dev/null" : `a/${change.file}`, "--label", change.removed ? "/dev/null" : `b/${change.file}`, a, b], {
			encoding: "utf8",
		});
		if (diff.status !== 1) throw new Error(`diff failed for ${change.file}: ${diff.stderr}`);
		patch += `diff -u a/${change.file} b/${change.file}\n${diff.stdout}`;
		console.log(`patched: ${change.file}`);
	}
	if (patch) {
		const out = path.join(root, "patches", "pi", `${number}-${name}.patch`);
		fs.writeFileSync(out, patch);
		console.log(`wrote ${path.relative(root, out)}`);
	}
} else {
	console.error("usage: capture-stage-edits.mjs snapshot | status | write <NNNN> <name> [--package <pkg>]... [--path <prefix>]...");
	process.exit(2);
}
