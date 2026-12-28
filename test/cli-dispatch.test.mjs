import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { binaries } from "./conformance/harness.mjs";

function sandbox(t, runtime) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-dispatch-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const agent = join(cwd, "private");
	const manifest = join(cwd, "manifest.json");
	mkdirSync(agent);
	function run(args, node = process.execPath) {
		const result = spawnSync(runtime === "native" ? binaries.native : process.execPath,
			runtime === "native" ? args : [binaries.node, ...args], {
				cwd, timeout: 20_000, encoding: "utf8",
				env: {
					HOME: cwd, USERPROFILE: cwd, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
					PI_CODING_AGENT_DIR: join(cwd, "unused"), PI_OFFLINE: "1", PI_SCRIPTC_NODE: node, NO_COLOR: "1",
				},
			});
		assert.ifError(result.error);
		assert.equal(result.signal, null);
		return result;
	}
	return { run, agent, manifest, missing: join(cwd, "no-node") };
}

for (const runtime of ["node", "native"]) {
	const skip = !existsSync(binaries[runtime]) && !(runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1");

	test(runtime + " handles help and piped --resume before starting an optional host", { skip }, (t) => {
		const { run, missing } = sandbox(t, runtime);
		const help = run(["--help"], missing);
		assert.equal(help.status, 0, help.stderr);
		for (const flag of ["--resume", "--fork", "--export", "--node-tui", "auth login"]) assert.ok(help.stdout.includes(flag));
		const nonterminal = run(["--node-tui", "-p", "hello"], missing);
		assert.equal(nonterminal.status, 1);
		assert.match(nonterminal.stderr, /--node-tui requires an interactive terminal/);
		const result = run(["--resume", "-p", "test"], missing);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /--resume requires an interactive terminal.*--session/);
		const auth = run(["auth", "login", "openai-codex", "--no-browser"], missing);
		assert.equal(auth.status, 1);
		assert.match(auth.stderr, /PI_SCRIPTC_NODE/);
	});

	test(runtime + " handles package commands and never sends them to a model", { skip }, (t) => {
		const { run, missing } = sandbox(t, runtime);
		const plugin = join(t.name.replaceAll(" ", "-"), "missing");
		assert.match(run(["list"], missing).stdout, /No packages installed/);
		for (const [args, message] of [
			[["install"], /install needs a source/],
			[["install", plugin], /Path does not exist/],
			[["remove", plugin], /No matching package found/],
			[["install", "--global", plugin], /Unexpected argument --global for install/],
			[["list", plugin], /Unexpected argument .* for list/],
		]) {
			const result = run(args, missing);
			assert.equal(result.status, 1, args.join(" "));
			assert.match(result.stderr, message);
		}
	});

	test(runtime + " isolates auth arguments and honors --agent-dir without writing a manifest", { skip }, (t) => {
		const { run, agent, manifest } = sandbox(t, runtime);
		writeFileSync(join(agent, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "local-only-key" } }));
		const args = ["--run-manifest", manifest, "--agent-dir", agent, "auth"];
		const check = run([...args, "check", "--provider", "openai", "--json", "--no-refresh"]);
		assert.equal(check.status, 0, check.stderr);
		assert.equal(JSON.parse(check.stdout).status, "ready");
		assert.doesNotMatch(check.stdout + check.stderr, /local-only-key/);
		const login = run([...args, "login", "anthropic", "--api-key"]);
		assert.notEqual(login.status, 0);
		assert.match(login.stderr, /requires an interactive terminal/);
		assert.equal(existsSync(manifest), false);
		const list = run(["--agent-dir", agent, "--list-models", "gpt-4o"]);
		assert.equal(list.status, 0, list.stderr);
		assert.match(list.stdout, /gpt-4o/);
	});

	test(runtime + " does not launch Node for a different account or an inline key", { skip }, (t) => {
		const { run, agent, manifest, missing } = sandbox(t, runtime);
		writeFileSync(join(agent, "auth.json"), JSON.stringify({
			anthropic: { type: "oauth", access: "local-access", refresh: "local-refresh", expires: 1 },
		}));
		writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
			local: { api: "openai-completions", apiKey: "local-key", baseUrl: "http://127.0.0.1:9", models: [{ id: "test" }] },
		} }));
		const args = ["--agent-dir", agent, "--mode", "rpc", "--no-session", "--no-extensions", "--run-manifest", manifest];
		for (const selection of [
			["--model", "local/test"],
			["--model", "openai/gpt-4o", "--api-key", "synthetic-key"],
			["--provider", "anthropic", "--model", "claude-sonnet-4-6", "--api-key", "synthetic-key"],
		]) {
			const result = run([...args, ...selection], missing);
			assert.equal(result.status, 0, result.stderr);
			const info = readFileSync(manifest, "utf8");
			assert.doesNotMatch(info, /synthetic-key|local-access|local-refresh/);
			assert.equal(JSON.parse(info).runtime, runtime);
		}
	});
}
