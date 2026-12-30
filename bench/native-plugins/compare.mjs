// Linux x64. Compares separately compiled plugins (docs/native-plugins.md) with the other ways to run the same plugins.
// Times, memory and pipe traffic come from separate passes. Every pass alternates the setups. A run counts only if the
// model requests, tool results and events are the ones that Pi's own CLI produces.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { runOrder } from "../plugins.mjs";
import { summarize } from "../runner.mjs";
import { buildStockPi } from "../../scripts/build-stock-pi.mjs";
import { findVariant } from "../../scripts/variants.mjs";
import { firstDifference, root, runScenario, sha256File } from "../../test/conformance/harness.mjs";
import { openCheckpoint, roundNumbers } from "./checkpoint.mjs";
import {
	afterToolMemory, caseNames, check, comparison, defaultCaseNames, expectedHosts, makeScenario, setupMode, setupNames, sources,
} from "./scenarios.mjs";

const { values } = parseArgs({ options: {
	before: { type: "string" }, after: { type: "string" }, plugins: { type: "string" }, output: { type: "string" },
	runs: { type: "string", default: "20" }, memory: { type: "string", default: "12" }, warmup: { type: "string", default: "2" },
	scenario: { type: "string", multiple: true }, setup: { type: "string", multiple: true },
	prepare: { type: "boolean", default: false }, checkpoint: { type: "boolean" }, help: { type: "boolean" },
} });
if (values.help) {
	console.log("node bench/native-plugins/compare.mjs [--before DIR] [--after DIR] --plugins DIR --output JSON");
	console.log("  [--runs 20] [--memory 12] [--warmup 2] [--scenario NAME ...] [--setup NAME ...]");
	console.log("  Only selected workers are required. Plugins are checked against stock Pi even when it is not timed.");
	console.log("  rpc-500 is opt-in. Long RPC sessions and cold-disk use half the time and memory runs, rounded up.");
	console.log("  --checkpoint   save complete rounds in OUTPUT.partial and resume them on the next identical invocation");
	console.log("  --prepare   only build the plugins that are missing in --plugins, one at a time, and record the build times there");
	console.log("Scenarios: " + caseNames.join(", "));
	console.log("Setups: " + setupNames.join(", "));
	process.exit(0);
}
assert.equal(process.platform + "-" + process.arch, "linux-x64");
const pluginsDir = resolve(values.plugins ?? assert.fail("Missing --plugins"));
const names = [...new Set(values.scenario ?? defaultCaseNames)];
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

// ---- the plugins under test ----------------------------------------------------------------------------------------

/** Directory name → plugins and options of `plugin build`. */
function pluginBuilds(scenarios) {
	const builds = {};
	for (const { plugins, setups: labels } of scenarios) {
		const setups = labels.map(setupMode);
		const id = plugins.join("+");
		if (setups.includes("native")) builds["native-" + id] = { plugins, options: [] };
		if (setups.includes("native-full")) builds["native-full-" + id] = { plugins, options: ["--eager", "--full-context"] };
		if (setups.includes("js-plugin")) builds["js-plugin-" + id] = { plugins, options: ["--node"] };
		if (setups.includes("native-each")) for (const name of plugins) builds["native-" + name] = { plugins: [name], options: [] };
	}
	return builds;
}

const scenarios = names.map((name) => makeScenario(name, values.setup));
const builds = pluginBuilds(scenarios);
if (values.prepare) {
	assert.ok(values.after, "Missing --after");
	const env = { ...process.env, PI_SCRIPTC_EXT_HOST: resolve(values.after, "native/pi-ext-host.mjs") };
	fs.mkdirSync(pluginsDir, { recursive: true });
	for (const [id, { plugins, options }] of Object.entries(builds)) {
		if (fs.existsSync(join(pluginsDir, id + ".build.json"))) continue;
		const start = performance.now();
		const inputs = plugins.map((name) => `${name}=${sources[name]}`);
		await promisify(execFile)(process.execPath, [join(root, "scripts/plugin.mjs"), "build", ...inputs, ...options, "-o", join(pluginsDir, id)], { env });
		const seconds = (performance.now() - start) / 1000;
		fs.writeFileSync(join(pluginsDir, id + ".build.json"), JSON.stringify({ seconds, loadAvg: os.loadavg()[0] }));
		console.log(id, seconds.toFixed(1) + " s");
	}
	process.exit(0);
}

function workerName(setup) {
	if (setup === "stock") return undefined;
	return setup === "before" || setup.startsWith("before-") ? "before" : "after";
}
const required = new Set(scenarios.flatMap((scenario) => scenario.setups.map(workerName)).filter(Boolean));
for (const flag of [...required, "output"]) assert.ok(values[flag], "Missing --" + flag);
for (const flag of ["runs", "memory", "warmup"]) assert.ok(/^[1-9]\d*$/.test(values[flag]), "Invalid --" + flag);
const [runs, memory, warmup] = [values.runs, values.memory, values.warmup].map(Number);
const output = resolve(values.output);
assert.ok(!fs.existsSync(output), "Use a fresh report path");
const probe = join(import.meta.dirname, "../plugin-pgo/memory.py");

const workers = Object.fromEntries([...required].map((name) => {
	const dir = resolve(values[name], "native");
	const build = readJson(join(dir, "build.json"));
	assert.equal(build.target, "x86_64-linux-gnu");
	const variant = findVariant(build.variant);
	for (const scenario of scenarios) {
		for (const setup of scenario.setups.filter((s) => workerName(s) === name)) {
			assert.ok(!scenario.tui || variant.terminal, `${scenario.name} requires a terminal in --${name}`);
			assert.ok(variant.nodeHosts || !usesNodeHost(setup), `${setup} requires a Node host in --${name}`);
		}
	}
	const host = variant.nodeHosts ? join(dir, "pi-ext-host.mjs") : undefined;
	return [name, {
		variant: build.variant, pgo: build.pgo, pgoNativePlugin: build.pgoNativePlugin === true,
		exe: join(dir, "pi-native"), host,
	}];
}));
if (workers.before && workers.after) {
	assert.equal(workers.before.pgo, workers.after.pgo, "One build has PGO, the other has not");
	assert.equal(workers.before.variant, workers.after.variant, "Use matching worker variants");
}

function files(dir) {
	return fs.readdirSync(dir, { recursive: true }).filter((file) => fs.statSync(join(dir, file)).isFile()).sort();
}
function directory(dir) {
	const hash = createHash("sha256");
	let bytes = 0;
	for (const file of files(dir)) {
		hash.update(file + "\0" + sha256File(join(dir, file)) + "\n");
		bytes += fs.statSync(join(dir, file)).size;
	}
	return { bytes, sha256: hash.digest("hex") };
}
const file = (path) => ({ bytes: fs.statSync(path).size, sha256: sha256File(path) });

function artifacts(stock) {
	return {
		stock: directory(dirname(stock.cli)),
		workers: Object.fromEntries(Object.entries(workers).map(([name, w]) => [name, {
			variant: w.variant, pgo: w.pgo, pgoNativePlugin: w.pgoNativePlugin, exe: file(w.exe), host: w.host && file(w.host),
		}])),
		node: file(process.execPath),
		plugins: Object.fromEntries(Object.keys(builds).map((id) => [id, { ...directory(join(pluginsDir, id)), build: readJson(join(pluginsDir, id + ".build.json")) }])),
		sources: Object.fromEntries([
			"bench/native-plugins/compare.mjs", "bench/native-plugins/scenarios.mjs", "bench/native-plugins/checkpoint.mjs",
			"bench/plugin-pgo/memory.py", "bench/plugins.mjs",
			"bench/runner.mjs", "scripts/build-stock-pi.mjs", "scripts/variants.mjs", "test/conformance/harness.mjs", "test/fixtures/openai-server.mjs",
			...new Set(scenarios.flatMap(({ plugins }) => plugins.map((name) => relative(root, sources[name])))),
		].map((path) => [path, sha256File(join(root, path))])),
	};
}

// ---- one run -------------------------------------------------------------------------------------------------------

/** What a setup adds to the command line, and the directories whose executables may run. */
function pluginArgs(scenario, setup) {
	const id = scenario.plugins.join("+");
	if (setup === "none") return [];
	if (setup === "static") return ["--static-extensions", scenario.plugins.join(",")];
	if (["stock", "before", "dynamic"].includes(setup)) return scenario.plugins.flatMap((name) => ["-e", sources[name]]);
	const dirs = setup === "native-each" ? scenario.plugins.map((name) => "native-" + name) : [setup + "-" + id];
	return dirs.flatMap((dir) => ["-e", join(pluginsDir, dir)]);
}

const quote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";

/** Put `tee` on both pipes of a host. */
function tapped(path, command, log) {
	fs.writeFileSync(path, `#!/bin/sh\n/usr/bin/tee -a ${quote(log + ".in")} | ${quote(command)} "$@" | /usr/bin/tee -a ${quote(log + ".out")}\n`, { mode: 0o755 });
}

/** A copy of the plugins whose executables count their traffic. */
function tapPlugins(args, dir, log) {
	return args.map((arg) => {
		if (!arg.startsWith(pluginsDir + "/")) return arg;
		const copy = join(dir, arg.slice(pluginsDir.length + 1));
		fs.cpSync(arg, copy, { recursive: true });
		const { executable } = readJson(join(copy, "pi-plugin.json"));
		if (executable) {
			fs.renameSync(join(copy, executable), join(copy, executable + ".real"));
			tapped(join(copy, executable), join(copy, executable + ".real"), log);
		}
		return copy;
	});
}

function usesNodeHost(setup) {
	return ["before", "dynamic", "js-plugin"].includes(setup);
}

async function launch(context, scenario, setup, phase) {
	const { work, stock, node } = context;
	const worker = workers[workerName(setup)];
	const home = join(work, "home", phase, scenario.name, setup);
	if (scenario.fresh || phase === "traffic") fs.rmSync(home, { recursive: true, force: true });
	fs.mkdirSync(home, { recursive: true });
	const usesNode = usesNodeHost(setup);
	const none = join(work, "empty", "none");
	const env = {
		PATH: join(work, "empty"), HOME: home, TMPDIR: home, LANG: "C.UTF-8", JITI_FS_CACHE: join(home, "jiti"),
		// Setups that must work without Node get none, and no extension host either.
		PI_SCRIPTC_NODE: usesNode ? node : none, PI_SCRIPTC_EXT_HOST: usesNode ? worker.host : none,
	};
	let args = [...scenario.args, ...pluginArgs(scenario, setupMode(setup)), ...(scenario.message ? [scenario.message] : [])];
	const log = join(home, "traffic");
	if (phase === "traffic") {
		if (usesNode) {
			env.PI_SCRIPTC_NODE = join(home, "node");
			tapped(env.PI_SCRIPTC_NODE, node, log);
		} else {
			args = tapPlugins(args, join(home, "plugins"), log);
		}
	}
	const hosts = expectedHosts(scenario, setup);
	const stats = join(work, "memory.json");
	const measured = phase === "memory";
	if (scenario.cold) {
		// The fixture server and this process run from another copy of Node than the measured one.
		fs.writeFileSync("/proc/sys/vm/drop_caches", "1");
	}
	const step = scenario.steps ? { steps: scenario.steps(args) } : { args };
	const result = await runScenario(worker ? "native" : "node", { ...scenario, ...step }, work, undefined, {
		nodeExe: node, nodeEntry: stock.cli, nativeEntry: worker?.exe, manifest: false, env,
		prefix: measured ? ["/usr/bin/python3", "-ISB", probe, stats, "--hosts", String(Math.max(1, hosts))] : [],
		checkpoint: measured ? stats + ".request" : undefined,
	});
	check(scenario, setup, result);
	const [run] = result.runs;
	if (phase === "traffic") {
		const count = (side) => {
			const text = fs.existsSync(log + side) ? fs.readFileSync(log + side) : Buffer.alloc(0);
			return { bytes: text.length, messages: text.reduce((n, byte) => n + Number(byte === 10), 0) };
		};
		run.traffic = { toHost: count(".in"), fromHost: count(".out") };
		assert.equal(run.traffic.toHost.bytes > 0, hosts > 0, "traffic without a host, or a host without traffic");
	}
	if (measured) {
		run.stats = readJson(stats);
		fs.unlinkSync(stats);
		assert.equal(run.stats.hosts.length, hosts, `expected ${hosts} plugin processes: ${run.stats.hosts}`);
		const executable = usesNode ? fs.realpathSync(node) : undefined;
		for (const path of run.stats.hosts) assert.ok(executable ? path === executable : path.startsWith(fs.realpathSync(pluginsDir)), path);
	}
	return result;
}

/** Tool latency as a client sees it, from the first start event to the last end event of each call. */
function toolTimes({ records, chunks, stdout }) {
	const times = [];
	const open = new Map();
	let offset = 0;
	let chunk = 0;
	for (const line of stdout.split("\n")) {
		offset += line.length + 1;
		while (chunk < chunks.length - 1 && chunks[chunk][0] < offset) chunk++;
		if (!line.startsWith('{"type":"tool_execution_')) continue;
		const record = JSON.parse(line);
		if (record.type === "tool_execution_start") open.set(record.toolCallId, chunks[chunk][1]);
		else if (record.type === "tool_execution_end") times.push(chunks[chunk][1] - open.get(record.toolCallId));
	}
	assert.equal(times.length, records.filter((record) => record.type === "tool_execution_end").length);
	return times;
}

// ---- measurement ---------------------------------------------------------------------------------------------------

async function measure(context, scenario) {
	const { progress } = context;
	const report = progress?.current ?? {
		name: scenario.name, plugins: scenario.plugins, start: new Date().toISOString(), startLoad: os.loadavg(), order: {},
		samples: Object.fromEntries(scenario.setups.map((setup) => [setup, { time: [], memory: [] }])),
	};
	const { samples, order } = report;
	if (progress?.current) {
		(report.resumes ??= []).push({
			at: new Date().toISOString(), load: os.loadavg(), timedRounds: order.time.length, memoryRounds: order.memory?.length ?? 0,
		});
	}
	const few = scenario.cold || scenario.rpc?.length >= 150;
	const references = new Map();
	const needsStock = !scenario.tui && !scenario.setups.includes("stock") && scenario.setups.some((s) => setupMode(s) !== "none");
	const passes = [
		["check", 0, 1], ["time", warmup, few ? Math.ceil(runs / 2) : runs], ["memory", 1, few ? Math.ceil(memory / 2) : memory],
		...(scenario.tui ? [] : [["traffic", 0, 1]]),
	];
	for (const [phase, first, count] of passes) {
		if (phase === "check") order.check = [];
		order[phase] ??= [];
		for (const i of roundNumbers(first, count, order[phase].length)) {
			const sequence = runOrder(scenario.setups, i < 0 ? i + first : i);
			if (phase === "check" && needsStock) sequence.unshift("stock");
			if (i >= 0) order[phase].push(sequence);
			for (const setup of sequence) {
				try {
					const result = await launch(context, scenario, setup, phase);
					if (!scenario.tui) {
						const enabled = setupMode(setup) !== "none";
						const events = comparison(scenario, result);
						if (!references.has(enabled)) references.set(enabled, events);
						const difference = firstDifference(references.get(enabled), events);
						if (difference) throw new Error("Different output at " + JSON.stringify(difference).slice(0, 400));
					}
					const [run] = result.runs;
					if (i < 0 || phase === "check") continue;
					if (phase === "time") {
						const sample = { wallMs: run.wallMs };
						if (scenario.rpc) sample.rpcMs = run.rpcMs;
						if (!scenario.tui) sample.toolMs = toolTimes(run);
						samples[setup].time.push(sample);
					} else if (phase === "memory") {
						const { peakKiB, requestsKiB, cpuMs, hosts, observations, excluded, duplicateVM } = run.stats;
						samples[setup].memory.push({
							peakKiB, requestsKiB: requestsKiB.at(-1), afterToolKiB: afterToolMemory(scenario, requestsKiB),
							cpuMs, hosts: hosts.length, observations, excluded, duplicateVM,
						});
					} else {
						samples[setup].traffic = run.traffic;
					}
				} catch (error) {
					throw new Error([scenario.name, setup, phase, i, error.message].join(" "), { cause: error });
				}
			}
			if (phase === "check") progress?.check(references);
			if (i >= 0 && (phase === "time" || phase === "memory")) progress?.save(context.report, report);
		}
	}
	for (const [setup, sample] of Object.entries(samples)) {
		const times = summarize(sample.time.flatMap((run) => run.rpcMs?.slice(1) ?? [run.wallMs]));
		const rss = summarize(sample.memory.map((run) => run.peakKiB.Rss / 1024));
		const pss = summarize(sample.memory.map((run) => run.peakKiB.Pss / 1024));
		console.log(scenario.name.padEnd(15), setup.padEnd(12), times.medianMs.toFixed(2).padStart(8), times.p95Ms.toFixed(2).padStart(8),
			rss.medianMs.toFixed(1).padStart(7), pss.medianMs.toFixed(1).padStart(7), String(sample.traffic?.toHost.bytes ?? "").padStart(9));
	}
	return { ...report, end: new Date().toISOString(), endLoad: os.loadavg() };
}

fs.mkdirSync(dirname(output), { recursive: true });
const work = fs.mkdtempSync(join(dirname(output), ".native-plugins-"));
try {
	fs.mkdirSync(join(work, "empty"));
	const node = join(work, "node");
	fs.copyFileSync(process.execPath, node, fs.constants.COPYFILE_FICLONE);
	const stock = buildStockPi(fs.mkdtempSync(join(work, "stock-")));
	const inputs = {
		schema: "pi-scriptc/benchmark-native-plugins@1", pi: stock.version, upstream: stock.upstreamSha, artifacts: artifacts(stock),
		host: { arch: process.arch, cpu: os.cpus()[0].model, cpus: os.cpus().length, memoryMiB: Math.round(os.totalmem() / 2 ** 20), kernel: os.release(), node: process.version },
		runs, memory, warmup,
	};
	const progress = values.checkpoint ? openCheckpoint(output, work, inputs, scenarios) : undefined;
	const report = {
		...inputs, start: progress?.previous?.start ?? new Date().toISOString(), scenarios: progress?.previous?.scenarios ?? [],
	};
	console.log("Scenario / setup / median ms / p95 ms / median peak RSS and PSS, MiB / bytes to the host");
	for (const scenario of scenarios.slice(report.scenarios.length)) {
		report.scenarios.push(await measure({ work, stock, node, report, progress }, scenario));
	}
	report.end = new Date().toISOString();
	assert.deepEqual(artifacts(stock), report.artifacts, "Inputs changed during benchmark");
	const round = (key, value) => (typeof value === "number" ? Math.round(value * 1000) / 1000 : value);
	fs.writeFileSync(output, JSON.stringify(report, round) + "\n", { flag: "wx", flush: true });
	progress?.finish();
} finally {
	fs.rmSync(work, { recursive: true, force: true });
}
