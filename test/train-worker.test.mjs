import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { variants } from "../scripts/variants.mjs";
import { binaries, nativeVariant, root } from "./conformance/harness.mjs";

const skip = (process.platform !== "linux" && "PGO is Linux-only") ||
	(!variants[nativeVariant()].nodeHosts && "this variant has no extension host") ||
	(!(process.env.PI_SCRIPTC_RUNTIMES ?? "native").split(",").includes("native") && "native runtime disabled") ||
	(process.env.PI_SCRIPTC_REQUIRE_NATIVE !== "1" && (process.env.PI_SCRIPTC_SKIP_NATIVE || !existsSync(binaries.native)));

test("plugin PGO training uses the supplied host with an empty PATH and rejects a missing host", { skip }, (t) => {
	// Mirror the instrumented build's scratch directory. Only the worker lives here.
	const dir = mkdtempSync(join(tmpdir(), "pi-pgo-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "native"));
	symlinkSync(binaries.native, join(dir, "native/pi-native"));
	function train(host) {
		const result = spawnSync(process.execPath, [join(root, "scripts/train-worker.mjs"), "plugin"], {
			cwd: dir, encoding: "utf8", timeout: 75_000,
			env: {
				HOME: dir, TMPDIR: dir, PATH: "", LANG: "C.UTF-8",
				PI_SCRIPTC_OUT: dir, PI_PACKAGE_DIR: join(dirname(binaries.native), "pi-package"),
				PI_SCRIPTC_EXT_HOST: host, PI_SCRIPTC_NODE: join(dir, "missing-node"),
				LLVM_PROFILE_FILE: join(dir, "%p.profraw"),
			},
		});
		assert.ifError(result.error);
		return result;
	}
	const success = train(binaries.extHost);
	assert.equal(success.status, 0, success.stderr);
	const failure = train(join(dir, "missing-host.mjs"));
	assert.equal(failure.status, 1, "training must fail if the extension never ran");
});
