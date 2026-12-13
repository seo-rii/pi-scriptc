// Differential test for proper-lockfile-lite (overlays/pi/packages/coding-agent/src/pi-scriptc/proper-lockfile-lite.ts),
// the native profile's stand-in for the npm package `proper-lockfile` (4.1.2, with retry 0.12.0 and signal-exit 3.0.7).
//
//   node --test test/proper-lockfile-lite.test.mjs
//
// 1. Retry timeouts: every option set in test/fixtures/proper-lockfile-lite-retry-corpus.ts (absent, explicitly
//    undefined and numeric retries/factor/minTimeout/maxTimeout, forever) through retry.timeouts of the real retry
//    package and through the adapter's port; every line must be identical.
// 2. Scenarios: test/fixtures/proper-lockfile-lite-native.ts locks in a temp dir (lock/release, double lock, stale
//    takeover, retries until the holder releases, lockfilePath, realpath on symlinks and missing files, release twice,
//    check, compromised locks, sync retries, exit cleanup in child processes) and prints one line per outcome. It is
//    bundled for Node twice -- with tsconfig.json ("proper-lockfile" -> the adapter) and with the real package -- and
//    the outputs must be identical except for the one documented divergence: a child killed by a signal it does not
//    handle (signal-exit releases the lock; the adapter cannot, see its header).
// 3. Native: the same entry built with scriptc into out/proper-lockfile-lite/ (skipped when the toolchain is missing)
//    must print what the adapter prints under Node, except the ELOOP message, which scriptc's runtime words
//    differently from libuv.
//
// There is no win32-emulation run (unlike ignore-lite): proper-lockfile does not branch on the platform, and the one
// dependency that does (signal-exit's signal list) is not ported. On Windows the scenarios skip symlinks and signals.
//
// Needs a staged tree (the adapter is bundled from .stage, and must equal its overlay).

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { esbuild } from "../scripts/build-ext-host.mjs";

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const adapterRel = join("packages", "coding-agent", "src", "pi-scriptc", "proper-lockfile-lite.ts");
const stagedAdapter = join(root, ".stage", "pi", adapterRel);
const overlayAdapter = join(root, "overlays", "pi", adapterRel);
const retryCorpusSource = join(root, "test", "fixtures", "proper-lockfile-lite-retry-corpus.ts");
const nativeEntry = join(root, "test", "fixtures", "proper-lockfile-lite-native.ts");
const realLockfileDir = join(root, "upstream", "pi", "node_modules", "proper-lockfile");
const requireFromLockfile = createRequire(join(realLockfileDir, "package.json"));
const realLockfile = requireFromLockfile(realLockfileDir);
const realRetry = requireFromLockfile("retry");

let work;
let adapter;
let retryCorpus;
let nodeAdapterOutput;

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

/** Runs a build of the scenario entry; `command` and `args` start it again for the child scenarios. */
async function runScenarios(command, args) {
	const { stdout } = await execFileAsync(command, args, {
		encoding: "utf8",
		maxBuffer: 64 << 20,
		env: { ...process.env, PLL_SELF: JSON.stringify([command, ...args]) },
	});
	return stdout;
}

function firstDifferences(expected, actual, limit = 10) {
	const out = [];
	const length = Math.max(expected.length, actual.length);
	for (let index = 0; index < length && out.length < limit; index++) {
		if (expected[index] !== actual[index]) {
			out.push(`line ${index + 1}\n  expected: ${expected[index]}\n  actual:   ${actual[index]}`);
		}
	}
	return out;
}

before(async () => {
	work = mkdtempSync(join(tmpdir(), "proper-lockfile-lite-"));
	adapter = await import(pathToFileURL(await bundle(stagedAdapter, join(work, "adapter.mjs"))).href);
	retryCorpus = await import(pathToFileURL(await bundle(retryCorpusSource, join(work, "retry-corpus.mjs"))).href);
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

test("the staged adapter is the overlay", () => {
	assert.equal(readFileSync(stagedAdapter, "utf8"), readFileSync(overlayAdapter, "utf8"));
});

test("the real packages are proper-lockfile@4.1.2, retry@0.12.0 and signal-exit@3.0.7", () => {
	const version = (file) => JSON.parse(readFileSync(file, "utf8")).version;
	assert.equal(version(join(realLockfileDir, "package.json")), "4.1.2");
	assert.equal(version(requireFromLockfile.resolve("retry/package.json")), "0.12.0");
	assert.equal(version(requireFromLockfile.resolve("signal-exit/package.json")), "3.0.7");
});

test("the default export has index.js's functions", () => {
	const names = ["lock", "lockSync", "unlock", "unlockSync", "check", "checkSync"];
	assert.deepEqual(Object.keys(adapter.default).sort(), [...names].sort());
	for (const name of names) {
		assert.equal(typeof adapter.default[name], "function", name);
		assert.equal(typeof adapter[name], "function", name);
		assert.equal(typeof realLockfile[name], "function", name);
		assert.equal(adapter.default[name].length, realLockfile[name].length, `${name} arity`);
	}
});

test("retry timeouts: every option set gives what retry@0.12.0 gives", () => {
	assert.ok(retryCorpus.RETRY_CASES.length >= 1000, `${retryCorpus.RETRY_CASES.length} cases`);
	const expected = retryCorpus.retryDigest((options) => realRetry.timeouts(options));
	const actual = retryCorpus.retryDigest(adapter.retryTimeouts);
	const differences = firstDifferences(expected, actual);
	assert.deepEqual(differences, [], differences.join("\n"));
	// Sanity: the corpus reaches the default schedule, a capped one, NaN from undefined options, forever and the error.
	assert.ok(expected.includes("retry 0 1000,2000,4000,8000,16000,32000,64000,128000,256000,512000"));
	assert.ok(expected.some((line) => line.endsWith(" 10,20,40,80,100,100,100,100,100,100")));
	assert.ok(expected.some((line) => line.includes("NaN")));
	assert.ok(expected.some((line) => line.endsWith(" throws minTimeout is greater than maxTimeout")));
	assert.ok(expected.includes("retry 1129 50,50,50"));
});

test("retry timeouts: randomized schedules stay within retry's bounds", () => {
	for (let round = 0; round < 200; round++) {
		const timeouts = adapter.retryTimeouts({ retries: 8, randomize: true, factor: 2, minTimeout: 10, maxTimeout: 1500 });
		assert.equal(timeouts.length, 8);
		assert.deepEqual(
			timeouts,
			[...timeouts].sort((a, b) => a - b),
		);
		for (const timeout of timeouts) assert.ok(timeout >= 10 && timeout <= 1500, String(timeout));
	}
});

test("errors have the original's code, message, properties and class", async () => {
	const dir = mkdtempSync(join(work, "errors-"));
	const shape = (error) => ({
		message: error.message,
		name: error.name,
		isError: error instanceof Error,
		keys: Object.keys(error),
		code: error.code,
		file: error.file,
	});
	const outcome = (fn) => {
		try {
			fn();
			return "ok";
		} catch (error) {
			return shape(error);
		}
	};
	const file = join(dir, "f");
	const shapes = (api) => {
		const release = api.lockSync(file, { realpath: false });
		const locked = outcome(() => api.lockSync(file, { realpath: false }));
		release();
		const released = outcome(() => release());
		const notAcquired = outcome(() => api.unlockSync(file, { realpath: false }));
		const sync = outcome(() => api.lockSync(file, { retries: 2, realpath: false }));
		return { locked, released, notAcquired, sync };
	};
	const lite = shapes(adapter.default);
	assert.deepEqual(lite, shapes(realLockfile));
	assert.deepEqual(lite.locked.keys, ["code", "file"]);
	assert.equal(lite.locked.file, file);
	assert.deepEqual(lite.released.keys, ["code"]);
	assert.equal(lite.sync.code, "ESYNC");
	// Pi's check (auth-storage.ts, oauth.ts, package-manager-cli.ts) on an async ELOCKED rejection.
	const release = await adapter.default.lock(file, { realpath: false });
	await assert.rejects(adapter.default.lock(file, { realpath: false }), (error) => {
		return error instanceof Error && "code" in error && error.code === "ELOCKED";
	});
	await release();
});

test("scenarios: the adapter does what proper-lockfile@4.1.2 does", async () => {
	// Bundle the scenario entry for Node: with tsconfig.json "proper-lockfile" is the adapter; with the upstream config
	// and an alias it is the package (CommonJS, so the bundle gets a require for its Node built-ins).
	const viaAdapter = await bundle(nativeEntry, join(work, "scenarios-adapter.mjs"), {
		tsconfig: join(root, "tsconfig.json"),
	});
	const viaReal = await bundle(nativeEntry, join(work, "scenarios-real.mjs"), {
		tsconfig: join(root, "tsconfig.upstream-sdk.json"),
		alias: { "proper-lockfile": realLockfileDir },
		banner: {
			js: 'import { createRequire as __pllCreateRequire } from "node:module"; const require = __pllCreateRequire(import.meta.url);',
		},
	});
	assert.ok(readFileSync(viaReal, "utf8").includes("signal-exit"), "the real bundle uses the package");
	const [adapterOutput, realOutput] = await Promise.all([
		runScenarios(process.execPath, [viaAdapter]),
		runScenarios(process.execPath, [viaReal]),
	]);
	nodeAdapterOutput = adapterOutput;
	const real = realOutput.split("\n");
	const lite = adapterOutput.split("\n");
	assert.equal(lite.length, real.length);
	// win32 skips the symlink and signal scenarios (the fixture's IS_WINDOWS branches): 1299 lines on windows-latest.
	assert.ok(real.length > (process.platform === "win32" ? 1250 : 1300), `${real.length} lines`);

	// The one documented divergence: signal-exit releases the lock of a process killed by a signal it does not handle.
	const expected = [...real];
	if (process.platform !== "win32") {
		const index = real.indexOf("child signal-unhandled: locked exists | signal SIGTERM | lock dir absent");
		assert.ok(index >= 0, "signal-exit removes the lock before the process dies of SIGTERM");
		expected[index] = "child signal-unhandled: locked exists | signal SIGTERM | lock dir exists";
	}
	const differences = firstDifferences(expected, lite);
	assert.deepEqual(differences, [], differences.join("\n"));

	// Sanity: the scenarios reached every outcome they are about.
	const scenarioLines = real.filter((line) => line !== "" && !line.startsWith("retry "));
	// 168 on windows-latest, where the symlink and signal scenarios are skipped.
	assert.ok(scenarioLines.length >= (process.platform === "win32" ? 160 : 180), `${scenarioLines.length} scenario lines`);
	const missing = [];
	for (const needle of [
		"code=ELOCKED",
		"code=ERELEASED",
		"code=ENOTACQUIRED",
		"code=ESYNC",
		"code=ENOTEMPTY",
		"code=ENOENT message=ENOENT: no such file or directory, lstat '<root>/missing-dir'",
		"timing compromised-removed: calls=1 code=ECOMPROMISED message=ENOENT",
		"timing compromised-mtime: calls=1 code=ECOMPROMISED message=Unable to update lock within the stale threshold",
		"timing retry-until-released: ok",
		"timing retry-too-short: code=ELOCKED",
		"timing update: advanced=true compromised=0",
		"stale sync default 60s: ok",
		"stale sync stale undefined age 5000: ok",
		"stale sync default 5s: code=ELOCKED",
		"child exit: locked exists | status 0 | lock dir absent",
		"child throw: locked exists | status 1 | lock dir absent",
		"child compromised-default: locked exists | status 1 | lock dir absent",
	]) {
		if (!real.some((line) => line.includes(needle))) missing.push(needle);
	}
	if (process.platform !== "win32") {
		for (const needle of [
			"path symlink realpath: exists absent",
			"path dangling: code=ENOENT message=ENOENT: no such file or directory, stat '<root>/dangling'",
			"child signal-handled: locked exists | status 7 | lock dir absent",
			// win32 reports "probe-unchecked" (the fixture does not probe mtime precision there).
			"precision first async: probed",
			"precision second async: not-probed",
		]) {
			if (!real.some((line) => line.includes(needle))) missing.push(needle);
		}
	}
	// All at once, so one run on a new platform shows every outcome it did not reach.
	assert.deepEqual(missing, [], `outcomes not reached:\n${missing.join("\n")}`);
});

test("native build prints what the adapter prints under Node", async (t) => {
	assert.ok(nodeAdapterOutput, "the Node scenario run happened first");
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
	const outDir = join(root, "out", "proper-lockfile-lite");
	mkdirSync(outDir, { recursive: true });
	const exe = join(outDir, process.platform === "win32" ? "proper-lockfile-lite-native.exe" : "proper-lockfile-lite-native");
	execFileSync(bin, ["build", nativeEntry, "-o", exe], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, PATH: `${dirname(bin)}${delimiter}${process.env.PATH}` },
		shell: process.platform === "win32",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const native = (await runScenarios(exe, [])).split("\n");
	const node = nodeAdapterOutput.split("\n");
	// scriptc's runtime words ELOOP as strerror does ("too many levels of symbolic links"), libuv as "too many symbolic
	// links encountered"; the code, syscall and path are the same.
	const expected = node.map((line) =>
		line.startsWith("path loop: code=ELOOP")
			? line.replace("too many symbolic links encountered", "too many levels of symbolic links")
			: line,
	);
	const differences = firstDifferences(expected, native);
	assert.deepEqual(differences, [], differences.join("\n"));
	assert.equal(native.length, node.length);
});
