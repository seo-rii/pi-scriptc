// Audit test for two runtime fences `scriptc coverage --coverage reached` lists in the native worker, which Pi does not
// reach, so they need no adapter:
//   - yaml@2.9.0 dist/doc/Document.js:276 `delete this.directives` (setSchema(null)): Pi calls yaml only as
//     `parse(text)` in utils/frontmatter.ts, where the version is "1.2" (or "1.1" after a %YAML 1.1 directive).
//   - minimatch@11.0.13 dist/esm/index.js:223 (a class extending `orig.Minimatch` in minimatch.defaults): Pi calls
//     `minimatch(path, pattern[, { nocase }])` and `new Minimatch(pattern, { dot, noext, nocase }).match(path)`,
//     never `defaults`, and no other runtime package imports minimatch.
//
//   node --test test/yaml-minimatch-native.test.mjs
//
// 1. Static: the staged sources use yaml and minimatch only in those forms.
// 2. Node: test/fixtures/yaml-minimatch-native.ts (frontmatter through Pi's parseFrontmatter/stripFrontmatter; patterns x
//    paths through the minimatch calls of package-manager.ts, model-resolver.ts and find.ts, default and win32) runs
//    against the real packages with Document.prototype.setSchema and minimatch.defaults instrumented: setSchema never
//    sees null and defaults is never called.
// 3. Native: the same entry built with scriptc prints the same stdout, and the same stderr (yaml's warnings through
//    process.emitWarning) up to the pid, except KNOWN_NATIVE_DIFFERENCES below (skipped when the toolchain is missing).

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { esbuild } from "../scripts/build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nativeEntry = join(root, "test", "fixtures", "yaml-minimatch-native.ts");
const modules = join(root, "upstream", "pi", "node_modules");
const yamlIndex = join(modules, "yaml", "dist", "index.js");
const yamlDocument = join(modules, "yaml", "dist", "doc", "Document.js");
const minimatchEsm = join(modules, "minimatch", "dist", "esm", "index.js");
const stagedSrc = join(root, ".stage", "pi", "packages", "coding-agent", "src");

// Native divergences found by this audit, outside the fences (scriptc miscompiles, not adapter scope); the test fails
// if the set changes, so a scriptc fix shows up here.
//  - yaml parser.js:508/669 pushes `{ start, key, sep }` into a block map whose items scriptc typed from
//    `{ start, explicitKey: true }`: an explicit `? key` entry followed by a plain key in one mapping throws
//    "expected boolean at $[1].explicitKey, got undefined".
//  - @isaacs/nonrecursive-glob-match parse-class.js:73 destructures `[unip, neg]` from one-element tuples: every POSIX
//    class pattern ([[:alpha:]] ...) throws "expected boolean | string at $, got undefined".
const KNOWN_NATIVE_DIFFERENCES = [
	"Y14 ",
	'M default "[[:alpha:]]*" ',
	'M nocase "[[:alpha:]]*" ',
	'M win32 "[[:alpha:]]*" ',
	'M win32-nocase "[[:alpha:]]*" ',
	'M find "[[:alpha:]]*" ',
];

let work;
let nodeRun;

function walk(dir, out = []) {
	for (const name of readdirSync(dir)) {
		const file = join(dir, name);
		if (statSync(file).isDirectory()) walk(file, out);
		else if (file.endsWith(".ts") && !file.endsWith(".test.ts")) out.push(file);
	}
	return out;
}

before(async () => {
	work = mkdtempSync(join(tmpdir(), "yaml-minimatch-"));
	// yaml and minimatch stay external, imported from the real packages, so the driver can instrument the same
	// module instances the entry uses.
	const realPackages = {
		name: "real-packages",
		setup(build) {
			build.onResolve({ filter: /^(yaml|minimatch)$/ }, (args) => ({
				path: pathToFileURL(args.path === "yaml" ? yamlIndex : minimatchEsm).href,
				external: true,
			}));
		},
	};
	const bundle = join(work, "entry.mjs");
	await esbuild.build({
		entryPoints: [nativeEntry],
		outfile: bundle,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		logLevel: "warning",
		tsconfig: join(root, "tsconfig.json"),
		plugins: [realPackages],
	});
	const driver = join(work, "driver.mjs");
	writeFileSync(
		driver,
		`import { createRequire } from "node:module";
const require = createRequire(${JSON.stringify(pathToFileURL(yamlIndex).href)});
const { Document } = require(${JSON.stringify(yamlDocument)});
const versions = new Set();
const setSchema = Document.prototype.setSchema;
Document.prototype.setSchema = function (version, options) {
	versions.add(version === null ? "null" : String(version));
	return setSchema.call(this, version, options);
};
const mm = await import(${JSON.stringify(pathToFileURL(minimatchEsm).href)});
let defaultsCalls = 0;
const defaults = mm.minimatch.defaults;
mm.minimatch.defaults = (...args) => { defaultsCalls++; return defaults(...args); };
const staticDefaults = mm.Minimatch.defaults;
mm.Minimatch.defaults = (...args) => { defaultsCalls++; return staticDefaults(...args); };
await import(${JSON.stringify(pathToFileURL(bundle).href)});
process.stdout.write("PROBE " + JSON.stringify({ versions: [...versions].sort(), defaultsCalls }) + "\\n");
`,
	);
	const result = spawnSync(process.execPath, [driver], { encoding: "utf8", maxBuffer: 64 << 20 });
	assert.equal(result.status, 0, result.stderr);
	const lines = result.stdout.split("\n");
	const probeLine = lines.at(-2);
	assert.match(probeLine, /^PROBE /);
	nodeRun = {
		stdout: `${lines.slice(0, -2).join("\n")}\n`,
		stderr: result.stderr,
		probe: JSON.parse(probeLine.slice("PROBE ".length)),
	};
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

test("the real packages are yaml@2.9.0 and minimatch@11.0.13", () => {
	assert.equal(JSON.parse(readFileSync(join(modules, "yaml", "package.json"), "utf8")).version, "2.9.0");
	assert.equal(JSON.parse(readFileSync(join(modules, "minimatch", "package.json"), "utf8")).version, "11.0.13");
	assert.equal(readFileSync(yamlDocument, "utf8").split("\n")[276 - 1].trim(), "delete this.directives;");
	assert.equal(readFileSync(minimatchEsm, "utf8").split("\n")[223 - 1].trim(), "Minimatch: class Minimatch extends orig.Minimatch {");
});

test("staged Pi uses yaml only as parse(text) and minimatch never through defaults", () => {
	const yamlUsers = [];
	const minimatchUsers = [];
	for (const file of walk(join(root, ".stage", "pi", "packages"))) {
		const text = readFileSync(file, "utf8");
		if (/from "yaml"/.test(text)) yamlUsers.push([file, text]);
		if (/from "minimatch"/.test(text)) minimatchUsers.push([file, text]);
	}
	assert.deepEqual(
		yamlUsers.map(([file]) => file),
		[join(stagedSrc, "utils", "frontmatter.ts")],
	);
	const frontmatter = yamlUsers[0][1];
	assert.match(frontmatter, /^import \{ parse \} from "yaml";$/m);
	assert.deepEqual(frontmatter.match(/\bparse\([^)]*\)/g), ["parse(yamlString)"]);
	assert.ok(minimatchUsers.length >= 3, minimatchUsers.map(([file]) => file).join(", "));
	for (const [file, text] of minimatchUsers) {
		assert.match(text, /^import \{ (minimatch|Minimatch) \} from "minimatch";$/m, file);
		assert.doesNotMatch(text, /\.defaults\b|\bdefaults\(/, file);
	}
	// No other installed package imports minimatch (so none can call defaults on Pi's behalf).
	const importers = [];
	for (const name of readdirSync(modules)) {
		if (name === "minimatch" || name.startsWith(".")) continue;
		const pkg = join(modules, name, "package.json");
		if (!existsSync(pkg)) continue;
		const manifest = JSON.parse(readFileSync(pkg, "utf8"));
		if (manifest.dependencies?.minimatch) importers.push(name);
	}
	assert.deepEqual(importers, [], "packages depending on minimatch");
});

test("under Node, setSchema never sees null and minimatch.defaults is never called", () => {
	// "1.1" comes from the %YAML 1.1 case (Pi cuts the frontmatter at the first "\n---", so the directive never gets
	// its document; the parse error is reported); null never appears.
	assert.deepEqual(nodeRun.probe, { versions: ["1.1", "1.2"], defaultsCalls: 0 });
	const counts = nodeRun.stdout.trim().split("\n").at(-1);
	assert.match(counts, /^COUNTS yaml=\d+ patterns=\d+ paths=\d+ variants=5$/);
	const [, yaml, patterns, paths] = counts.match(/yaml=(\d+) patterns=(\d+) paths=(\d+)/).map(Number);
	assert.ok(yaml >= 30 && patterns >= 45 && paths >= 45, counts);
	// Errors are part of the corpus (Pi reports them); and the yaml warning path (process.emitWarning) is exercised.
	assert.ok(nodeRun.stdout.includes(" error YAMLParseError: Map keys must be unique"));
	assert.match(nodeRun.stderr, /YAMLWarning: Unresolved tag/);
});

test("native build prints the same output as Node", (t) => {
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
	const outDir = join(root, "out", "yaml-minimatch");
	mkdirSync(outDir, { recursive: true });
	const exe = join(outDir, process.platform === "win32" ? "yaml-minimatch-native.exe" : "yaml-minimatch-native");
	execFileSync(bin, ["build", nativeEntry, "-o", exe], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, PATH: `${dirname(bin)}${delimiter}${process.env.PATH}` },
		shell: process.platform === "win32",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const native = spawnSync(exe, [], { encoding: "utf8", maxBuffer: 64 << 20 });
	assert.equal(native.status, 0, native.stderr);
	const expected = nodeRun.stdout.split("\n");
	const actual = native.stdout.split("\n");
	assert.equal(actual.length, expected.length);
	const differing = [];
	for (let index = 0; index < expected.length; index++) {
		if (expected[index] !== actual[index]) differing.push(index);
	}
	const known = (line) => KNOWN_NATIVE_DIFFERENCES.some((prefix) => line.startsWith(prefix));
	const unexpected = differing.filter((index) => !known(expected[index]));
	assert.deepEqual(
		unexpected.map((index) => `line ${index + 1}\n  node:   ${expected[index]}\n  native: ${actual[index]}`),
		[],
	);
	assert.deepEqual(
		differing.map((index) => expected[index].slice(0, 40)),
		expected.filter(known).map((line) => line.slice(0, 40)),
		"every known native difference still differs (update KNOWN_NATIVE_DIFFERENCES when scriptc fixes one)",
	);
	const pid = (text) => text.replace(/\(node:\d+\)/g, "(node:PID)");
	assert.equal(pid(native.stderr), pid(nodeRun.stderr));
});
