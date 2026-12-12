// Native check for diff-lite (overlays/pi/packages/coding-agent/src/pi-scriptc/diff-lite.ts). Runs a seeded corpus of
// file/edit pairs through Pi's edit pipeline exactly as core/tools/edit.ts does (splitBom, normalizeToLF,
// applyEditsToNormalizedContent, generateEditDiff, applyReplacementsToOriginal) plus generateDiffString, and calls
// formatPatch directly on structuredPatch results (context 0..4, every header option, arrays, headers, the
// multi-file error, and the hunk starts formatPatch writes back). One line per case.
//
// In the native profile (tsconfig.json paths) "diff" is the adapter; test/diff-lite.test.mjs bundles this entry for
// Node with the adapter and with the real package, builds it with scriptc, and compares all three outputs byte for byte.
//
//   export PATH="$PWD/toolchain/node_modules/.bin:$PATH"
//   scriptc build test/fixtures/diff-lite-native.ts -o out/diff-lite/diff-lite-native
import * as Diff from "diff";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	type Edit,
	generateDiffString,
	generateEditDiff,
	normalizeToLF,
} from "../../.stage/pi/packages/coding-agent/src/core/tools/edit-diff.ts";
import { splitBom } from "../../.stage/pi/packages/coding-agent/src/utils/text.ts";

// mulberry32: a small deterministic PRNG (same sequence under Node and natively).
let seed = 0x5eed1234;
function random(): number {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = seed;
	t = Math.imul(t ^ (t >>> 15), t | 1);
	t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function int(n: number): number {
	return Math.floor(random() * n);
}
function pick(items: readonly string[]): string {
	return items[int(items.length)];
}

const VOCABULARY: readonly string[] = [
	"",
	"a",
	"b",
	"foo bar",
	"  indented line",
	"\ttabbed\tline",
	"const x = 1;",
	"function f() {",
	"}",
	"return value;",
	"héllo wörld",
	"日本語のテキスト",
	"emoji 😀 and 👍🏽 line",
	"trailing spaces   ",
	"“smart” quotes — dash",
	"it’s a nbsp here",
	"# heading",
	"- list item",
	"x".repeat(90),
	"duplicate",
	"duplicate",
];

function makeLines(count: number): string[] {
	const lines: string[] = [];
	for (let i = 0; i < count; i++) {
		// Mostly unique lines so edits can be matched; some vocabulary lines repeat on purpose.
		lines.push(random() < 0.6 ? `${pick(VOCABULARY)} ${i}` : pick(VOCABULARY));
	}
	return lines;
}

function lineCount(): number {
	const r = random();
	if (r < 0.1) return 0;
	if (r < 0.3) return 1;
	if (r < 0.8) return 2 + int(12);
	return 40 + int(120);
}

interface Case {
	name: string;
	content: string;
	edits: Edit[];
}

/** Content as written on disk: LF, CRLF, mixed or lone CR line endings, an optional BOM and trailing newline. */
function render(lines: readonly string[], trailing: boolean): string {
	const style = int(10);
	let out = "";
	for (let i = 0; i < lines.length; i++) {
		out += lines[i];
		const last = i === lines.length - 1;
		if (last && !trailing) break;
		if (style < 6) out += "\n";
		else if (style < 9) out += "\r\n";
		else out += random() < 0.5 ? "\r\n" : "\n";
	}
	return (random() < 0.08 ? "﻿" : "") + out;
}

function newText(min: number, max: number, withTrailing: boolean): string {
	const count = min + int(max - min + 1);
	const lines = makeLines(count).map((line: string): string => `new ${line}`);
	if (lines.length === 0) return "";
	return lines.join("\n") + (withTrailing ? "\n" : "");
}

/** Text of lines [start, end) of LF-normalized content, with the line break after each line that has one. */
function sliceLines(normalized: string, start: number, end: number): string {
	const parts = normalized.split("\n");
	const out: string[] = [];
	for (let i = start; i < end && i < parts.length; i++) {
		out.push(i < parts.length - 1 ? `${parts[i]}\n` : parts[i]);
	}
	return out.join("");
}

function makeCase(index: number): Case {
	const lines = makeLines(lineCount());
	const trailing = random() < 0.7;
	const content = render(lines, trailing);
	const normalized = normalizeToLF(splitBom(content).text);
	const total = normalized.length === 0 ? 0 : normalized.split("\n").length - (normalized.endsWith("\n") ? 1 : 0);
	const kind = int(14);
	const edits: Edit[] = [];
	let name = "";
	if (total === 0 || kind === 0) {
		name = "delete-all";
		edits.push({ oldText: normalized.length === 0 ? "x" : normalized, newText: "" });
	} else if (kind === 1) {
		name = "replace-all";
		edits.push({ oldText: normalized, newText: newText(0, 5, random() < 0.5) });
	} else if (kind === 2) {
		name = "insert-at-start";
		const first = sliceLines(normalized, 0, 1);
		edits.push({ oldText: first, newText: newText(1, 4, true) + first });
	} else if (kind === 3) {
		name = "append-at-end";
		const last = sliceLines(normalized, total - 1, total);
		edits.push({ oldText: last, newText: `${last}${last.endsWith("\n") ? "" : "\n"}${newText(1, 3, random() < 0.5)}` });
	} else if (kind === 4 || kind === 5) {
		name = "delete-lines";
		const start = int(total);
		const end = Math.min(total, start + 1 + int(4));
		edits.push({ oldText: sliceLines(normalized, start, end), newText: "" });
	} else if (kind === 6) {
		name = "delete-last-line";
		edits.push({ oldText: sliceLines(normalized, total - 1, total), newText: "" });
	} else if (kind === 7) {
		name = "in-line";
		const line = sliceLines(normalized, int(total), total).split("\n")[0];
		const from = int(Math.max(1, line.length));
		const to = Math.min(line.length, from + 1 + int(6));
		edits.push({ oldText: line.length === 0 ? "\n" : line.slice(from, to) || line, newText: pick(VOCABULARY) });
	} else if (kind === 8 && total >= 4) {
		name = "two-edits";
		const a = int(Math.floor(total / 2));
		const b = Math.floor(total / 2) + int(Math.ceil(total / 2));
		edits.push({ oldText: sliceLines(normalized, b, b + 1), newText: newText(0, 2, true) });
		edits.push({ oldText: sliceLines(normalized, a, a + 1), newText: newText(0, 2, true) });
	} else if (kind === 9) {
		name = "crlf-old-text";
		const start = int(total);
		const old = sliceLines(normalized, start, Math.min(total, start + 2));
		edits.push({ oldText: old.replaceAll("\n", "\r\n"), newText: newText(0, 3, true).replaceAll("\n", "\r\n") });
	} else if (kind === 10) {
		name = "fuzzy";
		const start = int(total);
		const old = sliceLines(normalized, start, Math.min(total, start + 3))
			.replace(/[“”]/g, '"')
			.replace(/—/g, "-")
			.replace(/’/g, "'")
			.replace(/ /g, " ")
			.replace(/ +\n/g, "\n");
		edits.push({ oldText: old, newText: newText(0, 3, old.endsWith("\n")) });
	} else if (kind === 11) {
		name = "errors";
		const which = int(3);
		if (which === 0) edits.push({ oldText: "", newText: "x" });
		else if (which === 1) edits.push({ oldText: "\u0000not present\u0000", newText: "x" });
		else edits.push({ oldText: "duplicate", newText: "once" });
	} else {
		name = "replace-lines";
		const start = int(total);
		const end = Math.min(total, start + 1 + int(6));
		const old = sliceLines(normalized, start, end);
		edits.push({ oldText: old, newText: newText(0, 6, old.endsWith("\n")) });
	}
	return { name: `${index} ${name} lines=${total}`, content, edits };
}

function quote(value: string): string {
	return JSON.stringify(value);
}

function runEdit(testCase: Case): string {
	try {
		const { bom, text: content } = splitBom(testCase.content);
		const normalizedContent = normalizeToLF(content);
		const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(
			normalizedContent,
			testCase.edits,
			"dir/file.txt",
		);
		const editDiff = generateEditDiff("dir/file.txt", baseContent, newContent, replacements);
		const finalContent =
			bom + (content === normalizedContent ? newContent : applyReplacementsToOriginal(content, replacements));
		const whole = generateDiffString(baseContent, newContent);
		return [
			"ok",
			quote(editDiff.diff),
			quote(editDiff.patch),
			String(editDiff.firstChangedLine),
			quote(finalContent),
			quote(whole.diff),
			String(whole.firstChangedLine),
		].join(" ");
	} catch (error) {
		return `error ${error instanceof Error ? error.message : String(error)}`;
	}
}

function hunkStarts(patch: Diff.StructuredPatch): string {
	return patch.hunks.map((hunk: Diff.StructuredPatchHunk): string => `${hunk.oldStart}/${hunk.newStart}`).join(",");
}

const HEADER_OPTIONS: readonly (Diff.HeaderOptions | undefined)[] = [
	undefined,
	Diff.INCLUDE_HEADERS,
	Diff.FILE_HEADERS_ONLY,
	Diff.OMIT_HEADERS,
	{ includeIndex: true, includeUnderline: false, includeFileHeaders: false },
];

function formatOutcome(patch: Diff.StructuredPatch | Diff.StructuredPatch[], options: Diff.HeaderOptions | undefined): string {
	try {
		return quote(Diff.formatPatch(patch, options));
	} catch (error) {
		return `error ${error instanceof Error ? error.message : String(error)}`;
	}
}

/** formatPatch on structuredPatch output: zero-context hunks, headers, arrays, and the starts it writes back. */
function runFormat(index: number, before: string, after: string): string[] {
	const out: string[] = [];
	const context = index % 5;
	const sameName = index % 3 !== 0;
	const oldHeader = index % 4 === 0 ? "2026-01-01 old" : undefined;
	const newHeader = index % 4 === 0 ? "2026-01-02 new" : undefined;
	const make = (): Diff.StructuredPatch =>
		Diff.structuredPatch("a.txt", sameName ? "a.txt" : "b.txt", before, after, oldHeader, newHeader, { context });
	const optionIndex = index % HEADER_OPTIONS.length;
	const options = HEADER_OPTIONS[optionIndex];
	const single = make();
	out.push(`F${index} c${context} h${optionIndex} single ${formatOutcome(single, options)} starts ${hunkStarts(single)}`);
	// Formatting the same object again sees the starts the first call wrote back.
	out.push(`F${index} again ${formatOutcome(single, options)} starts ${hunkStarts(single)}`);
	const pair = [make(), make()];
	out.push(`F${index} array ${formatOutcome(pair, options)} starts ${hunkStarts(pair[0])};${hunkStarts(pair[1])}`);
	const one = [make()];
	out.push(`F${index} array1 ${formatOutcome(one, options)}`);
	out.push(`F${index} empty ${formatOutcome([], options)}`);
	return out;
}

const CASES = 400;
const lines: string[] = [];
const counts = new Map<string, number>();
for (let i = 0; i < CASES; i++) {
	const testCase = makeCase(i);
	const kind = testCase.name.split(" ")[1];
	counts.set(kind, (counts.get(kind) ?? 0) + 1);
	const result = runEdit(testCase);
	lines.push(`E${testCase.name} ${quote(testCase.content)} ${quote(JSON.stringify(testCase.edits))} => ${result}`);
	if (result.startsWith("ok ")) {
		const { text } = splitBom(testCase.content);
		const before = normalizeToLF(text);
		const { newContent } = applyEditsToNormalizedContent(before, testCase.edits, "x");
		for (const line of runFormat(i, before, newContent)) lines.push(line);
	}
}
// Hand-written edge cases: empty sides on either end, single lines without a trailing newline.
const EDGE: readonly (readonly [string, string])[] = [
	["", ""],
	["", "a"],
	["", "a\n"],
	["a", ""],
	["a\n", ""],
	["a", "b"],
	["a\n", "a"],
	["a", "a\n"],
	["a\nb\nc\n", "a\nc\n"],
	["a\nb\nc\n", "b\n"],
	["x\n", "x\ny\n"],
	["x\ny\n", "y\n"],
	["日本\n", "日本\n😀\n"],
];
for (let i = 0; i < EDGE.length; i++) {
	for (let context = 0; context <= 4; context++) {
		for (let option = 0; option < HEADER_OPTIONS.length; option++) {
			// Typed once: natively, each conversion of the untyped structuredPatch result to StructuredPatch is a copy
			// (SC6001), and the starts formatPatch writes back must land in the object hunkStarts reads.
			const patch: Diff.StructuredPatch = Diff.structuredPatch("e.txt", "e.txt", EDGE[i][0], EDGE[i][1], undefined, undefined, {
				context,
			});
			lines.push(`X${i} c${context} h${option} ${formatOutcome(patch, HEADER_OPTIONS[option])} starts ${hunkStarts(patch)}`);
		}
	}
}
const kinds = [...counts.keys()].sort();
lines.push(`KINDS ${kinds.map((kind: string): string => `${kind}=${counts.get(kind)}`).join(" ")}`);
process.stdout.write(`${lines.join("\n")}\n`);
