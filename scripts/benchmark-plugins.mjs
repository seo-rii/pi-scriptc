#!/usr/bin/env node
// Compare the pinned Pi distribution and both ways of running the same plugin on pi-native.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { cases, checkPluginResult, measurePlugins, pluginFiles, pluginScenario } from "../bench/plugins.mjs";
import { memory, watchRss } from "../bench/rss.mjs";
import { binaries, outDir, root, runScenario, sha256File } from "../test/conformance/harness.mjs";
import { buildStockPi } from "./build-stock-pi.mjs";

function count(name, value, min) {
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < min) {
		throw new Error("--" + name + " must be an integer >= " + min);
	}
	return +value;
}

function artifact(file) {
	return { bytes: fs.statSync(file).size, sha256: sha256File(file) };
}

// cli.js is just a launcher. Include every bundled chunk in the stock build identity.
function bundleInfo(dir) {
	const files = fs.readdirSync(dir, { recursive: true }).filter((file) => fs.statSync(join(dir, file)).isFile()).sort();
	let bytes = 0;
	const hash = createHash("sha256");
	for (const file of files) {
		const entry = artifact(join(dir, file));
		bytes += entry.bytes;
		hash.update(file.replaceAll("\\", "/") + "\0" + entry.sha256 + "\n");
	}
	return { files: files.length, bytes, sha256: hash.digest("hex") };
}

async function launch(scenario, work, stock, preflight = false) {
	const { name, mode } = scenario;
	const runtime = mode.startsWith("stock") ? "node" : "native";
	const sidecar = mode === "dynamic";
	const home = join(work, "cache", name, mode);
	if (name === "first-use") fs.rmSync(home, { recursive: true, force: true });
	fs.mkdirSync(home, { recursive: true });
	// Keep the CLI's default compile-cache policy. Use isolated temp and Jiti caches,
	// independent of the developer's settings, API keys and installed extensions.
	const empty = join(work, "empty");
	const env = {
		PATH: empty, HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home, LANG: "C.UTF-8",
		JITI_FS_CACHE: join(home, "jiti"),
		PI_SCRIPTC_NODE: sidecar ? process.execPath : join(empty, "node"),
		PI_SCRIPTC_EXT_HOST: sidecar ? binaries.extHost : join(empty, "host"),
	};
	if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
	const hosts = new Set();
	const monitor = (child) => watchRss(child, (pid, argv) => {
		if (argv.includes(binaries.extHost)) hosts.add(pid);
	});
	const result = await runScenario(runtime, scenario, work, memory ? monitor : undefined, {
		nodeEntry: stock.cli, manifest: preflight, env,
	});
	const [run] = result.runs;
	assert.equal(run.exitCode, 0, run.stderr);
	if (memory) assert.equal(hosts.size, Number(sidecar), "unexpected number of observed Node extension hosts");
	return result;
}

async function checkBuild(work, stock) {
	const stage = JSON.parse(fs.readFileSync(join(root, ".stage/stage-manifest.json"), "utf8"));
	const digest = createHash("sha256").update(JSON.stringify(stage)).digest("hex");
	assert.equal(sha256File(join(root, ".stage/pi/packages/coding-agent/examples/extensions/protected-paths.ts")),
		sha256File(pluginFiles["protected-paths"]), "staged and upstream plugins differ");
	let identity;
	// Inspect the worker manifests separately. Timed runs of all three modes skip this extra I/O.
	for (const mode of ["dynamic", "static"]) {
		const scenario = pluginScenario("two-plugins", mode);
		const result = await launch(scenario, work, stock, true);
		checkPluginResult(scenario, result);
		const { manifest } = result.runs[0];
		assert.equal(manifest.runtime, "native");
		assert.equal(manifest.piVersion, stock.version, "stock and native Pi versions differ");
		const { upstreamSha, stageDigest, scriptcVersion } = manifest.build;
		assert.equal(upstreamSha, stock.upstreamSha, "stock and native upstream revisions differ");
		assert.equal(stageDigest, digest, "stale native worker, rebuild with scripts/build-worker.mjs");
		assert.deepEqual(manifest.extensions, {
			static: mode === "static" ? scenario.plugins : [],
			dynamic: mode === "dynamic" ? scenario.plugins.map((p) => pluginFiles[p]) : [],
			dynamicHost: mode === "dynamic" ? "node-sidecar" : null,
		});
		identity = { piVersion: stock.version, upstreamSha, stageDigest, scriptcVersion };
	}
	return identity;
}

async function main() {
	const { values } = parseArgs({ options: {
		runs: { type: "string", default: "20" },
		warmup: { type: "string", default: "2" },
		scenario: { type: "string", multiple: true },
		help: { type: "boolean", short: "h" },
	} });
	if (values.help) {
		console.log("npm run bench:plugins -- [--runs 20] [--warmup 2] [--scenario NAME ...]");
		console.log("Available cases: " + cases.join(", "));
		return;
	}
	const runs = count("runs", values.runs, 1);
	const warmup = count("warmup", values.warmup, 0);
	const selected = new Set(values.scenario ?? cases);
	for (const name of selected) if (!cases.includes(name)) throw new Error("unknown scenario " + name);
	for (const file of [binaries.native, binaries.extHost]) {
		if (!fs.existsSync(file)) throw new Error("missing " + file + ", run node scripts/build-worker.mjs first");
	}
	if (memory) fs.accessSync("/proc/self/task/" + process.pid + "/children", fs.constants.R_OK);
	const dir = join(outDir, "benchmark-plugins");
	fs.mkdirSync(dir, { recursive: true });
	const work = fs.mkdtempSync(join(dir, "work-"));
	try {
		console.log("Building the pinned upstream Pi CLI offline in a temporary directory");
		const stock = buildStockPi(fs.mkdtempSync(join(work, "stock-")));
		const preflight = fs.mkdtempSync(join(work, "check-"));
		fs.mkdirSync(join(preflight, "empty"));
		fs.mkdirSync(join(work, "empty"));
		const build = await checkBuild(preflight, stock);
		const artifacts = () => ({
			stockBundle: bundleInfo(dirname(stock.cli)),
			native: artifact(binaries.native),
			extHost: artifact(binaries.extHost),
			plugins: Object.fromEntries(Object.entries(pluginFiles).map(([name, file]) => [name, artifact(file)])),
			sources: Object.fromEntries(["bench/plugins.mjs", "bench/rss.mjs", "bench/runner.mjs", "scripts/benchmark-plugins.mjs",
				"scripts/build-stock-pi.mjs", "test/conformance/harness.mjs", "test/fixtures/openai-server.mjs",
			].map((file) => [file, sha256File(join(root, file))])),
		});
		const cpus = os.cpus();
		const report = {
			schema: "pi-scriptc/benchmark-plugins@1", build, artifacts: artifacts(), memory,
			host: { platform: process.platform, arch: process.arch, node: process.version, cpu: cpus[0]?.model,
				logicalCpus: cpus.length, loadAvgStart: os.loadavg() },
			startedAt: new Date().toISOString(), runs, warmup,
			cache: { scope: "scenario-mode", resetEachRun: ["first-use"], nodeCompileCache: "runtime-default" },
			extensionHostsPerRun: memory ? { stock: 0, dynamic: 1, static: 0 } : null,
			rpcPrompts: pluginScenario("rpc", "static").rpc.length, rpcDiscarded: 1, scenarios: [],
		};
		console.log("Scenario       Mode           N      median / p95 ms    " + (memory ? "peak RSS median / p95 MiB" : ""));
		for (const name of selected) {
			const row = await measurePlugins(name, { runs, warmup, memory }, (scenario) => launch(scenario, work, stock));
			report.scenarios.push(row);
			for (const mode of row.order[0]) {
				const { samplesMs, medianMs, p95Ms, peakRssKiB: rss } = row[mode];
				const times = medianMs.toFixed(2) + " / " + p95Ms.toFixed(2);
				console.log(name.padEnd(14), mode.padEnd(12), String(samplesMs.length).padStart(4), times.padStart(19),
					rss ? ((rss.median / 1024).toFixed(2) + " / " + (rss.p95 / 1024).toFixed(2)).padStart(22) : "");
			}
		}
		report.finishedAt = new Date().toISOString();
		report.host.loadAvgEnd = os.loadavg();
		assert.deepEqual(artifacts(), report.artifacts, "benchmark inputs changed during measurement");
		const temporary = join(work, "report.json");
		fs.writeFileSync(temporary, JSON.stringify(report, null, 2) + "\n");
		fs.renameSync(temporary, join(dir, "report.json"));
		console.log("Verified all runs. Report: " + join(dir, "report.json"));
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
