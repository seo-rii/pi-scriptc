import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { benchmarkScenario, summarize } from "../bench/runner.mjs";
import { treeRssKiB } from "../bench/rss.mjs";
import { binaries, root, runScenario } from "./conformance/harness.mjs";

test("median and nearest-rank p95 preserve the original sample order", () => {
	const samples = [100, ...Array.from({ length: 19 }, (_, i) => i + 1)];
	const summary = summarize(samples);
	assert.equal(summary.medianMs, 10.5);
	assert.equal(summary.p95Ms, 19);
	assert.equal(summary.samplesMs[0], 100);
	assert.equal(summarize([2, 1, 7]).medianMs, 2);
	for (const invalid of [[], [0], [-1], [NaN], [Infinity]]) assert.throws(() => summarize(invalid));
	assert.deepEqual(summarize([5], [8, 3, 7, 4]).peakRssKiB, { median: 5.5, p95: 8, samples: [8, 3, 7, 4] });
	assert.throws(() => summarize([5], [0]));
});

test("tree RSS includes descendants of any thread once and tolerates exits during a poll", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-proc-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	function task(pid, rss, threads) {
		for (const [tid, children] of Object.entries(threads)) {
			const base = join(dir, String(pid), "task", tid);
			mkdirSync(base, { recursive: true });
			if (children !== null) writeFileSync(join(base, "children"), children);
		}
		writeFileSync(join(dir, String(pid), "status"), `VmHWM:\t99999 kB\nVmRSS:\t${rss} kB\n`);
	}
	task(1, 1024, { 1: "2 42 ", 3: "2 4 ", 7: null });
	task(2, 256, { 2: "5 " });
	task(4, 128, { 4: "" });
	task(5, 64, { 5: "" });
	writeFileSync(join(dir, "2/cmdline"), "node\0/pi-ext-host.mjs\0");
	const hosts = [];
	assert.equal(treeRssKiB(1, dir, (pid, argv) => {
		if (argv.includes("/pi-ext-host.mjs")) hosts.push(pid);
	}), 1472);
	assert.deepEqual(hosts, ["2"]);
	assert.equal(treeRssKiB(42, dir), 0);
});

function result(runtime, ...times) {
	const build = { scriptcVersion: "2", upstreamSha: "abc", stageDigest: "same" };
	return {
		work: root,
		runs: times.map((wallMs) => ({
			wallMs,
			exitCode: 0,
			records: [{ type: "done" }],
			manifest: { runtime, piVersion: "1", build },
		})),
		requests: [],
		sessions: {},
		files: {},
	};
}

test("pairs alternate, validate warmups, and sum the worker processes of each measured run", async () => {
	const order = [];
	const checked = [];
	const scenario = { name: "two-steps", check: (r) => checked.push(r.runs[0].manifest.runtime) };
	const row = await benchmarkScenario(scenario, { warmup: 1, runs: 2, memory: true }, (runtime) => {
		order.push(runtime);
		const r = result(runtime, order.length <= 2 ? 999 : runtime === "node" ? 30 : 10, 10);
		r.runs[0].peakRssKiB = order.length <= 2 ? 999 : 128;
		r.runs[1].peakRssKiB = 256;
		return r;
	});
	assert.deepEqual(order, ["native", "node", "node", "native", "native", "node"]);
	assert.deepEqual(checked, order);
	assert.deepEqual(row.node.samplesMs, [40, 40]);
	assert.deepEqual(row.native.samplesMs, [20, 20]);
	assert.equal(row.speedup, 2);
	assert.deepEqual(row.native.peakRssKiB.samples, [256, 256]);
	assert.deepEqual(row.node.peakRssKiB.samples, [256, 256]);
});

test("warm RPC excludes startup for every worker and retains individual follow-up latencies", async () => {
	const scenario = { name: "rpc", warmRpc: true, rpc: [{}, {}, {}], check() {} };
	const row = await benchmarkScenario(scenario, { warmup: 0, runs: 2, memory: true }, (runtime) => {
		const r = result(runtime, 501);
		r.runs[0].rpcMs = [400, 3, 7];
		r.runs[0].peakRssKiB = 128;
		return r;
	});
	assert.equal(row.metric, "rpc-turn");
	assert.deepEqual(row.node.samplesMs, [3, 7, 3, 7]);
	assert.equal(row.native.medianMs, 5);
	assert.deepEqual(row.native.peakRssKiB.samples, [128, 128]);
});

test("each RPC prompt waits for a new agent_settled, even when every predicate is identical", async (t) => {
	const work = mkdtempSync(join(tmpdir(), "pi-rpc-test-"));
	const original = binaries.node;
	t.after(() => {
		binaries.node = original;
		rmSync(work, { recursive: true, force: true });
	});
	binaries.node = join(work, "echo.mjs");
	writeFileSync(binaries.node, `
		import { createInterface } from "node:readline";
		for await (const line of createInterface({ input: process.stdin })) {
			console.log(JSON.stringify({ type: "agent_settled", id: JSON.parse(line).id }));
		}
	`);
	const rpc = Array.from({ length: 3 }, () => ({
		// A stale match would send the third prompt before the second reply, repeating id 1.
		send: (records) => ({ id: records.length }),
		until: (record) => record.type === "agent_settled",
	}));
	const { runs: [run] } = await runScenario("node", { name: "rpc", args: [], turns: [], rpc }, work);
	assert.equal(run.exitCode, 0, run.stderr);
	assert.deepEqual(run.records.map((r) => r.id), [0, 1, 2]);
	assert.equal(run.rpcMs.length, 3);
});

test("a failed check, mismatched build, or different output invalidates even a warmup", async () => {
	const options = { warmup: 1, runs: 1 };
	const scenario = { name: "example", check() {} };
	for (const [change, expected] of [
		[(r) => { r.runs[0].exitCode = 3; }, /warmup 1 \(native\)/],
		[(r) => { r.runs[0].manifest.runtime = "node"; }, /unexpected worker runtime/],
		[(r) => { r.runs[0].manifest.build.stageDigest = "other"; }, /worker builds differ/],
		[(r) => { r.files.extra = "content"; }, /warmup 1: Node and native differ at \$\.files\.extra/],
	]) {
		await assert.rejects(benchmarkScenario(scenario, options, (runtime) => {
			const r = result(runtime, 1);
			if (runtime === "native") change(r);
			return r;
		}), expected);
	}
});

test("CLI rejects invalid selections and missing workers without publishing a report", () => {
	for (const [flag, expected] of [
		["--runs=0", /--runs/],
		["--warmup=1.5", /--warmup/],
		["--scenario=typo", /unknown scenario/],
		["--scenario=print", /build-worker.mjs/],
	]) {
		const child = spawnSync(process.execPath, [join(root, "scripts/benchmark.mjs"), flag], {
			env: { ...process.env, PI_SCRIPTC_OUT: join(root, "package.json") },
			encoding: "utf8",
		});
		assert.equal(child.status, 1);
		assert.match(child.stderr, expected);
	}
});
