import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { resolveExtensions } from "../scripts/bundle-inputs.mjs";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "pi bundle inputs-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "repo");
	const cwd = join(dir, "caller");
	function file(name, text = 'throw new Error("do not run during resolution");') {
		const path = join(cwd, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
		return realpathSync(path);
	}
	file("../repo/extensions/static.json", JSON.stringify({ extensions: [
		{ name: "first", path: "./static/tool.ts" },
		{ name: "second", path: "pi-src/agent/demo.ts" },
	] }));
	return { cwd, file, resolve: (...specs) => resolveExtensions(specs, { cwd, root }) };
}

test("stock paths use the registry directory and the staged tree, with an upstream fallback before staging", (t) => {
	const { file, resolve } = fixture(t);
	const local = file("../repo/extensions/static/tool.ts");
	const upstream = file("../repo/upstream/pi/packages/agent/demo.ts");
	assert.deepEqual(resolve("first", "second"), [{ name: "first", path: local }, { name: "second", path: upstream }]);
	const staged = file("../repo/.stage/pi/packages/agent/demo.ts");
	assert.deepEqual(resolve("renamed=second"), [{ name: "renamed", path: staged }]);
});

test("direct files preserve input order, explicit aliases and literal paths", (t) => {
	const { file, resolve } = fixture(t);
	const one = file("myTools.mts");
	const two = file("extra tools/index.js");
	const three = file("폴더=1/확장.mjs");
	const four = file("a=b.ts");
	assert.deepEqual(resolve(one, "extra tools", "third=폴더=1/확장.mjs", "last=./a=b.ts"), [
		{ name: "my-tools", path: one }, { name: "extra-tools", path: two },
		{ name: "third", path: three }, { name: "last", path: four },
	]);
	assert.throws(() => resolve("./a=b.ts"), /name=path/);
});

test("package entries take precedence over the index and resolve relative to the package", (t) => {
	const { file, resolve } = fixture(t);
	file("pkg/index.ts");
	file("pkg/package.json", '\uFEFF{"pi":{"extensions":["./beta","alpha.js"]}}');
	file("pkg/beta/package.json", '{"name":"beta"}');
	file("pkg/beta/index.js");
	const beta = file("pkg/beta/index.ts");
	const alpha = file("pkg/alpha.js");
	assert.deepEqual(resolve("pkg"), [{ name: "beta", path: beta }, { name: "alpha", path: alpha }]);
	assert.throws(() => resolve("one=pkg"), /one extension/);
});

test("extensions directories and package defaults discover one sorted level of Pi entry points", (t) => {
	const { file, resolve } = fixture(t);
	file("pkg/package.json", '{"name":"pkg"}');
	for (const name of ["f.mjs", "e.mts", "d.js", "c/index.ts", "b/tool.js", "a.ts",
		".hidden.js", ".hidden/index.ts", "node_modules/index.js", "types.d.ts", "types.d.mts",
		"helpers/other.ts", "c/unused.js", "notes.txt"]) file("pkg/extensions/" + name);
	file("pkg/extensions/b/package.json", '{"pi":{"extensions":["./tool.js"]}}');
	const entries = resolve("pkg/extensions");
	assert.deepEqual(entries.map((e) => e.name), ["a", "tool", "c", "d", "e", "f"]);
	assert.deepEqual(resolve("pkg"), entries);
	assert.throws(() => resolve("pkg", "pkg/extensions/a.ts"), /Duplicate extension file/);
});

test("explicit package directories override index and conventional extensions without enabling arbitrary scans", (t) => {
	const { file, resolve } = fixture(t);
	file("pkg/package.json", "{}");
	file("pkg/extensions/default.ts");
	const index = file("pkg/index.js");
	assert.deepEqual(resolve("pkg"), [{ name: "pkg", path: index }]);
	file("pkg/package.json", '{"pi":{"extensions":["./custom"]}}');
	const tool = file("pkg/custom/tool.ts");
	file("pkg/custom/nested/ignored.ts");
	assert.deepEqual(resolve("pkg"), [{ name: "tool", path: tool }]);
	assert.throws(() => resolve("pkg/custom"), /No pi.extensions/);
});

test("empty extension directories and recursive package discoveries fail", (t) => {
	const { cwd, file, resolve } = fixture(t);
	mkdirSync(join(cwd, "extensions"), { recursive: true });
	assert.throws(() => resolve("extensions"), /extension/i);
	file("extensions/circular/package.json", '{"pi":{"extensions":[".."]}}');
	assert.throws(() => resolve("extensions"), /Recursive/);
});

test("invalid and missing paths, declarations and reserved names are rejected early", (t) => {
	const { file, resolve } = fixture(t);
	for (const name of ["all.ts", "none.js", "x.d.ts", "x.d.mts", "tool.json"]) file(name);
	assert.throws(() => resolve(), /at least one/);
	assert.throws(() => resolve("x="), /Missing extension path/);
	assert.throws(() => resolve("nonexistent.ts"), /not found.*nonexistent\.ts/);
	for (const name of ["x.d.ts", "x.d.mts", "tool.json"]) assert.throws(() => resolve(name), /entry point/);
	for (const spec of ["all.ts", "none.js", "all=all.ts", "=all.ts", "Bad_Name=all.ts", "-bad=all.ts"]) {
		assert.throws(() => resolve(spec), /Invalid or reserved/);
	}
});

test("canonical duplicates and name collisions are rejected separately", (t) => {
	const { cwd, file, resolve } = fixture(t);
	file("one/plugin.ts");
	file("two/plugin.js");
	symlinkSync(join(cwd, "one"), join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");
	assert.throws(() => resolve("one/plugin.ts", "other=link/plugin.ts"), /Duplicate extension file/);
	assert.throws(() => resolve("one/plugin.ts", "two/plugin.js"), /Duplicate extension name/);
	assert.equal(resolve("one/plugin.ts", "other=two/plugin.js").length, 2);
});

test("an explicit JavaScript file never silently selects a sibling TypeScript implementation", (t) => {
	const { file, resolve } = fixture(t);
	for (const prefix of ["", "m"]) {
		const js = file("ambiguity." + prefix + "js");
		file("ambiguity.d." + prefix + "ts");
		assert.equal(resolve(js)[0].path, js);
		const ts = file("ambiguity." + prefix + "ts");
		assert.throws(() => resolve(js), /Ambiguous entry/);
		assert.equal(resolve(ts)[0].path, ts);
	}
});

test("invalid manifests fail instead of silently dropping extensions or using a fallback", (t) => {
	const { file, resolve } = fixture(t);
	file("pkg/package.json", "{}");
	assert.throws(() => resolve("pkg"), /No pi.extensions/);
	file("pkg/index.ts");
	file("pkg/package.json", "{");
	assert.throws(() => resolve("pkg"), /Invalid manifest.*package\.json/);
	for (const entries of [[], null, "index.ts", [" "], [false]]) {
		file("pkg/package.json", JSON.stringify({ pi: { extensions: entries } }));
		assert.throws(() => resolve("pkg"), /non-empty pi.extensions/);
	}
	file("pkg/package.json", '{"pi":{"extensions":["index.ts","missing.ts"]}}');
	assert.throws(() => resolve("pkg"), /missing\.ts/);
	file("pkg/package.json", '{"pi":{"extensions":["./nested"]}}');
	file("pkg/nested/package.json", '{"pi":{"extensions":[".."]}}');
	assert.throws(() => resolve("pkg"), /Recursive/);
});
