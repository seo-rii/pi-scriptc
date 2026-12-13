// Differential test for ignore-lite (overlays/pi/packages/coding-agent/src/pi-scriptc/ignore-lite.ts), the native
// profile's stand-in for the npm package `ignore` (7.0.8).
//
//   node --test test/ignore-lite.test.mjs
//
// 1. Node: the fixed corpus in test/fixtures/ignore-lite-corpus.ts (single patterns x paths, with ignorecase on and
//    off, negated under "*", test() and checkIgnore(); multi-rule sets; string input; cache reset; path validation
//    errors; a Pi-like scenario with prefixIgnorePattern) is run through the real package
//    (upstream/pi/node_modules/ignore) and through the adapter, and every line must be identical.
// 2. Native: test/fixtures/ignore-lite-native.ts prints the same digest. It is bundled for Node twice -- with
//    tsconfig.json ("ignore" -> the adapter) and with "ignore" left to the real package -- and built with scriptc
//    into out/ignore-lite/ignore-lite-native (skipped when the toolchain is missing). All three outputs must be
//    byte-identical.
// 3. Adversarial (Node): every rule's compiled fields (body, regexPrefix, regex and checkRegex source/flags, or the
//    SyntaxError they throw) for the corpus, ADV_PATTERNS and 4000 fuzz rule sets; 20000 seeded fuzz cases; and the
//    whole corpus plus Windows path cases in a child process with process.platform = "win32"
//    (test/fixtures/ignore-lite-win32.mjs), where index.js installs setupWindows.
//
// Needs a staged tree (the adapter is bundled from .stage, and must equal its overlay).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { esbuild } from "../scripts/build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const adapterRel = join("packages", "coding-agent", "src", "pi-scriptc", "ignore-lite.ts");
const stagedAdapter = join(root, ".stage", "pi", adapterRel);
const overlayAdapter = join(root, "overlays", "pi", adapterRel);
const corpusSource = join(root, "test", "fixtures", "ignore-lite-corpus.ts");
const nativeEntry = join(root, "test", "fixtures", "ignore-lite-native.ts");
const realIgnoreDir = join(root, "upstream", "pi", "node_modules", "ignore");
const realIgnore = createRequire(join(root, "upstream", "pi", "package.json"))(realIgnoreDir);

let work;
let adapter;
let corpus;

async function bundle(entry, outfile, options = {}) {
	await esbuild.build({
		entryPoints: [entry],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		logLevel: "warning",
		...options,
	});
	return outfile;
}

before(async () => {
	work = mkdtempSync(join(tmpdir(), "ignore-lite-"));
	adapter = await import(pathToFileURL(await bundle(stagedAdapter, join(work, "adapter.mjs"))).href);
	corpus = await import(pathToFileURL(await bundle(corpusSource, join(work, "corpus.mjs"))).href);
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

function firstDifferences(expected, actual, limit = 10) {
	const out = [];
	const length = Math.max(expected.length, actual.length);
	for (let index = 0; index < length && out.length < limit; index++) {
		if (expected[index] !== actual[index]) {
			out.push(`line ${index + 1}\n  ignore:      ${expected[index]}\n  ignore-lite: ${actual[index]}`);
		}
	}
	return out;
}

test("the staged adapter is the overlay", () => {
	assert.equal(readFileSync(stagedAdapter, "utf8"), readFileSync(overlayAdapter, "utf8"));
});

test("the real package is ignore@7.0.8", () => {
	assert.equal(JSON.parse(readFileSync(join(realIgnoreDir, "package.json"), "utf8")).version, "7.0.8");
});

test("corpus size", () => {
	assert.ok(corpus.PATTERNS.length >= 150, `${corpus.PATTERNS.length} patterns`);
	assert.ok(corpus.PATHS.length >= 100, `${corpus.PATHS.length} paths`);
	assert.equal(new Set(corpus.PATTERNS).size, corpus.PATTERNS.length, "patterns are unique");
	assert.equal(new Set(corpus.PATHS).size, corpus.PATHS.length, "paths are unique");
});

test("every corpus case gives the same answer as ignore@7.0.8", () => {
	const expected = corpus.digest(realIgnore);
	const actual = corpus.digest(adapter.default);
	assert.equal(actual.length, expected.length);
	const differences = firstDifferences(expected, actual);
	assert.deepEqual(differences, [], differences.join("\n"));
});

test("Pi-like prefixed patterns (skills.ts / package-manager.ts) match", () => {
	const build = (factory) => {
		const ig = factory();
		for (const file of corpus.PI_IGNORE_FILES) {
			const patterns = file.content
				.split(/\r?\n/)
				.map((line) => corpus.prefixIgnorePattern(line, file.prefix))
				.filter((line) => Boolean(line));
			if (patterns.length > 0) ig.add(patterns);
		}
		return ig;
	};
	const real = build(realIgnore);
	const lite = build(adapter.default);
	const paths = [...corpus.PI_PATHS, ...corpus.PI_PATHS.map((path) => (path.endsWith("/") ? path.slice(0, -1) : `${path}/`))];
	const expected = paths.map((path) => [path, real.ignores(path)]);
	assert.deepEqual(
		paths.map((path) => [path, lite.ignores(path)]),
		expected,
	);
	// Sanity: the scenario exercises both outcomes, re-inclusion and the excluded-parent rule.
	const result = Object.fromEntries(expected);
	assert.equal(result["skills/foo/tmp/x.md"], true);
	assert.equal(result["skills/foo/tmp/keep"], true, "cannot re-include inside an excluded directory");
	assert.equal(result["skills/draft-keep/SKILL.md"], false);
	assert.equal(result["skills/bar/SKILL.md"], false);
	assert.equal(result["skills/bar/other.md"], true);
	assert.equal(result["keep.log"], false);
	assert.equal(result["debug.log"], true);
});

test("ignores() throws the same error class and message for invalid paths", () => {
	for (const path of corpus.PATH_CHECKS) {
		const outcome = (factory) => {
			try {
				return `ok ${factory().add("x").ignores(path)}`;
			} catch (error) {
				return `${error.constructor.name}: ${error.message}`;
			}
		};
		assert.equal(outcome(adapter.default), outcome(realIgnore), JSON.stringify(path));
	}
	assert.throws(() => adapter.default().ignores(""), { name: "TypeError", message: "path must not be empty" });
	assert.throws(() => adapter.default().ignores("./x"), {
		name: "RangeError",
		message: 'path should be a `path.relative()`d string, but got "./x"',
	});
	for (const path of corpus.PATH_CHECKS) {
		assert.equal(adapter.isPathValid(path), realIgnore.isPathValid(path), JSON.stringify(path));
	}
});

test("add() returns the instance; filter() and createFilter() agree", () => {
	const lite = adapter.default();
	assert.equal(lite.add("a"), lite);
	assert.equal(lite.addPattern(["b"]), lite);
	const real = realIgnore().add("a").add(["b"]);
	// Only paths ignore@7.0.8 accepts on this platform: on win32 it converts "\\" to "/" and then rejects it, and a
	// rejected path throws out of filter() for both (the error itself is compared in the test above).
	const accepted = (p) => {
		try {
			realIgnore().ignores(p);
			return true;
		} catch {
			return false;
		}
	};
	const paths = corpus.PATHS.filter(accepted);
	assert.deepEqual(lite.filter(paths), real.filter(paths));
	assert.deepEqual(paths.slice(0, 40).filter(lite.createFilter()), paths.slice(0, 40).filter(real.createFilter()));
});

// The compiled form of every rule, field by field: the translation itself, not only the answers it gives.
function ruleFields(factory, patterns, options) {
	const ig = factory(options);
	try {
		ig.add(patterns);
	} catch (error) {
		return `add threw ${error.constructor.name}: ${error.message}`;
	}
	const compiled = (read) => {
		try {
			const regex = read();
			return [regex.source, regex.flags, read() === regex];
		} catch (error) {
			return [`${error.constructor.name}: ${error.message}`];
		}
	};
	return ig._rules._rules.map((rule) =>
		JSON.stringify([
			rule.pattern,
			rule.body,
			rule.negative,
			rule.ignoreCase,
			rule.regexPrefix,
			compiled(() => rule.regex),
			compiled(() => rule.checkRegex),
			rule._basenameOnly,
		]),
	);
}

test("adversarial: every rule compiles to the same regular expressions as ignore@7.0.8", () => {
	const fuzzPatterns = corpus.fuzzCases(0x2545f491, 4000).map((fuzz) => fuzz.patterns);
	const sets = [
		...corpus.PATTERNS.map((pattern) => [pattern]),
		...corpus.ADV_PATTERNS.map((pattern) => [pattern]),
		...corpus.ADV_PATTERNS.map((pattern) => [`!${pattern}`]),
		...corpus.RULE_SETS,
		...corpus.ADV_RULE_SETS,
		...fuzzPatterns,
	];
	assert.ok(sets.length > 4000, `${sets.length} rule sets`);
	for (const options of [undefined, { ignorecase: false }]) {
		for (const set of sets) {
			assert.deepEqual(ruleFields(adapter.default, set, options), ruleFields(realIgnore, set, options), JSON.stringify(set));
		}
	}
});

test("adversarial: seeded fuzz (random rule sets and paths) gives the same answers as ignore@7.0.8", () => {
	for (const seed of [1, 0xdeadbeef, 0x1234567, 42424242]) {
		const expected = corpus.fuzzDigest(realIgnore, seed, 5000);
		const actual = corpus.fuzzDigest(adapter.default, seed, 5000);
		const differences = firstDifferences(expected, actual);
		assert.deepEqual(differences, [], `seed ${seed}\n${differences.join("\n")}`);
	}
});

test("adversarial: with process.platform win32 the adapter converts and checks paths like index.js", async () => {
	const corpusBundle = join(work, "corpus.mjs");
	const output = execFileSync(
		process.execPath,
		[join(root, "test", "fixtures", "ignore-lite-win32.mjs"), join(work, "adapter.mjs"), corpusBundle, realIgnoreDir],
		{ encoding: "utf8", maxBuffer: 256 << 20 },
	);
	const { platform, real, lite } = JSON.parse(output);
	assert.equal(platform, "win32");
	assert.ok(real.length > 10000, `${real.length} lines`);
	const differences = firstDifferences(real, lite);
	assert.deepEqual(differences, [], differences.join("\n"));
	// Sanity: the Windows branch really ran on both sides (a backslash path is converted, a drive path is absolute).
	assert.ok(real.some((line) => line.startsWith('W0 undefined "a\\\\b" true ')), "a\\b is a/b under win32");
	assert.ok(
		lite.some((line) => line.startsWith('WV "C:/a" false')),
		"C:/a is not relative under win32",
	);
	// And not on this platform: a backslash is an ordinary character.
	if (process.platform !== "win32") {
		assert.equal(adapter.default().add("b").ignores("a\\b"), false);
		assert.equal(adapter.isPathValid("C:/a"), true);
	}
});

test("native build prints the same digest as Node (adapter and real package)", async (t) => {
	// Bundle the native entry for Node: with tsconfig.json "ignore" is the adapter; with no tsconfig it is the package.
	const viaAdapter = await bundle(nativeEntry, join(work, "native-adapter.mjs"), {
		tsconfig: join(root, "tsconfig.json"),
	});
	const viaReal = await bundle(nativeEntry, join(work, "native-real.mjs"), {
		tsconfig: join(root, "tsconfig.upstream-sdk.json"),
		alias: { ignore: realIgnoreDir },
	});
	const nodeAdapter = execFileSync(process.execPath, [viaAdapter], { encoding: "utf8", maxBuffer: 64 << 20 });
	const nodeReal = execFileSync(process.execPath, [viaReal], { encoding: "utf8", maxBuffer: 64 << 20 });
	assert.ok(readFileSync(viaAdapter, "utf8").includes("flushRun"), "tsconfig.json maps ignore to the adapter");
	assert.ok(!readFileSync(viaReal, "utf8").includes("flushRun"), "the real bundle uses the package");
	assert.equal(nodeAdapter, nodeReal);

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
	const outDir = join(root, "out", "ignore-lite");
	mkdirSync(outDir, { recursive: true });
	const exe = join(outDir, process.platform === "win32" ? "ignore-lite-native.exe" : "ignore-lite-native");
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
