import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openCheckpoint, roundNumbers } from "../bench/native-plugins/checkpoint.mjs";
import { afterToolMemory, check, comparison, defaultCaseNames, expectedHosts, makeScenario, setupMode } from "../bench/native-plugins/scenarios.mjs";
import { root } from "./conformance/harness.mjs";

test("resuming a pass repeats warmups and keeps the original round numbers", () => {
	assert.deepEqual([...roundNumbers(2, 4, 0)], [-2, -1, 0, 1, 2, 3]);
	assert.deepEqual([...roundNumbers(2, 4, 2)], [-2, -1, 2, 3]);
	assert.deepEqual([...roundNumbers(1, 2, 2)], []);
	assert.throws(() => [...roundNumbers(1, 2, 3)]);
});

test("a checkpoint requires identical inputs, run order and checked outputs", (t) => {
	const work = mkdtempSync(join(tmpdir(), "pi-rounds-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const output = join(work, "report.json");
	const plan = [makeScenario("hook", ["stock", "native"]), makeScenario("rpc-500", ["native", "static"])];
	const inputs = { runs: 4, artifacts: { worker: "a" } };
	const report = { ...inputs, start: "then", scenarios: [{ name: "hook" }] };
	const current = { name: "rpc-500", order: { time: [["native", "static"]] }, samples: { native: { time: [1] } } };
	const references = new Map([[true, { answer: "checked" }]]);
	const fresh = openCheckpoint(output, work, inputs, plan);
	assert.equal(fresh.previous, undefined);
	fresh.check(references);
	fresh.save(report, current);
	current.samples.native.time.push(2); // A partial round in memory is lost on interruption.
	assert.ok(!existsSync(output));
	assert.throws(() => openCheckpoint(output, work, { ...inputs, runs: 3 }, plan), /inputs/);
	assert.throws(() => openCheckpoint(output, work, { ...inputs, artifacts: { worker: "b" } }, plan), /inputs/);
	assert.throws(() => openCheckpoint(output, work, inputs, [plan[0], makeScenario("rpc-500", ["static", "native"])]), /inputs/);
	const resumed = openCheckpoint(output, work, inputs, plan);
	assert.deepEqual(resumed.previous, report);
	assert.deepEqual(resumed.current.samples.native.time, [1]);
	assert.throws(() => resumed.check(new Map([[true, { answer: "different" }]])), /outputs/);
	resumed.check(references);
	assert.equal(resumed.current, undefined);
	resumed.check(new Map([[true, { answer: "next scenario" }]]));
	resumed.save(report, current);
	const partial = output + ".partial";
	writeFileSync(partial, readFileSync(partial, "utf8").replace("[1,2]", "[1,3]"));
	assert.throws(() => openCheckpoint(output, work, inputs, plan), /checksum/);
	resumed.finish();
	assert.ok(!existsSync(partial));
});

test("500 RPC prompts are opt-in and run one tool per prompt, unlike the 500-model workload", () => {
	assert.ok(!defaultCaseNames.includes("rpc-500"));
	assert.equal(makeScenario("rpc-long").rpc.length, 150);
	assert.equal(makeScenario("rpc-500-models").rpc.length, 20);
	const { rpc, turns, prompts } = makeScenario("rpc-500");
	assert.equal(rpc.length, 500);
	assert.equal(turns.length, 1000);
	assert.equal(new Set(rpc.map(({ send }) => send.id)).size, 500);
	for (const [i, { send }] of rpc.entries()) {
		assert.deepEqual(turns[i * 2].toolCalls, [{ id: send.id, name: "word_count", arguments: { text: prompts[i].text } }]);
		assert.deepEqual(turns[i * 2 + 1].text, [prompts[i].answer]);
	}
});

test("selected workers run the same built-in and separate plugins with matching controls", () => {
	const labels = ["before-static", "static", "before-native", "native", "before-none", "none"];
	const scenario = makeScenario("tool", [...labels, "native"]);
	assert.deepEqual(scenario.setups, labels);
	assert.deepEqual(labels.map(setupMode), ["static", "static", "native", "native", "none", "none"]);
	assert.deepEqual(labels.map((label) => expectedHosts(scenario, label)), [0, 0, 1, 1, 0, 0]);
	assert.equal(expectedHosts(makeScenario("unused"), "before-native"), 0);
	assert.deepEqual(makeScenario("tool", ["native"]).setups, ["native"]);
	assert.ok(!makeScenario("tool").setups.includes("before-native"));
	assert.throws(() => makeScenario("tool", ["before-other"]), /Unknown setup/);
	assert.throws(() => makeScenario("two-plugins", ["before-none"]), /unavailable/);
	assert.throws(() => makeScenario("unused", ["before-static"]), /unavailable/);
	assert.throws(() => makeScenario("many-8", ["static"]), /unavailable/);
});

test("long RPC memory comes from the second request of the selected prompts", () => {
	const rows = Array.from({ length: 1000 }, (_, i) => ({ Rss: i + 1 }));
	const long = makeScenario("rpc-long");
	assert.equal(afterToolMemory(makeScenario("tool"), rows), undefined);
	assert.equal(afterToolMemory(makeScenario("rpc"), rows.slice(0, 40)), undefined);
	assert.deepEqual(afterToolMemory(long, rows.slice(0, 300)), { 1: { Rss: 2 }, 20: { Rss: 40 }, 150: { Rss: 300 } });
	assert.throws(() => afterToolMemory(long, rows.slice(0, 299)), /model request/);
	const checkpoints = afterToolMemory(makeScenario("rpc-500"), rows);
	assert.equal(checkpoints[250].Rss, 500);
	assert.equal(checkpoints[500].Rss, 1000);
});

test("the no-plugin control must still answer every scripted tool call with the expected error", () => {
	const scenario = makeScenario("tool");
	const tools = ["read", "bash", "edit", "write"].map((name) => ({ function: { name } }));
	const error = { role: "tool", tool_call_id: "wc-1", content: "Tool word_count not found" };
	const requests = [{ body: { tools } }, { body: { tools, messages: [error] } }];
	const records = [{ type: "tool_execution_end", toolCallId: "wc-1", isError: true }];
	const result = { requests, runs: [{ exitCode: 0, rpcMs: [], records }] };
	check(scenario, "before-none", result);
	error.content = "wrong";
	assert.throws(() => check(scenario, "none", result), assert.AssertionError);
});

test("RPC comparison keeps changed history even when the last two messages still match", () => {
	const result = {
		work: root, runs: [{ records: [], exitCode: 0 }], files: {}, sessions: {},
		requests: [["system", "user"], ["system", "user", "assistant", "tool"]].map((messages) => ({ body: { messages } })),
	};
	const scenario = makeScenario("rpc");
	const original = comparison(scenario, result);
	assert.deepEqual(original.requests[1].body.messages, { append: ["assistant", "tool"] });
	result.requests[1].body.messages[1] = "different";
	assert.notDeepEqual(comparison(scenario, result), original);
});

test("a reduced worker rejects comparisons that require unavailable features before starting", {
	skip: process.platform !== "linux" || process.arch !== "x64",
}, (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bench-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "native"));
	writeFileSync(join(dir, "native", "build.json"), JSON.stringify({ variant: "headless-no-node", target: "x86_64-linux-gnu" }));
	for (const [scenario, setup, error] of [
		["tool", "dynamic", /requires a Node host in --after/],
		["tui-regular", "native", /requires a terminal in --after/],
	]) {
		const result = spawnSync(process.execPath, [join(root, "bench/native-plugins/compare.mjs"), "--scenario", scenario,
			"--setup", setup, "--after", dir, "--plugins", dir, "--output", join(dir, "out.json")], { encoding: "utf8" });
		assert.equal(result.status, 1);
		assert.match(result.stderr, error);
	}
});

test("the report pairs each before setup with its counterpart and accepts single setups", (t) => {
	const work = mkdtempSync(join(tmpdir(), "pi-native-report-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const path = join(work, "report.json");
	const sample = (ms) => ({
		time: [{ rpcMs: [999, ms, ms] }],
		memory: [{ peakKiB: { Rss: 1024, Pss: 1024, HostRss: 0 }, hosts: 0, cpuMs: 123.4 }],
	});
	const samples = {
		before: sample(14), dynamic: sample(10), "before-static": sample(7), static: sample(5),
		"before-native": sample(9), native: sample(6), "before-none": sample(5), none: sample(4),
	};
	const long = sample(6);
	long.time[0].rpcMs = [999, ...Array(129).fill(2), ...Array(20).fill(42)];
	const checkpoint = { WorkerRss: 2048, HostRss: 1024, Rss: 3072, Pss: 2560 };
	long.memory[0].afterToolKiB = { 1: checkpoint, 20: checkpoint, 150: checkpoint };
	writeFileSync(path, JSON.stringify({
		pi: "fixture", host: {}, artifacts: { workers: { after: { exe: { bytes: 1024 }, pgoNativePlugin: true } }, plugins: {} },
		scenarios: [
			{ name: "rpc", samples },
			{ name: "solo", samples: { static: sample(3) } },
			{ name: "unpaired", samples: { "before-none": sample(6), "before-native": sample(8), stock: sample(9) } },
			{ name: "rpc-long", samples: { native: long } },
		],
	}));
	const report = execFileSync(process.execPath, [join(root, "bench/native-plugins/report.mjs"), path], { encoding: "utf8" });
	assert.match(report, /`before` \| `dynamic` \| 14\.0 \| 14\.0 \| \+4\.0/);
	assert.match(report, /`before-static` \| `static` \| 7\.0 \| 7\.0 \| \+2\.0/);
	assert.match(report, /`before-native` \| `native` \| 9\.0 \| 9\.0 \| \+3\.0/);
	assert.match(report, /`before-none` \| `none` \| 5\.0 \| 5\.0 \| \+1\.0/);
	assert.match(report, /\| `none` \|  \| 4\.0 \| 4\.0 \|  \|/);
	assert.match(report, /\| `before-none` \|  \| 6\.0 \| 6\.0 \|  \|/);
	assert.match(report, /`static` \| 3\.0 \| 3\.0/);
	assert.match(report, /Session CPU ms/);
	assert.match(report, /123\.4/);
	assert.match(report, /native plugin training/);
	assert.match(report, /`native` \| 2–20 \| 2\.0 \| 20 \| 2\.0 \| 1\.0 \| 3\.0 \| 2\.5/);
	assert.match(report, /`native` \| 131–150 \| 42\.0 \| 150 /);
	assert.doesNotMatch(report, /\+3\.0 \[/, "a single pair has no bootstrap interval");
	assert.doesNotMatch(report, /NaN/);
});
