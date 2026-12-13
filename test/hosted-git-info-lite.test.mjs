// Differential test for hosted-git-info-lite (overlays/pi/packages/coding-agent/src/pi-scriptc/hosted-git-info-lite.ts),
// the native profile's stand-in for the npm package `hosted-git-info` (9.0.3).
//
//   node --test test/hosted-git-info-lite.test.mjs
//
// 1. Node: the fixed corpus in test/fixtures/hosted-git-info-lite-corpus.ts (shortcuts for every host, every
//    protocol form x domain x path, scp syntax, auth, ports, www., uppercase hosts, GitLab subgroups, gist ids,
//    tree/get/raw/archive paths, encoded and malformed escapes, npm-like specs, file paths, whitespace, hostnames
//    that are Object.prototype members, and the exact strings Pi's parseGitUrl constructs), with four options
//    variants, is run through the real package (upstream/pi/node_modules/hosted-git-info) and through the adapter:
//    every field of every result, instance identity of repeated calls, GitHost.parseUrl, the LRU cache's eviction
//    order, and 4 x 10000 seeded fuzz inputs must be identical.
// 2. Pi: a recorder bundled in place of the package checks that every string utils/git.ts passes to fromUrl for
//    PI_SOURCES is in the corpus.
// 3. Native: test/fixtures/hosted-git-info-lite-native.ts prints the same digests plus Pi's parseGitUrl over
//    PI_SOURCES. It is bundled for Node twice -- with tsconfig.json ("hosted-git-info" -> the adapter) and with the
//    real package -- and built with scriptc into out/hosted-git-info-lite/hosted-git-info-lite-native (skipped when
//    the toolchain is missing). All three outputs must be byte-identical.
//
// hosted-git-info never branches on process.platform (checked below), so there is no win32 run.
//
// Needs a staged tree (the adapter and utils/git.ts are bundled from .stage, and the adapter must equal its overlay).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { esbuild } from "../scripts/build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const adapterRel = join("packages", "coding-agent", "src", "pi-scriptc", "hosted-git-info-lite.ts");
const stagedAdapter = join(root, ".stage", "pi", adapterRel);
const overlayAdapter = join(root, "overlays", "pi", adapterRel);
const gitTs = join(root, ".stage", "pi", "packages", "coding-agent", "src", "utils", "git.ts");
const corpusSource = join(root, "test", "fixtures", "hosted-git-info-lite-corpus.ts");
const nativeEntry = join(root, "test", "fixtures", "hosted-git-info-lite-native.ts");
const realDir = join(root, "upstream", "pi", "node_modules", "hosted-git-info");
const real = createRequire(join(root, "upstream", "pi", "package.json"))(realDir);
// lru-cache (a dependency of the real package) requires node: built-ins at run time.
const requireBanner = 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);';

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
	work = mkdtempSync(join(tmpdir(), "hosted-git-info-lite-"));
	adapter = await import(pathToFileURL(await bundle(stagedAdapter, join(work, "adapter.mjs"))).href);
	corpus = await import(pathToFileURL(await bundle(corpusSource, join(work, "corpus.mjs"))).href);
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

const realFromUrl = (url, opts) => real.fromUrl(url, opts);
const liteFromUrl = (url, opts) => adapter.default.fromUrl(url, opts);

function firstDifferences(expected, actual, limit = 10) {
	const out = [];
	const length = Math.max(expected.length, actual.length);
	for (let index = 0; index < length && out.length < limit; index++) {
		if (expected[index] !== actual[index]) {
			out.push(`line ${index + 1}\n  hosted-git-info:      ${expected[index]}\n  hosted-git-info-lite: ${actual[index]}`);
		}
	}
	return out;
}

function assertSameLines(expected, actual) {
	assert.equal(actual.length, expected.length);
	const differences = firstDifferences(expected, actual);
	assert.deepEqual(differences, [], differences.join("\n"));
}

test("the staged adapter is the overlay", () => {
	assert.equal(readFileSync(stagedAdapter, "utf8"), readFileSync(overlayAdapter, "utf8"));
});

test("the real package is hosted-git-info@9.0.3 and does not branch on the platform", () => {
	assert.equal(JSON.parse(readFileSync(join(realDir, "package.json"), "utf8")).version, "9.0.3");
	for (const file of readdirSync(join(realDir, "lib"))) {
		const source = readFileSync(join(realDir, "lib", file), "utf8");
		assert.ok(!/process\.platform|require\(['"](node:)?(path|os)['"]\)/.test(source), file);
	}
	assert.equal(typeof adapter.default.fromUrl, "function");
});

test("corpus size and coverage of the result kinds", () => {
	const inputs = corpus.INPUTS;
	assert.ok(inputs.length >= 300, `${inputs.length} inputs`);
	assert.equal(new Set(inputs).size, inputs.length, "inputs are unique");
	const lines = corpus.digest(realFromUrl).filter((line) => line.startsWith("H0 "));
	const count = (pattern) => lines.filter((line) => pattern.test(line)).length;
	for (const type of ["github", "gitlab", "bitbucket", "gist", "sourcehut"]) {
		assert.ok(count(new RegExp(`=> type=${type} `)) > 20, type);
	}
	for (const representation of ["shortcut", "https", "sshurl", "git", "http"]) {
		assert.ok(count(new RegExp(` default="${representation}" `)) > 5, representation);
	}
	assert.ok(count(/=> undefined$/) > 100, "inputs with no result");
	assert.ok(count(/=> throws TypeError: Cannot read properties of undefined \(reading 'protocols'\)$/) > 5, "prototype hostnames");
	assert.ok(count(/ user=null /) > 10, "gist without user");
	assert.ok(count(/ auth="/) > 20, "auth");
	assert.ok(count(/ committish="undefined" /) >= 1, "GitHub /tree without a ref");
	assert.ok(count(/ committish="" /) > 50, "empty committish");
	assert.ok(lines.some((line) => line.includes('"u/p#%E0%A4%A" => undefined')), "URIError");
});

test("every corpus case gives the same result as hosted-git-info@9.0.3 (fields, identity, options)", () => {
	assertSameLines(corpus.digest(realFromUrl), corpus.digest(liteFromUrl));
});

test("GitHost.parseUrl gives the same URL", () => {
	assertSameLines(
		corpus.parseUrlDigest((url) => real.parseUrl(url)),
		corpus.parseUrlDigest((url) => adapter.default.parseUrl(url)),
	);
});

test("the cache evicts the least recently used entry like LRUCache({ max: 1000 })", () => {
	for (const tag of ["n1", "n2"]) {
		const expected = corpus.lruDigest(realFromUrl, tag);
		assertSameLines(expected, corpus.lruDigest(liteFromUrl, tag));
		assert.ok(expected.some((line) => /^LRU \S+ .*1/.test(line)) && expected.some((line) => /^LRU \S+ .*0/.test(line)));
	}
	// Identity for a repeated input, a fresh instance for other options.
	const a = adapter.default.fromUrl("github:identity/check");
	assert.equal(adapter.default.fromUrl("github:identity/check"), a);
	assert.notEqual(adapter.default.fromUrl("github:identity/check", { noCommittish: true }), a);
	assert.deepEqual(adapter.default.fromUrl("github:identity/check", { noCommittish: true }).opts, { noCommittish: true });
});

test("adversarial: seeded fuzz gives the same results as hosted-git-info@9.0.3", () => {
	for (const seed of [1, 0xdeadbeef, 0x1234567, 42424242]) {
		const expected = corpus.fuzzDigest(realFromUrl, seed, 10000);
		assertSameLines(expected, corpus.fuzzDigest(liteFromUrl, seed, 10000));
		assert.ok(expected.filter((line) => !line.endsWith("=> undefined")).length > 1000, `seed ${seed} has results`);
	}
});

test("every string Pi's parseGitUrl passes to fromUrl is in the corpus", async () => {
	const recorder = join(work, "recorder.mjs");
	writeFileSync(
		recorder,
		[
			`import real from ${JSON.stringify(realDir)};`,
			"export const calls = [];",
			"export default { fromUrl(url, opts) { calls.push(url); return real.fromUrl(url, opts); } };",
		].join("\n"),
	);
	const entry = join(work, "recorded-git.mjs");
	writeFileSync(
		entry,
		[
			`export { parseGitUrl } from ${JSON.stringify(gitTs)};`,
			`export { calls } from ${JSON.stringify(recorder)};`,
		].join("\n"),
	);
	const recorded = await import(
		pathToFileURL(
			await bundle(entry, join(work, "recorded-git.bundle.mjs"), {
				alias: { "hosted-git-info": recorder },
				banner: { js: requireBanner },
			}),
		).href
	);
	for (const source of corpus.PI_SOURCES) {
		try {
			recorded.parseGitUrl(source);
		} catch (error) {
			// "git:https://constructor/u/p": the package throws for an Object.prototype hostname (so does the adapter).
			assert.match(String(error), /reading 'protocols'/, source);
		}
	}
	assert.ok(recorded.calls.length > corpus.PI_SOURCES.length, `${recorded.calls.length} calls`);
	const inputs = new Set(corpus.INPUTS);
	const missing = [...new Set(recorded.calls)].filter((call) => !inputs.has(call));
	assert.deepEqual(missing, []);
});

test("native build prints the same digest as Node (adapter and real package)", async (t) => {
	// Bundle the native entry for Node: with tsconfig.json "hosted-git-info" is the adapter; aliased, the package.
	const viaAdapter = await bundle(nativeEntry, join(work, "native-adapter.mjs"), {
		tsconfig: join(root, "tsconfig.json"),
	});
	const viaReal = await bundle(nativeEntry, join(work, "native-real.mjs"), {
		tsconfig: join(root, "tsconfig.upstream-sdk.json"),
		alias: { "hosted-git-info": realDir },
		banner: { js: requireBanner },
	});
	const nodeAdapter = execFileSync(process.execPath, [viaAdapter], { encoding: "utf8", maxBuffer: 64 << 20 });
	const nodeReal = execFileSync(process.execPath, [viaReal], { encoding: "utf8", maxBuffer: 64 << 20 });
	assert.ok(readFileSync(viaAdapter, "utf8").includes("OBJECT_PROTOTYPE_KEYS"), "tsconfig.json maps hosted-git-info to the adapter");
	assert.ok(!readFileSync(viaReal, "utf8").includes("OBJECT_PROTOTYPE_KEYS"), "the real bundle uses the package");
	assert.ok(readFileSync(viaReal, "utf8").includes("LRUCache"), "the real bundle uses the package");
	assertSameLines(nodeReal.split("\n"), nodeAdapter.split("\n"));
	assert.equal(nodeAdapter, nodeReal);
	assert.ok(nodeAdapter.split("\n").length > 9000);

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
	const outDir = join(root, "out", "hosted-git-info-lite");
	mkdirSync(outDir, { recursive: true });
	const exe = join(outDir, process.platform === "win32" ? "hosted-git-info-lite-native.exe" : "hosted-git-info-lite-native");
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
