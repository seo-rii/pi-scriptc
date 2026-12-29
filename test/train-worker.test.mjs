import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { variants } from "../scripts/variants.mjs";
import { binaries, nativeVariant, root } from "./conformance/harness.mjs";

const skip = (process.platform !== "linux" && "PGO is Linux-only") ||
	(!(process.env.PI_SCRIPTC_RUNTIMES ?? "native").split(",").includes("native") && "native runtime disabled") ||
	(process.env.PI_SCRIPTC_REQUIRE_NATIVE !== "1" && (process.env.PI_SCRIPTC_SKIP_NATIVE || !existsSync(binaries.native)));
const skipHost = skip || (!variants[nativeVariant()].nodeHosts && "this variant has no extension host");

test("native plugin training is opt-in and requires PGO", () => {
	const result = spawnSync(process.execPath, [
		join(root, "scripts/build-worker.mjs"), "--pgo-native-plugin", "--node-only", "--out", join(root, "package.json"),
	], { encoding: "utf8" });
	assert.ifError(result.error);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /--pgo-native-plugin requires --pgo/);
});

function trainingDir(t) {
	// Mirror the instrumented build's scratch directory. Only the worker lives here.
	const dir = mkdtempSync(join(tmpdir(), "pi-pgo-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "native"));
	symlinkSync(binaries.native, join(dir, "native/pi-native"));
	return dir;
}

function train(dir, group, host = binaries.extHost) {
	const result = spawnSync(process.execPath, [join(root, "scripts/train-worker.mjs"), group], {
		cwd: dir, encoding: "utf8", timeout: 75_000,
		env: {
			HOME: dir, TMPDIR: dir, PATH: "", LANG: "C.UTF-8",
			PI_SCRIPTC_OUT: dir, PI_PACKAGE_DIR: join(dirname(binaries.native), "pi-package"),
			PI_SCRIPTC_EXT_HOST: host, PI_SCRIPTC_NODE: group === "plugin" ? join(dir, "missing-node") : process.execPath,
			LLVM_PROFILE_FILE: join(dir, "%p.profraw"),
		},
	});
	assert.ifError(result.error);
	return result;
}

test("plugin PGO training uses the supplied host with an empty PATH and rejects a missing host", { skip: skipHost }, (t) => {
	const dir = trainingDir(t);
	const success = train(dir, "plugin");
	assert.equal(success.status, 0, success.stderr);
	const failure = train(dir, "plugin", join(dir, "missing-host.mjs"));
	assert.equal(failure.status, 1, "training must fail if the extension never ran");
});

test("native plugin PGO training uses the executable and rejects a JavaScript fallback", { skip }, (t) => {
	const dir = trainingDir(t);
	const plugin = join(dir, "route-label");
	execFileSync(process.execPath, [
		join(root, "scripts/plugin.mjs"), "build", join(root, "test/fixtures/extensions/route-label.ts"), "-o", plugin,
	], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
	const success = train(dir, "native-plugin");
	assert.equal(success.status, 0, success.stderr);
	rmSync(join(plugin, "pi-plugin"));
	const failure = train(dir, "native-plugin");
	assert.equal(failure.status, 1, "training must fail even when Node and the JavaScript entry are available");
});
