// Compare the package manager's six semver operations under Node and scriptc.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { esbuild } from "../scripts/build-ext-host.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const require = createRequire(import.meta.url);
const scriptc = join(root, "toolchain/node_modules/scriptc/bin/scriptc.exe");
const entry = join(here, "fixtures", "semver-native.ts");

test("loadSemver defers the package and returns its original functions", () => {
	const gt = require.resolve("semver/functions/gt.js");
	const previous = require.cache[gt];
	const { loadSemver } = require("../src/worker/load-semver.cjs");
	assert.equal(require.cache[gt], previous);
	const loaded = loadSemver();
	const original = require("semver");
	for (const method of ["gt", "maxSatisfying", "rcompare", "satisfies", "valid", "validRange"]) {
		assert.equal(loaded[method], original[method], method);
	}
});

test("native semver calls match Node across repeated package queries", { skip: process.env.PI_SCRIPTC_SKIP_NATIVE || !existsSync(scriptc) }, async (t) => {
	const out = join(root, "out");
	mkdirSync(out, { recursive: true });
	const work = mkdtempSync(join(out, "semver-run-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const bundle = join(work, "fixture.cjs");
	await esbuild.build({ entryPoints: [entry], outfile: bundle, bundle: true, platform: "node", format: "cjs" });
	const expected = execFileSync(process.execPath, [bundle], { encoding: "utf8" });
	const binary = join(work, process.platform === "win32" ? "fixture.exe" : "fixture");
	execFileSync(scriptc, ["build", entry, "--npm-static", "semver", "--strip", "--no-keep-llvm", "-o", binary], {
		cwd: root,
		env: { ...process.env, PATH: join(root, "toolchain/node_modules/.bin") + delimiter + process.env.PATH },
	});
	const actual = execFileSync(binary, [], { encoding: "utf8", env: { ...process.env, PATH: work } });
	assert.equal(actual, expected);
});
