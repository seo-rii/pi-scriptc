// Drive Pi's actual device code flow in an empty home. Mock only the provider HTTP calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { binaries } from "./conformance/harness.mjs";

const hasPty = process.platform === "linux" &&
	spawnSync("script", ["--version"], { encoding: "utf8" }).stdout?.includes("util-linux");
const fixture = new URL("./fixtures/oauth-device.mjs", import.meta.url);
const provider = "kimi-coding";

for (const runtime of ["node", "native"]) {
	const required = runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1";
	test(`${runtime} signs in via OAuth device code, checks, refreshes and logs out offline`, {
		skip: !hasPty || (!required && !existsSync(binaries[runtime])),
	}, (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-oauth-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const env = {
			HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, PATH: process.env.PATH, SHELL: "/bin/sh", NO_COLOR: "1",
			PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_OFFLINE: "1", PI_SCRIPTC_NODE: process.execPath,
			WORKER: binaries[runtime], NODE_OPTIONS: "--import=" + fixture.href, KIMI_CODE_OAUTH_HOST: "https://oauth.invalid",
		};
		const auth = join(env.PI_CODING_AGENT_DIR, "auth.json");
		const stored = () => JSON.parse(readFileSync(auth, "utf8"));
		const events = () => readFileSync(join(cwd, "events.txt"), "utf8").trim().split("\n");

		function run(status, command, args) {
			const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 15_000 });
			assert.ifError(result.error);
			assert.ok(!/fake-(?:device|access|renewed|refresh)/.test(result.stdout + result.stderr), "credential printed by CLI");
			assert.equal(result.status, status, (result.stderr + result.stdout).slice(-450));
			return result.stdout;
		}

		// Login requires a terminal. Keep browser launchers off the child PATH as well.
		const command = runtime === "native" ? '"$WORKER"' : '"$PI_SCRIPTC_NODE" "$WORKER"';
		const signIn = (status) => run(status, "script", [
			"-qefc", `PATH="$HOME" exec ${command} auth login kimi-coding --no-browser`, "/dev/null",
		]);
		const authCommand = (status, ...args) => runtime === "native"
			? run(status, binaries.native, ["auth", ...args])
			: run(status, process.execPath, [binaries.node, "auth", ...args]);

		const login = signIn(0);
		assert.match(login, /DEMO-CODE/);
		assert.match(login, /Credentials saved/);
		const state = stored();
		assert.equal(state[provider].type, "oauth");
		assert.deepEqual(events(), ["device", "poll"]);

		// A read-only check must leave even an expired credential alone.
		state[provider].expires = 1;
		writeFileSync(auth, JSON.stringify(state));
		const check = ["check", "--provider", provider, "--json"];
		const ready = { provider, status: "ready", authType: "oauth" };
		assert.deepEqual(JSON.parse(authCommand(0, ...check, "--no-refresh")), ready);
		assert.equal(stored()[provider].expires, 1);
		assert.deepEqual(events(), ["device", "poll"]);
		assert.deepEqual(JSON.parse(authCommand(0, ...check)), ready);
		assert.ok(stored()[provider].expires > Date.now());
		assert.deepEqual(events(), ["device", "poll", "refresh"]);

		// Use the saved account for a non-interactive request. Only the device
		// and model endpoints on the test domain are handled by our preload.
		writeFileSync(join(env.PI_CODING_AGENT_DIR, "models.json"), JSON.stringify({
			providers: { [provider]: { baseUrl: env.KIMI_CODE_OAUTH_HOST + "/v1" } },
		}));
		const manifest = join(cwd, "run.json");
		const args = ["-p", "--no-session", "--no-extensions", "--no-context-files", "--run-manifest", manifest,
			"--model", provider + "/k3", "hello"];
		const reply = runtime === "native"
			? run(0, binaries.native, args)
			: run(0, process.execPath, [binaries.node, ...args]);
		assert.equal(reply.trim(), "Signed in");
		const runInfo = readFileSync(manifest, "utf8");
		assert.equal(JSON.parse(runInfo).runtime, "node-cli");
		assert.doesNotMatch(runInfo, /fake-/);
		assert.deepEqual(events(), ["device", "poll", "refresh", "prompt"]);

		authCommand(0, "logout", provider);
		assert.ok(!stored()[provider]);
		assert.equal(JSON.parse(authCommand(1, ...check, "--no-refresh")).status, "not_ready");
		env.PI_TEST_DENY = "1";
		assert.match(signIn(1), /denied/);
		assert.ok(!stored()[provider]);
		assert.deepEqual(events(), ["device", "poll", "refresh", "prompt", "device", "poll"]);
	});
}
