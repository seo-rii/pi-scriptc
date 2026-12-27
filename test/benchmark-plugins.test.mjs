import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPluginResult, measurePlugins, pluginFiles, pluginScenario, runOrder } from "../bench/plugins.mjs";
import { root, runScenario, startServer } from "./conformance/harness.mjs";

const modes = ["stock", "dynamic", "static"];
const controls = ["stock-none", "native-none"];
const hook = "The word_count tool counts words exactly; prefer it to estimating.";
const text = (value) => [{ type: "text", text: value }];

function result({ name, mode, plugins, prompts, rpc }, wallMs = 20) {
	const records = [], requests = [];
	const messages = [{ role: "system", content: plugins.length ? hook : "Benchmark fixture." }];
	const tools = ["read", "bash", "edit", "write", ...(plugins.length ? ["word_count"] : [])].map((name) => ({ function: { name } }));
	function request(...entries) {
		messages.push(...entries);
		requests.push({ body: { model: "fixture-model", tools, messages: messages.slice() } });
	}
	for (const p of prompts) {
		if (rpc) records.push({ type: "response", id: p.id, command: "prompt", success: true });
		request({ role: "user", content: text(p.prompt) });
		const start = mode.startsWith("stock") ? { content: [] } : { content: text(p.answer), responseId: p.id };
		records.push({ type: "message_start", message: { role: "assistant", stopReason: "pending", ...start } });
		if (name !== "hook") {
			const call = { id: p.id, function: { name: "word_count", arguments: JSON.stringify({ text: p.text }) } };
			request({ role: "assistant", tool_calls: [call] }, { role: "tool", tool_call_id: p.id, content: p.result });
			records.push({ type: "tool_execution_end", toolCallId: p.id, toolName: "word_count", isError: false,
				result: { content: text(p.result), details: { ...p.details } } });
		}
		if (name === "two-plugins") {
			const blocked = 'Path "example.env" is protected';
			request({ role: "tool", tool_call_id: "write-1", content: blocked });
			records.push({ type: "tool_execution_end", toolCallId: "write-1", toolName: "write", isError: true, result: { content: text(blocked) } });
		}
		records.push({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: text(p.answer) } });
		records.push({ type: "agent_settled", aborted: false });
		messages.push({ role: "assistant", content: p.answer });
	}
	const rpcMs = rpc ? [500, 1, 2, 3, 4, 5] : [];
	return { work: root, runs: [{ exitCode: 0, wallMs, rpcMs, records, peakRssKiB: 128 }], requests, files: {}, sessions: {} };
}

test("three and five modes rotate through every starting position and reverse each pair", () => {
	for (const labels of [modes, [...modes, ...controls]]) {
		for (let i = 0; i < labels.length; i++) {
			const rotation = [...labels.slice(i), ...labels.slice(0, i)];
			assert.deepEqual(runOrder(labels, 2 * i), rotation);
			assert.deepEqual(runOrder(labels, 2 * i + 1), rotation.reverse());
		}
		assert.deepEqual(runOrder(labels, 2 * labels.length), labels);
	}
});

test("explicit plugin flags select the same extensions with discovery disabled", () => {
	const paths = ["-e", pluginFiles["word-count"], "-e", pluginFiles["protected-paths"]];
	for (const mode of [...modes, ...controls]) {
		const control = controls.includes(mode);
		const { args } = pluginScenario(control ? "hook" : "two-plugins", mode);
		assert.ok(args.includes("--no-extensions"));
		const flags = args.flatMap((arg, i) => arg === "-e" || arg === "--static-extensions" ? [arg, args[i + 1]] : []);
		assert.deepEqual(flags, control ? [] : mode === "static" ? ["--static-extensions", "word-count,protected-paths"] : paths);
	}
});

test("hook controls compare separately and only measured workers contribute wall times", async () => {
	const calls = [];
	const row = await measurePlugins("hook", { warmup: 1, runs: 2, memory: false }, (scenario) => {
		calls.push(scenario.mode);
		return result(scenario, calls.length <= 5 ? 999 : 20);
	});
	const labels = [...modes, ...controls];
	assert.deepEqual(row.order, [labels, labels.toReversed()]);
	assert.deepEqual(calls, [...labels, ...row.order.flat()]);
	for (const mode of labels) {
		assert.deepEqual(row[mode].samplesMs, [20, 20]);
		assert.equal(row[mode].peakRssKiB, undefined);
	}
});

test("RPC skips the first turn of every worker but keeps one lifetime peak per measured worker", async () => {
	let calls = 0;
	const row = await measurePlugins("rpc", { warmup: 1, runs: 2, memory: true }, (scenario) => {
		const r = result(scenario);
		r.runs[0].peakRssKiB = ++calls <= 3 ? 999 : 128;
		return r;
	});
	assert.equal(row.metric, "rpc-turn");
	for (const mode of modes) {
		assert.deepEqual(row[mode].samplesMs, [1, 2, 3, 4, 5, 1, 2, 3, 4, 5]);
		assert.deepEqual(row[mode].firstPrompt.samplesMs, [500, 500]);
		assert.deepEqual(row[mode].peakRssKiB.samples, [128, 128]);
	}
});

test("missing or duplicated hooks, wrong tool results and protected writes invalidate a run", () => {
	const scenario = pluginScenario("two-plugins", "static");
	checkPluginResult(scenario, result(scenario));
	for (const change of [
		(r) => { r.requests[0].body.messages[0].content = ""; },
		(r) => { r.requests[0].body.messages[0].content += hook; },
		(r) => { r.requests[1].body.messages.at(-1).content = "wrong"; },
		(r) => { r.runs[0].records.find((e) => e.toolName === "word_count").result.details.words = 0; },
		(r) => { r.runs[0].records.find((e) => e.toolName === "write").isError = false; },
		(r) => { r.files["example.env"] = "fixture"; },
	]) {
		const r = result(scenario);
		change(r);
		assert.throws(() => checkPluginResult(scenario, r), assert.AssertionError);
	}
});

test("warmups still compare assistant start fields beyond content and responseId", async () => {
	await assert.rejects(measurePlugins("tool", { warmup: 1, runs: 1 }, (scenario) => {
		const r = result(scenario);
		if (scenario.mode === "dynamic") r.runs[0].records[0].message.provider = "other";
		return r;
	}), /tool dynamic warmup 1 outputs differ.*provider/);
});

test("invalid CLI options fail before building the stock CLI", () => {
	for (const flag of ["--runs=0", "--warmup=1.5", "--scenario=typo"]) {
		const child = spawnSync(process.execPath, [join(root, "scripts/benchmark-plugins.mjs"), flag], {
			env: { ...process.env, PI_SCRIPTC_OUT: join(root, "package.json") },
			encoding: "utf8",
		});
		assert.equal(child.status, 1);
		assert.match(child.stderr, /--runs|--warmup|unknown scenario/);
	}
});

test("memory-only requests wait for the sampling checkpoint before returning", async (t) => {
	const work = mkdtempSync(join(tmpdir(), "pi-model-checkpoint-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const checkpoint = join(work, "sample");
	const server = await startServer([{ text: ["ok"] }], work, checkpoint);
	t.after(() => server.stop());
	const response = fetch(server.baseUrl + "/chat/completions", { method: "POST", body: "{}" });
	const deadline = performance.now() + 8_000;
	while (!existsSync(checkpoint)) {
		assert.ok(performance.now() < deadline, "model request never reached the checkpoint");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.equal((await server.requests()).length, 1);
	unlinkSync(checkpoint);
	assert.match(await (await response).text(), /"content":"ok"/);
});

test("the PGO comparison requires balanced pairs before building stock Pi", { skip: process.platform !== "linux" || process.arch !== "x64" }, () => {
	for (const flag of ["--runs=3", "--memory=5"]) {
		const child = spawnSync(process.execPath, [join(root, "bench/plugin-pgo/compare.mjs"),
			"--before=a", "--after=b", "--adapter=c", "--output=d", flag], { encoding: "utf8" });
		assert.equal(child.status, 1);
		assert.match(child.stderr, /even run counts/);
	}
});

test("the PGO comparison detects accidental self-comparisons", { skip: process.platform !== "linux" || process.arch !== "x64" }, (t) => {
	const work = mkdtempSync(join(tmpdir(), "pi-pgo-check-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	mkdirSync(join(work, "native"));
	writeFileSync(join(work, "native", "build.json"), JSON.stringify({ variant: "full", target: "x86_64-linux-gnu", pgo: true }));
	writeFileSync(join(work, "native", "pi-native"), "same worker");
	const child = spawnSync(process.execPath, [join(root, "bench/plugin-pgo/compare.mjs"),
		"--before", work, "--after", work, "--adapter", process.execPath, "--output", join(work, "report.json")], { encoding: "utf8" });
	assert.equal(child.status, 1);
	assert.match(child.stderr, /Identical workers require --self-check/);
});

test("a timeout closes the worker pipes held by a measurement wrapper and its child", { skip: process.platform !== "linux" }, async (t) => {
	const work = mkdtempSync(join(tmpdir(), "pi-pgo-timeout-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const result = await runScenario("native", { name: "timeout", args: [], turns: [], timeoutMs: 1_000 }, work, undefined, {
		prefix: ["/bin/sh", "-c", 'echo ready >&2; /bin/sleep 10 & wait'],
	});
	const [run] = result.runs;
	assert.equal(run.signal, "SIGKILL");
	assert.match(run.stderr, /ready/);
	assert.ok(run.wallMs < 8_000, "descendant held the output pipes open");
});
