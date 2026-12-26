// The writer patch (0068) and Pi's container cache must not change what reaches the terminal.
// Run node scripts/stage.mjs before node --test test/tui-render.test.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { esbuild } from "../scripts/build-ext-host.mjs";

const root = resolve(import.meta.dirname, "..");
const LIMIT = 1024 * 1024;
let work;
let tui;

before(async () => {
	work = mkdtempSync(join(tmpdir(), "pi-tui-render-"));
	const outfile = join(work, "tui.mjs");
	await esbuild.build({
		absWorkingDir: root,
		stdin: {
			resolveDir: root,
			contents: `
				export { Container } from "pi-src/tui/src/tui.ts";
				export { TuiMainScreen } from "pi-src/tui/src/tui-main-screen.ts";
			`,
		},
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
	});
	tui = await import(pathToFileURL(outfile).href);
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

function screen() {
	const writes = [];
	const methods = ["start", "stop", "moveBy", "hideCursor", "showCursor", "clearLine", "clearFromCursor", "clearScreen"];
	const terminal = {
		columns: 80, rows: 24, kittyProtocolActive: false,
		write: (data) => writes.push(data),
		...Object.fromEntries(methods.map((name) => [name, () => {}])),
	};
	const view = new tui.TuiMainScreen(terminal);
	const frame = () => {
		writes.length = 0;
		view.renderNow();
		return [...writes];
	};
	return { view, frame };
}

const component = (lines) => ({ lines, renders: 0, invalidate() {}, render() { this.renders++; return this.lines; } });
const RESET = "\x1b[0m\x1b]8;;\x07";

test("a frame over 1 MiB is written in order, in bounded chunks that keep emoji whole", () => {
	const { view, frame } = screen();
	// Odd line lengths move the surrogate pairs across the chunk boundaries.
	const lines = Array.from({ length: 60_000 }, (_, i) => `${"x".repeat(i % 7)}한글 😀😀😀😀😀😀 ${i}`);
	view.addChild(component(lines));
	const writes = frame();
	assert.ok(writes.length > 2, `${writes.length} writes`);
	for (const data of writes) {
		assert.ok(data.length <= LIMIT);
		assert.ok(data.isWellFormed(), "a chunk splits a surrogate pair");
	}
	const expected = `\x1b[?2026h${lines.map((line) => line + RESET).join("\r\n")}\x1b[?2026l`;
	assert.ok(writes.join("").startsWith(expected));
});

test("a changed line in a long transcript redraws only that line", () => {
	const { view, frame } = screen();
	const history = component(Array.from({ length: 5000 }, (_, i) => `history ${i}`));
	const editor = component(["> "]);
	view.addChild(history);
	view.addChild(editor);
	frame();
	editor.lines = ["> 한"];
	const output = frame().join("");
	assert.ok(output.includes("> 한"));
	assert.ok(!output.includes("history"));
	assert.equal(history.renders, 2);
	assert.ok(!frame().join("").includes("> 한"), "an unchanged frame writes no lines");
});

test("a container keeps its line array until a child, its lines or the width changes", () => {
	const container = new tui.Container();
	const parts = [component(["a"]), component(["b", "c"]), component(["d"])];
	for (const part of parts) container.addChild(part);
	const first = container.render(80);
	assert.deepEqual(first, ["a", "b", "c", "d"]);
	assert.equal(container.render(80), first);
	// A component without a cache returns an equal array on each frame.
	parts[0].lines = ["a"];
	assert.equal(container.render(80), first);

	parts[1].lines = ["b", "changed"];
	const second = container.render(80);
	assert.deepEqual(second, ["a", "b", "changed", "d"]);
	assert.deepEqual(first, ["a", "b", "c", "d"], "a returned array never changes");
	assert.notEqual(container.render(79), second);

	container.children[2] = component(["d"]);
	container.addChild(component(["e"]));
	assert.deepEqual(container.render(79), ["a", "b", "changed", "d", "e"]);
	container.children.shift();
	assert.deepEqual(container.render(79), ["b", "changed", "d", "e"]);
	assert.ok(parts.every((part) => part.renders > 0));
});
