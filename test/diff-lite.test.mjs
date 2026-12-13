// Differential test for diff-lite (overlays/pi/packages/coding-agent/src/pi-scriptc/diff-lite.ts), the native
// profile's stand-in for the npm package `diff` (8.0.4): it re-exports the real package and replaces formatPatch,
// whose `hunk.oldStart -= 1` / `hunk.newStart -= 1` and array branch are scriptc runtime fences that Pi's edit tool
// reaches (deleting the whole content of a file threw natively).
//
//   node --test test/diff-lite.test.mjs
//
// 1. Node: the adapter exports the same names as the package, and formatPatch gives the same text, the same
//    write-back of hunk starts and the same error as the package on hand-built and structuredPatch inputs.
// 2. Native: test/fixtures/diff-lite-native.ts runs 400 seeded file/edit pairs (empty files, single lines, no trailing
//    newline, CRLF, mixed endings, BOM, unicode, whole-content deletion, fuzzy matches, multi-edit, errors) through
//    Pi's edit pipeline (core/tools/edit-diff.ts) and formatPatch over structuredPatch output. It is bundled for Node
//    with "diff" as the adapter and as the real package, and built with scriptc into out/diff-lite/diff-lite-native
//    (skipped when the toolchain is missing). All three outputs must be byte-identical.
// The package does not branch on process.platform, so there is no win32 run.
//
// Needs a staged tree (the entry imports .stage, and the adapter must equal its overlay).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { esbuild } from "../scripts/build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const adapterRel = join("packages", "coding-agent", "src", "pi-scriptc", "diff-lite.ts");
const stagedAdapter = join(root, ".stage", "pi", adapterRel);
const overlayAdapter = join(root, "overlays", "pi", adapterRel);
const nativeEntry = join(root, "test", "fixtures", "diff-lite-native.ts");
const realDiffDir = join(root, "upstream", "pi", "node_modules", "diff");

let work;
let adapter;
let real;

async function bundle(entry, outfile, options = {}) {
	await esbuild.build({
		entryPoints: [entry],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		logLevel: "warning",
		tsconfig: join(root, "tsconfig.json"),
		...options,
	});
	return outfile;
}

before(async () => {
	work = mkdtempSync(join(tmpdir(), "diff-lite-"));
	adapter = await import(pathToFileURL(await bundle(stagedAdapter, join(work, "adapter.mjs"))).href);
	real = await import(pathToFileURL(join(realDiffDir, "libesm", "index.js")).href);
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

function firstDifferences(expected, actual, limit = 10) {
	const out = [];
	const length = Math.max(expected.length, actual.length);
	for (let index = 0; index < length && out.length < limit; index++) {
		if (expected[index] !== actual[index]) {
			out.push(`line ${index + 1}\n  diff:      ${expected[index]?.slice(0, 400)}\n  diff-lite: ${actual[index]?.slice(0, 400)}`);
		}
	}
	return out;
}

test("the staged adapter is the overlay", () => {
	assert.equal(readFileSync(stagedAdapter, "utf8"), readFileSync(overlayAdapter, "utf8"));
});

test("the real package is diff@8.0.4", () => {
	assert.equal(JSON.parse(readFileSync(join(realDiffDir, "package.json"), "utf8")).version, "8.0.4");
});

test("the adapter exports every name of the package, and replaces only formatPatch", () => {
	assert.deepEqual(Object.keys(adapter).sort(), Object.keys(real).sort());
	assert.notEqual(adapter.formatPatch.toString(), real.formatPatch.toString());
	for (const name of ["INCLUDE_HEADERS", "FILE_HEADERS_ONLY", "OMIT_HEADERS"]) {
		assert.deepEqual(adapter[name], real[name], name);
	}
});

function outcome(run) {
	try {
		return `ok ${JSON.stringify(run())}`;
	} catch (error) {
		return `${error.constructor.name}: ${error.message}`;
	}
}

test("formatPatch matches the package: text, hunk starts written back, arrays and the multi-file error", () => {
	const hunks = () => [
		{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 2, lines: ["+a", "+b"] },
		{ oldStart: 5, oldLines: 2, newStart: 7, newLines: 0, lines: ["-c", "-d"] },
		{ oldStart: 9, oldLines: 0, newStart: 9, newLines: 0, lines: [] },
		{ oldStart: 12, oldLines: 1, newStart: 12, newLines: 1, lines: ["-e", "\\ No newline at end of file", "+f"] },
	];
	const patches = () => [
		{ oldFileName: "a", newFileName: "a", oldHeader: undefined, newHeader: undefined, hunks: hunks() },
		{ oldFileName: "a", newFileName: "b", oldHeader: "old\theader", newHeader: "", hunks: hunks() },
		{ oldFileName: "x", newFileName: "x", oldHeader: undefined, newHeader: "h", hunks: [], index: "x" },
		{ oldFileName: undefined, newFileName: undefined, oldHeader: undefined, newHeader: undefined, hunks: [] },
		{ oldFileName: null, newFileName: undefined, oldHeader: undefined, newHeader: undefined, hunks: [] },
	];
	const options = [
		undefined,
		null,
		real.INCLUDE_HEADERS,
		real.FILE_HEADERS_ONLY,
		real.OMIT_HEADERS,
		{ includeIndex: true, includeUnderline: false, includeFileHeaders: false },
		{ includeIndex: false, includeUnderline: true, includeFileHeaders: false },
	];
	let cases = 0;
	for (const option of options) {
		for (let index = 0; index < patches().length; index++) {
			const run = (formatPatch) => {
				const patch = patches()[index];
				const first = formatPatch(patch, option);
				const second = formatPatch(patch, option);
				return [first, second, patch.hunks];
			};
			assert.equal(outcome(() => run(adapter.formatPatch)), outcome(() => run(real.formatPatch)));
			cases++;
		}
		for (const count of [0, 1, 2, 3]) {
			const run = (formatPatch) => {
				const list = patches().slice(0, count);
				return [formatPatch(list, option), list.map((patch) => patch.hunks)];
			};
			assert.equal(outcome(() => run(adapter.formatPatch)), outcome(() => run(real.formatPatch)));
			cases++;
		}
	}
	assert.match(outcome(() => adapter.formatPatch(patches(), real.OMIT_HEADERS)), /^Error: Cannot omit file headers/);
	assert.equal(cases, 63);
});

test("formatPatch over structuredPatch and parsePatch output matches the package", () => {
	const texts = ["", "a", "a\n", "a\nb\n", "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n", "x\r\ny\r\n", "日本\n😀", "a\n\nb\n\n"];
	let cases = 0;
	for (const before of texts) {
		for (const after of texts) {
			for (let context = 0; context <= 4; context++) {
				const patch = () => real.structuredPatch("f", "f", before, after, undefined, undefined, { context });
				for (const option of [undefined, real.FILE_HEADERS_ONLY, real.OMIT_HEADERS]) {
					assert.equal(adapter.formatPatch(patch(), option), real.formatPatch(patch(), option));
					cases++;
				}
				const unified = real.createTwoFilesPatch("f", "g", before, after, "h1", "h2", { context });
				const parsed = () => real.parsePatch(`${unified}${unified}`);
				assert.equal(adapter.formatPatch(parsed()), real.formatPatch(parsed()));
				cases++;
			}
		}
	}
	assert.ok(cases >= 1000, `${cases} cases`);
});

test("native build prints the same digest as Node (adapter and real package)", async (t) => {
	// Bundle the native entry for Node: with tsconfig.json "diff" is the adapter; the alias restores the package.
	const viaAdapter = await bundle(nativeEntry, join(work, "native-adapter.mjs"));
	const viaReal = await bundle(nativeEntry, join(work, "native-real.mjs"), { alias: { diff: realDiffDir } });
	assert.ok(readFileSync(viaAdapter, "utf8").includes("formatSinglePatch"), "tsconfig.json maps diff to the adapter");
	assert.ok(!readFileSync(viaReal, "utf8").includes("formatSinglePatch"), "the real bundle uses the package");
	const nodeAdapter = execFileSync(process.execPath, [viaAdapter], { encoding: "utf8", maxBuffer: 64 << 20 });
	const nodeReal = execFileSync(process.execPath, [viaReal], { encoding: "utf8", maxBuffer: 64 << 20 });
	const nodeDifferences = firstDifferences(nodeReal.split("\n"), nodeAdapter.split("\n"));
	assert.deepEqual(nodeDifferences, [], nodeDifferences.join("\n"));
	assert.equal(nodeAdapter, nodeReal);

	// Corpus size and shape: 400 edit cases, at least 200 that succeed, whole-content deletions whose patch has a
	// hunk with 0 new lines (the fence the adapter removes), and zero-context hunks with 0 old lines.
	const lines = nodeReal.split("\n");
	const edits = lines.filter((line) => line.startsWith("E"));
	assert.equal(edits.length, 400);
	assert.ok(edits.filter((line) => line.includes(" => ok ")).length >= 200);
	assert.ok(edits.filter((line) => / \+\d+,0 @@/.test(line)).length >= 20, "edit patches with 0 new lines");
	assert.ok(lines.filter((line) => /^[FX].*@@ -\d+,0 /.test(line)).length >= 20, "formatPatch hunks with 0 old lines");
	assert.ok(edits.some((line) => line.includes("\\r\\n")), "CRLF content");
	assert.ok(edits.some((line) => line.includes("\\ufeff") || line.includes("﻿")), "BOM content");
	for (const kind of ["delete-all", "replace-all", "insert-at-start", "append-at-end", "delete-lines", "two-edits", "fuzzy", "crlf-old-text", "errors"]) {
		assert.match(lines.at(-2), new RegExp(` ${kind}=\\d+`), kind);
	}

	const bin = join(root, "toolchain", "node_modules", ".bin", process.platform === "win32" ? "scriptc.cmd" : "scriptc");
	if (!existsSync(bin)) {
		t.skip("scriptc toolchain not installed");
		return;
	}
	// CI sets this where the native build is known not to work (see docs/scriptc-findings.md, Windows), so the skip
	// and its reason show in the report instead of a failure hiding the Node results.
	if (process.env.PI_SCRIPTC_SKIP_NATIVE) {
		t.skip(`native build skipped: ${process.env.PI_SCRIPTC_SKIP_NATIVE}`);
		return;
	}
	const outDir = join(root, "out", "diff-lite");
	mkdirSync(outDir, { recursive: true });
	const exe = join(outDir, process.platform === "win32" ? "diff-lite-native.exe" : "diff-lite-native");
	execFileSync(bin, ["build", nativeEntry, "-o", exe], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, PATH: `${dirname(bin)}${delimiter}${process.env.PATH}` },
		shell: process.platform === "win32",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const native = execFileSync(exe, [], { encoding: "utf8", maxBuffer: 64 << 20 });
	const differences = firstDifferences(nodeAdapter.split("\n"), native.split("\n"));
	assert.deepEqual(differences, [], differences.join("\n"));
	assert.equal(native, nodeAdapter);
});
