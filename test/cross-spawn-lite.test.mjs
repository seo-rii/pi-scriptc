// Differential test for cross-spawn-lite (overlays/pi/packages/coding-agent/src/pi-scriptc/cross-spawn-lite.ts), the
// native profile's stand-in for the npm package `cross-spawn` (7.1.2), which Pi uses only on Windows
// (utils/child-process.ts).
//
//   node --test test/cross-spawn-lite.test.mjs
//
// 1. Node, emulated win32: a fixture tree of fake executables (.exe/.com, .cmd/.bat, extensionless shebang scripts,
//    cmd shims in node_modules/.bin, names with spaces and cmd.exe metacharacters, a symlinked directory, ...) is
//    created in a temp directory, and in a child process with process.platform = "win32"
//    (test/fixtures/cross-spawn-lite-win32.mjs) every case of test/fixtures/cross-spawn-lite-corpus.ts is parsed by the
//    real package's `_parse` and the adapter's `parse` (and `parseFor(..., true)`), with verifyENOENTSync for four
//    statuses; every line must be identical. Run twice: without and with `comspec` in the environment.
// 2. Node, this OS: when it is not win32, sync and async spawns of the adapter and the real package give the same
//    results (cross-spawn only parses on Windows; elsewhere both run the command as given).
// 3. Native: test/fixtures/cross-spawn-lite-native.ts prints the same corpus digest with the platform forced (plus
//    spawn smoke lines). It is bundled for Node and built with scriptc into out/cross-spawn-lite (skipped when the
//    toolchain is missing); both outputs must be byte-identical, and the digest must equal the real package's.
//
// Needs a staged tree (the adapter is bundled from .stage, and must equal its overlay).

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { esbuild } from "../scripts/build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const adapterRel = join("packages", "coding-agent", "src", "pi-scriptc", "cross-spawn-lite.ts");
const stagedAdapter = join(root, ".stage", "pi", adapterRel);
const overlayAdapter = join(root, "overlays", "pi", adapterRel);
const corpusSource = join(root, "test", "fixtures", "cross-spawn-lite-corpus.ts");
const nativeEntry = join(root, "test", "fixtures", "cross-spawn-lite-native.ts");
const win32Runner = join(root, "test", "fixtures", "cross-spawn-lite-win32.mjs");
const modules = join(root, "upstream", "pi", "node_modules");
const realDir = join(modules, "cross-spawn");
const realCrossSpawn = createRequire(join(root, "upstream", "pi", "package.json"))(realDir);

// The polyglot batch file the spawn smoke tests run: cmd.exe skips the `:` label line, /bin/sh runs it and exits.
const RUN_CMD = `:; printf '%s|' "$@"; exit 0\r\n@echo off\r\necho %*\r\n`;

// The fixture tree: [relative path, contents] (a trailing "/" makes a directory).
const FIXTURE_FILES = [
	["bin/tool.exe", "MZ fake"],
	["bin/tool.cmd", "@echo off\r\n"],
	["bin/both.exe", "MZ"],
	["bin/both.cmd", "@echo off\r\n"],
	["bin/npm.cmd", "@echo off\r\nnode npm-cli.js %*\r\n"],
	["bin/node.exe", "MZ"],
	["bin/sh.cmd", "@echo off\r\n"],
	["bin/plain", "hello\n"],
	["bin/script", "#!/usr/bin/env node\nconsole.log(1)\n"],
	["bin/script2", "#!/bin/sh\necho\n"],
	["bin/script3", "#!/usr/bin/env -S node --x\n"],
	["bin/script4", "#! /usr/bin/python3 -u\n"],
	["bin/script5", "#!/usr/local/bin/node\n"],
	["bin/script6", "#!\n"],
	["bin/script7.cmd", "#!/usr/bin/env node\n"],
	["bin/envonly", "#!/usr/bin/env\n"],
	["bin/my tool.cmd", "@echo off\r\n"],
	["bin/a&b.cmd", "@echo off\r\n"],
	["bin/per%cent.cmd", "@echo off\r\n"],
	["bin/paren(1).bat", "@echo off\r\n"],
	["bin/UPPER.CMD", "@echo off\r\n"],
	["bin/dotted.name.cmd", "@echo off\r\n"],
	["bin/x.COM", "MZ"],
	["bin/dir.exe/", ""],
	["bin/trail.bat", "@echo off\r\n"],
	["bin/bad-utf8", Buffer.concat([Buffer.from("#!/usr/bin/env n"), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from(" x\n")])],
	["bin/longshebang", `#!/usr/bin/${"a".repeat(200)}\n`],
	["bin/noeol", "#!/bin/sh"],
	["bin/crlf", "#!/usr/bin/env node\r\n"],
	["bin/ünï.cmd", "@echo off\r\n"],
	["bin/tool.js", "console.log(1)\n"],
	["bin/run.cmd", RUN_CMD],
	["bin2/tool.cmd", "@echo off\r\n"],
	["bin2/only2.bat", "@echo off\r\n"],
	["bin2/rel-bin/relonly.cmd", "@echo off\r\n"],
	["quoted dir/q.cmd", "@echo off\r\n"],
	["node_modules/.bin/shim.cmd", '@ECHO off\r\n"%~dp0\\..\\pkg\\cli.js" %*\r\n'],
	["node_modules/.bin/shim", "#!/bin/sh\nexec node cli.js\n"],
	["node_modules/.bin/shim.ps1", "#!/usr/bin/env pwsh\n"],
	["cwd/local.cmd", "@echo off\r\n"],
	["cwd/local.exe", "MZ"],
	["cwd/localscript", "#!/usr/bin/env node\n"],
	["cwd/sub/tool.bat", "@echo off\r\n"],
	["cwd/sub/deep.exe", "MZ"],
	["sys/sysonly.cmd", "@echo off\r\n"],
	["afile", "x"],
];

function createFixture(dir) {
	for (const [relative, contents] of FIXTURE_FILES) {
		const target = join(dir, relative);
		if (relative.endsWith("/")) {
			mkdirSync(target, { recursive: true });
			continue;
		}
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, contents);
	}
	chmodSync(join(dir, "bin", "run.cmd"), 0o755);
	try {
		symlinkSync(join(dir, "cwd"), join(dir, "link-cwd"), "dir");
	} catch {
		// Windows without the symlink privilege: the case then sees a missing directory on both sides.
	}
}

let work;
let fixtureRoot;
let adapter;
let corpusBundle;
let adapterBundle;

async function bundle(entry, outfile) {
	await esbuild.build({
		entryPoints: [entry],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		logLevel: "warning",
	});
	return outfile;
}

// The environment every corpus run gets: PATH is the fixture's sys directory, no PATHEXT, optionally comspec.
function corpusEnv(comspec) {
	const env = { PATH: join(fixtureRoot, "sys") };
	if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot ?? "C:\\Windows";
	if (comspec !== undefined) env.comspec = comspec;
	return env;
}

function runWin32(comspec) {
	const output = execFileSync(process.execPath, [win32Runner, adapterBundle, corpusBundle, realDir, fixtureRoot], {
		cwd: join(fixtureRoot, "cwd"),
		env: corpusEnv(comspec),
		encoding: "utf8",
		maxBuffer: 256 << 20,
	});
	return JSON.parse(output);
}

function firstDifferences(expected, actual, limit = 10) {
	const out = [];
	const length = Math.max(expected.length, actual.length);
	for (let index = 0; index < length && out.length < limit; index++) {
		if (expected[index] !== actual[index]) {
			out.push(`line ${index + 1}\n  cross-spawn:      ${expected[index]}\n  cross-spawn-lite: ${actual[index]}`);
		}
	}
	return out;
}

before(async () => {
	work = realpathSync(mkdtempSync(join(tmpdir(), "cross-spawn-lite-")));
	fixtureRoot = join(work, "root");
	createFixture(fixtureRoot);
	adapterBundle = await bundle(stagedAdapter, join(work, "adapter.mjs"));
	corpusBundle = await bundle(corpusSource, join(work, "corpus.mjs"));
	adapter = await import(pathToFileURL(adapterBundle).href);
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

test("the staged adapter is the overlay", () => {
	assert.equal(readFileSync(stagedAdapter, "utf8"), readFileSync(overlayAdapter, "utf8"));
});

test("the real packages are cross-spawn@7.1.2, which@2.0.2, isexe@2.0.0, path-key@3.1.1, shebang-command@2.0.0", () => {
	const version = (name) => JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8")).version;
	assert.equal(version("cross-spawn"), "7.1.2");
	assert.equal(version("which"), "2.0.2");
	assert.equal(version("isexe"), "2.0.0");
	assert.equal(version("path-key"), "3.1.1");
	assert.equal(version("shebang-command"), "2.0.0");
	assert.equal(version("shebang-regex"), "3.0.0");
});

for (const comspec of [undefined, "C:\\Windows\\system32\\cmd.exe"]) {
	test(`emulated win32 (comspec ${comspec ?? "unset"}): _parse and verifyENOENTSync match cross-spawn@7.1.2`, () => {
		const { platform, real, lite, forced } = runWin32(comspec);
		assert.equal(platform, "win32");
		assert.ok(real.length >= 6000, `${real.length} lines`);
		let differences = firstDifferences(real, lite);
		assert.deepEqual(differences, [], differences.join("\n"));
		differences = firstDifferences(real, forced);
		assert.deepEqual(differences, [], `parseFor(..., true)\n${differences.join("\n")}`);

		// Sanity: the corpus reaches every branch on the real package's side. (The expected strings are written with
		// POSIX separators; on Windows path.resolve/normalize give backslashes, and the equality above still holds.)
		if (process.platform === "win32") return;
		const has = (text, what) => assert.ok(real.some((line) => line.includes(text)), what);
		const args = String.raw`["a b","q\"t","%X%"]`;
		has(`=> [${JSON.stringify(comspec ?? "cmd.exe")},["/d","/e:on","/v:off","/s","/c",`, "cmd.exe line");
		has(String.raw`["tool",${args},"env"] => ["tool",${args},"$ROOT/bin/tool.exe"`, "an .exe runs directly");
		has(String.raw`\"$ROOT/bin/tool.cmd\" \"a b\" \"q\"\"t\" \"%%cd:~,%X%%cd:~,%\"`, "batch escaping");
		has(String.raw`\"\"missing\" ^\"a^ b^\" ^\"q\\^\"t^\" ^\"%%cd:~,%X%%cd:~,%^\"\"`, "cmd.exe escaping");
		has(
			String.raw`["script",${args},"E-pathext-emptyfirst"] => ["node",["$ROOT/bin/script","a b",`,
			"an env shebang runs node.exe with the script",
		);
		has(String.raw`\"$ROOT/bin/sh.cmd\" \"$ROOT/node_modules/.bin/shim\"`, "a /bin/sh shebang runs sh.cmd (batch)");
		has("=> TypeError: The command and its arguments cannot contain line breaks", "line breaks throw");
		has(`[true,"Error","spawnSync missing ENOENT","ENOENT","ENOENT","spawnSync missing","missing",`, "ENOENT error");
		has("$ROOT/bin2/rel-bin/relonly.cmd", "the custom cwd is the lookup directory");
		has(
			String.raw`["./local",${args},"cwd=missing"] => ["./local",${args},"$ROOT/nope/local.exe"`,
			"a failed chdir searches here and resolves there",
		);
		has(
			String.raw`["local",${args},"cwd=link"] => ["local",${args},"$ROOT/cwd/local.exe"`,
			"a symlinked cwd is searched as its real path",
		);
		has("$ROOT/node_modules/.bin/shim.cmd", "cmd shim");
		has("$ROOT/quoted dir/q.cmd", "a quoted PATH entry");
	});
}

test("on this OS (not win32): sync and async spawns match cross-spawn@7.1.2", async (t) => {
	if (process.platform === "win32") {
		t.skip("Windows runs the cmd.exe path, compared through the native entry instead");
		return;
	}
	const summary = (result) => [
		result.status,
		result.signal,
		result.stdout,
		result.stderr,
		result.error ? [result.error.code, result.error.message] : null,
	];
	const runs = [
		["echo", ["hello", "a b", '"q"', "%PATH%"], { encoding: "utf8" }],
		["sh", ["-c", 'printf "%s|" "$0" "$1"; echo err >&2; exit 4', "x y", "$HOME"], { encoding: "utf8", stdio: "pipe" }],
		["sh", ["-c", 'printf "%s" "$CSL"'], { encoding: "utf8", env: { CSL: "env value", PATH: process.env.PATH } }],
		["sh", ["-c", "kill -TERM $$"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }],
		["sh", ["-c", "exit 1"], { encoding: "utf8", stdio: "ignore" }],
		["cross-spawn-lite-missing-command", ["x"], { encoding: "utf8" }],
		[join(fixtureRoot, "bin", "run.cmd"), ["a b", "c"], { encoding: "utf8" }],
	];
	for (const [command, args, options] of runs) {
		const expected = summary(realCrossSpawn.sync(command, args, options));
		const actual = summary(adapter.default.sync(command, args, options));
		// cross-spawn always writes result.error (null when there is none); the adapter leaves Node's result as is.
		assert.deepEqual(actual, expected, `${command} ${JSON.stringify(args)}`);
	}

	const asyncRun = (spawn, command, args, options) =>
		new Promise((resolvePromise) => {
			const child = spawn(command, args, options);
			let stdout = "";
			const events = [];
			child.stdout?.on("data", (chunk) => {
				stdout += chunk.toString();
			});
			child.on("error", (error) => events.push(`error ${error.code}`));
			child.on("exit", (code, signal) => events.push(`exit ${code} ${signal}`));
			child.on("close", (code) => {
				events.push(`close ${code}`);
				resolvePromise([stdout, events]);
			});
		});
	for (const [command, args, options] of [
		["sh", ["-c", 'printf "%s|" "$0"; exit 2', "a b"], { stdio: ["ignore", "pipe", "pipe"] }],
		["echo", ["x"], { stdio: ["ignore", "pipe", "ignore"], cwd: fixtureRoot }],
		["cross-spawn-lite-missing-command", [], { stdio: ["ignore", "pipe", "pipe"] }],
	]) {
		assert.deepEqual(
			await asyncRun(adapter.default, command, args, options),
			await asyncRun(realCrossSpawn, command, args, options),
			`${command} ${JSON.stringify(args)}`,
		);
	}
});

test("native build prints the same output as Node, and its digest is the real package's", async (t) => {
	const entryBundle = await bundle(nativeEntry, join(work, "native-entry.mjs"));
	const cwd = join(fixtureRoot, "cwd");
	const comspec = "C:\\Windows\\system32\\cmd.exe";
	const nodeOutput = execFileSync(process.execPath, [entryBundle], {
		cwd,
		env: corpusEnv(comspec),
		encoding: "utf8",
		maxBuffer: 256 << 20,
	});
	const nodeLines = nodeOutput.split("\n");
	const digestLines = nodeLines.filter((line) => /^[PV]\d/.test(line));
	const { real } = runWin32(comspec);
	let differences = firstDifferences(real, digestLines);
	assert.deepEqual(differences, [], differences.join("\n"));
	if (process.platform !== "win32") {
		// The cmd.exe line ran through /bin/sh: run.cmd received its arguments intact (batch quoting is sh quoting here).
		assert.ok(nodeLines.includes('SYNC-CMD [0,"a b|c|","","-"]'), nodeOutput.slice(-600));
		assert.ok(nodeLines.includes('SYNC-CMD-TUPLE [0,"tuple|"]'), nodeOutput.slice(-600));
		assert.ok(nodeLines.includes('ASYNC-CMD [0,"x y|z|"]'), nodeOutput.slice(-600));
		assert.ok(nodeLines.includes('SYNC-HOST [0,"x y|z|","-"]'), nodeOutput.slice(-600));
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
	const outDir = join(root, "out", "cross-spawn-lite");
	mkdirSync(outDir, { recursive: true });
	const exe = join(outDir, process.platform === "win32" ? "cross-spawn-lite-native.exe" : "cross-spawn-lite-native");
	const build = spawnSync(bin, ["build", nativeEntry, "-o", exe], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, PATH: `${dirname(bin)}${delimiter}${process.env.PATH}` },
		shell: process.platform === "win32",
		stdio: ["ignore", "pipe", "pipe"],
	});
	assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
	const native = execFileSync(exe, [], { cwd, env: corpusEnv(comspec), encoding: "utf8", maxBuffer: 256 << 20 });
	differences = firstDifferences(nodeLines, native.split("\n"));
	assert.deepEqual(differences, [], differences.join("\n"));
	assert.equal(native, nodeOutput);
});
