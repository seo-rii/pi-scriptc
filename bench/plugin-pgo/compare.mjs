// Linux x64 diagnostic. Compare two builds and the stock CLI against identical held-out plugins.
// Keep timing and /proc inspection in separate passes so the sampler never blocks a timed worker.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { cases, checkPluginResult, pluginComparison, pluginFiles, pluginScenario, runOrder } from "../plugins.mjs";
import { summarize } from "../runner.mjs";
import { buildStockPi } from "../../scripts/build-stock-pi.mjs";
import { firstDifference, root, runScenario, sha256File } from "../../test/conformance/harness.mjs";

const { values } = parseArgs({ options: {
	before: { type: "string" }, after: { type: "string" }, adapter: { type: "string" }, output: { type: "string" },
	runs: { type: "string", default: "20" }, memory: { type: "string", default: "12" },
	warmup: { type: "string", default: "2" }, scenario: { type: "string", multiple: true },
	"self-check": { type: "boolean", default: false }, help: { type: "boolean" },
} });
if (values.help) {
	console.log("node bench/plugin-pgo/compare.mjs --before DIR --after DIR --adapter FILE --output JSON");
	console.log("  [--runs 20] [--memory 12] [--warmup 2] [--scenario NAME ...]");
	console.log("  --self-check requires identical workers to measure benchmark noise.");
	console.log("Available scenarios: " + cases.join(", "));
	process.exit(0);
}
assert.equal(process.platform + "-" + process.arch, "linux-x64");
for (const flag of ["before", "after", "adapter", "output"]) assert.ok(values[flag], "Missing --" + flag);
for (const flag of ["runs", "memory", "warmup"]) {
	assert.ok(/^[1-9]\d*$/.test(values[flag]) && Number.isSafeInteger(Number(values[flag])), "Invalid --" + flag);
}
const runs = Number(values.runs);
const memory = Number(values.memory);
const warmup = Number(values.warmup);
assert.ok(runs % 2 === 0 && memory % 2 === 0, "Use even run counts for balanced pairs");
const scenarios = [...new Set(values.scenario ?? cases)];
for (const name of scenarios) assert.ok(cases.includes(name), "Unknown scenario " + name);
const output = resolve(values.output);
const partial = output + ".partial";
assert.ok(!fs.existsSync(output) && !fs.existsSync(partial), "Use a fresh report path");
const adapter = fs.realpathSync(values.adapter);
const probe = join(import.meta.dirname, "memory.py");
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const workers = {};
for (const name of ["before", "after"]) {
	const dir = resolve(values[name], "native");
	const { variant, target, pgo } = read(join(dir, "build.json"));
	assert.ok(pgo && ["full", "headless"].includes(variant) && target === "x86_64-linux-gnu");
	workers[name] = { variant, exe: join(dir, "pi-native"), host: join(dir, "pi-ext-host.mjs") };
}
assert.equal(workers.before.variant, workers.after.variant);
const identical = sha256File(workers.before.exe) === sha256File(workers.after.exe);
assert.equal(identical, values["self-check"], identical ? "Identical workers require --self-check" : "Different workers in self-check");
assert.equal(sha256File(workers.before.host), sha256File(workers.after.host), "Different extension hosts");
const stage = read(join(root, ".stage/stage-manifest.json"));
const stageDigest = createHash("sha256").update(JSON.stringify(stage)).digest("hex");
const scriptc = read(join(root, "toolchain/package.json")).dependencies.scriptc;
assert.equal(sha256File(pluginFiles["protected-paths"]),
	sha256File(join(root, ".stage/pi/packages/coding-agent/examples/extensions/protected-paths.ts")));

function directoryDigest(dir) {
	const hash = createHash("sha256");
	for (const file of fs.readdirSync(dir, { recursive: true }).sort()) {
		if (fs.statSync(join(dir, file)).isFile()) hash.update(file + "\0" + sha256File(join(dir, file)) + "\n");
	}
	return hash.digest("hex");
}

function runtimeAssets(worker) {
	const dir = dirname(worker.exe);
	return {
		host: sha256File(worker.host), build: sha256File(join(dir, "build.json")),
		package: directoryDigest(join(dir, "pi-package")),
		icu: fs.readdirSync(dir).filter((file) => /^icudt.*\.dat$/.test(file)).sort()
			.map((file) => [file, sha256File(join(dir, file))]),
	};
}

function artifacts(stock) {
	const runtime = runtimeAssets(workers.before);
	assert.deepEqual(runtimeAssets(workers.after), runtime, "Different runtime assets");
	const files = {
		before: workers.before.exe, after: workers.after.exe, adapter, node: process.execPath,
		...pluginFiles,
	};
	const sources = [
		"bench/plugin-pgo/api.ts", "bench/plugin-pgo/tsconfig.json", "bench/plugin-pgo/compare.mjs",
		"bench/plugin-pgo/native-host.ts", "bench/plugin-pgo/memory.py",
		"bench/plugins.mjs", "bench/runner.mjs", "scripts/build-stock-pi.mjs", "test/conformance/harness.mjs",
		"test/fixtures/openai-server.mjs", "scripts/build-worker.mjs", "scripts/train-worker.mjs",
		"test/fixtures/extensions/route-label.ts"];
	return {
		stockBundle: directoryDigest(dirname(stock.cli)), runtime,
		files: Object.fromEntries(Object.entries(files).map(([name, file]) =>
			[name, { bytes: fs.statSync(file).size, sha256: sha256File(file) }])),
		sources: Object.fromEntries(sources.map((file) => [file, sha256File(join(root, file))])),
	};
}

function configurations(name) {
	const modes = ["dynamic", "static", "separate"];
	if (name === "hook") modes.push("native-none");
	const setups = { stock: { mode: "stock" } };
	if (name === "hook") setups["stock-none"] = { mode: "stock-none" };
	for (const mode of modes) {
		for (const [build, worker] of Object.entries(workers)) setups[build + "-" + mode] = { mode, worker };
	}
	return setups;
}

async function launch(work, stock, scenario, worker, label, phase) {
	const { name, mode } = scenario;
	const separate = mode === "separate";
	const home = join(work, "cache", phase, name, label);
	if (name === "first-use") fs.rmSync(home, { recursive: true, force: true });
	fs.mkdirSync(home, { recursive: true });
	const empty = join(work, "empty");
	const host = separate ? adapter : mode === "dynamic" ? process.execPath : undefined;
	const preflight = phase === "check";
	const env = {
		PATH: empty, HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home, LANG: "C.UTF-8",
		JITI_FS_CACHE: join(home, "jiti"), PI_SCRIPTC_NODE: host ?? join(empty, "node"),
		PI_SCRIPTC_EXT_HOST: mode === "dynamic" ? worker.host : join(empty, "no-js-host"),
		...(separate && preflight ? { PI_BENCH_TRACE: "1" } : {}),
	};
	const statsPath = join(work, "memory.json");
	const prefix = phase === "memory" ? ["/usr/bin/python3", "-ISB", probe, statsPath] : [];
	const result = await runScenario(worker ? "native" : "node", scenario, work, undefined, {
		nodeEntry: stock.cli, nativeEntry: worker?.exe, prefix, manifest: !!worker && preflight, env,
		checkpoint: phase === "memory" ? statsPath + ".request" : undefined,
	});
	checkPluginResult(scenario, result);
	const [run] = result.runs;
	if (preflight && worker) {
		const m = run.manifest;
		assert.equal(m.runtime, "native");
		assert.equal(m.nodeVersion, null);
		assert.equal(m.piVersion, stock.version);
		assert.equal(m.build.upstreamSha, stock.upstreamSha);
		assert.equal(m.build.stageDigest, stageDigest);
		assert.equal(m.build.scriptcVersion, scriptc);
		assert.deepEqual(m.extensions, {
			static: mode === "static" ? scenario.plugins : [],
			dynamic: host ? scenario.plugins.map((key) => pluginFiles[key]) : [],
			dynamicHost: host ? "node-sidecar" : null,
		});
		if (separate) {
			const calls = [...run.stderr.matchAll(/native-fixture (\w+)/g)].map((m) => m[1]);
			const expected = name === "two-plugins" ? ["import", "import", "handler", "handler", "tool", "handler"]
				: Array.from({ length: scenario.prompts.length }, () => name === "hook" ? ["handler"] : ["handler", "tool"]).flat();
			if (name !== "two-plugins") expected.unshift("import");
			// RPC exits through its stdin EOF handler. JSON mode explicitly shuts the host down.
			if (name !== "rpc") expected.push("shutdown");
			assert.deepEqual(calls, expected);
		}
	}
	if (phase === "memory") {
		const stats = read(statsPath);
		fs.unlinkSync(statsPath);
		assert.deepEqual(stats.hosts, host ? [fs.realpathSync(host)] : [], "unexpected extension host executable");
		assert.equal(stats.requestsKiB.length, scenario.turns.length);
		for (const snapshot of stats.requestsKiB) {
			assert.equal(snapshot.HostRss > 0, !!host, "wrong host count at model request");
			assert.ok(snapshot.Rss <= stats.peakKiB.Rss && snapshot.Pss <= stats.peakKiB.Pss);
		}
		delete stats.hosts;
		run.stats = stats;
	}
	return result;
}

async function measure(work, stock, name) {
	const startLoad = os.loadavg();
	const start = new Date().toISOString();
	const setups = configurations(name);
	const labels = Object.keys(setups);
	const samples = Object.fromEntries(labels.map((label) => [label, { time: [], memory: [] }]));
	const order = { time: [], memory: [] };
	for (const [phase, count] of [["check", 1], ["time", runs], ["memory", memory]]) {
		for (let i = phase === "check" ? 0 : -warmup; i < count; i++) {
			const references = new Map();
			const sequence = runOrder(labels, i < 0 ? i + warmup : i);
			if (phase !== "check" && i >= 0) order[phase].push(sequence);
			for (const label of sequence) {
				const { mode, worker } = setups[label];
				const scenario = pluginScenario(name, mode);
				try {
					const result = await launch(work, stock, scenario, worker, label, phase);
					const output = pluginComparison(result, scenario);
					const enabled = scenario.plugins.length > 0;
					if (!references.has(enabled)) references.set(enabled, output);
					const diff = firstDifference(references.get(enabled), output);
					if (diff) throw new Error("Different output at " + diff.at);
					if (phase === "check" || i < 0) continue;
					const [{ wallMs, rpcMs, stats }] = result.runs;
					samples[label][phase].push(phase === "time" ? { wallMs, rpcMs } : stats);
				} catch (error) {
					throw new Error([name, label, phase, i, error.message].join(" "), { cause: error });
				}
			}
		}
	}
	for (const [label, sample] of Object.entries(samples)) {
		const times = sample.time.flatMap((run) => name === "rpc" ? run.rpcMs.slice(1) : [run.wallMs]);
		const { medianMs, p95Ms, peakRssKiB } = summarize(times, sample.memory.map((run) => run.peakKiB.Rss));
		console.log(name, label, medianMs.toFixed(2), p95Ms.toFixed(2), (peakRssKiB.median / 1024).toFixed(2));
	}
	return { name, start, end: new Date().toISOString(), startLoad, endLoad: os.loadavg(), order, samples };
}

fs.mkdirSync(dirname(output), { recursive: true });
const work = fs.mkdtempSync(join(dirname(output), ".plugin-pgo-"));
try {
	fs.mkdirSync(join(work, "empty"));
	const stock = buildStockPi(fs.mkdtempSync(join(work, "stock-")));
	const report = {
		schema: "pi-scriptc/benchmark-plugin-pgo@1", variant: workers.before.variant, selfCheck: identical,
		pi: stock.version, scriptc, upstream: stock.upstreamSha, stageDigest, artifacts: artifacts(stock),
		host: { arch: process.arch, cpu: os.cpus()[0].model, cpus: os.cpus().length, kernel: os.release(), node: process.version },
		runs, memory, warmup, start: new Date().toISOString(), startLoad: os.loadavg(), scenarios: [],
	};
	console.log("Scenario / mode / median ms / p95 ms / median peak RSS MiB");
	for (const name of scenarios) {
		report.scenarios.push(await measure(work, stock, name));
		// Keep completed cases if a later scenario fails. Only publish a validated report.
		const snapshot = join(work, "checkpoint");
		fs.writeFileSync(snapshot, JSON.stringify(report) + "\n", { flag: "wx" });
		fs.renameSync(snapshot, partial);
	}
	report.endLoad = os.loadavg();
	report.end = new Date().toISOString();
	assert.deepEqual(artifacts(stock), report.artifacts, "Inputs changed during benchmark");
	fs.writeFileSync(output, JSON.stringify(report) + "\n", { flag: "wx" });
	fs.unlinkSync(partial);
} finally {
	fs.rmSync(work, { recursive: true, force: true });
}
