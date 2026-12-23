// The native build succeeds when scriptc cannot compile a statement. It leaves a fence that throws when the
// statement runs. Compare the fences in the worker's build log with the reviewed list. A new one fails this test.
//
//   node scripts/build-worker.mjs && node --test test/native-fences.test.mjs
//
// Before adding a fence here, show that Pi never runs the statement. Otherwise change the source (patches/) or
// use an adapter. A fence in marked's link() once made the terminal exit on the first link in an answer.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { binaries, root } from "./conformance/harness.mjs";

// test/yaml-minimatch-native.test.mjs shows that Pi reaches neither statement.
const REVIEWED = [
	"minimatch/dist/esm/index.js:205 SC1090",
	"yaml/dist/doc/Document.js:276 SC1090",
];

/** Fences as "<package path or repository path>:<line> <code>", from every compilation in the log. */
function fences(log) {
	const found = new Set();
	const sections = log.matchAll(/^.*?\b(\d+) statements? defers? to run time:.*\n((?:[ \t]+\S.*\n)*)/gm);
	for (const [, count, body] of sections) {
		const lines = body.trimEnd().split("\n");
		assert.equal(lines.length, Number(count), "every deferred statement has its own line");
		for (const line of lines) {
			const [, file, row, code] = /^\s+(.+?):(\d+):\d+: (SC\d+):/.exec(line) ?? assert.fail(`cannot parse: ${line}`);
			const path = file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
			found.add(`${path.replace(/^.*\/node_modules\//, "")}:${row} ${code}`);
		}
	}
	return [...found].sort();
}

test("the parser reads scriptc's report", () => {
	const log = [
		"These 2 statements defer to run time: each throws where it runs, and a program that never reaches it runs.",
		"  /elsewhere/upstream/pi/node_modules/marked/lib/marked.esm.js:16:343: SC1042: logical operators: mixed types",
		`  ${root}/.stage/pi/packages/tui/src/tui.ts:3:1: SC2020: 'x' has no scriptc lowering yet`,
		"",
		"warning SC6104: unrelated",
	].join("\n");
	assert.deepEqual(fences(log), [".stage/pi/packages/tui/src/tui.ts:3 SC2020", "marked/lib/marked.esm.js:16 SC1042"]);
	assert.deepEqual(fences("/repo/out/native/pi-native\n"), []);
});

const log = join(dirname(binaries.native), "pi-native.build.txt");
const required = process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1";
test("the native worker holds only reviewed fences", { skip: !required && !existsSync(log) && "no native build log" }, () => {
	assert.deepEqual(fences(readFileSync(log, "utf8")), REVIEWED);
});
