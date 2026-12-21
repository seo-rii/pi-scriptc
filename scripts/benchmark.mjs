#!/usr/bin/env node
// Paired, offline worker benchmarks. Build both workers with scripts/build-worker.mjs first.
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { benchmarkScenario } from "../bench/runner.mjs";
import { memory } from "../bench/rss.mjs";
import { benchmarks } from "../bench/scenarios.mjs";
import { binaries, outDir, root, sha256File } from "../test/conformance/harness.mjs";

function count(name, value, min) {
	const number = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min) {
		throw new Error(`--${name} must be an integer >= ${min}`);
	}
	return number;
}

async function main() {
	const { values } = parseArgs({
		options: {
			runs: { type: "string", default: "20" },
			warmup: { type: "string", default: "2" },
			scenario: { type: "string", multiple: true },
			help: { type: "boolean", short: "h" },
		},
	});
	const names = benchmarks.map((s) => s.name);
	if (values.help) {
		console.log("npm run bench -- [--runs 20] [--warmup 2] [--scenario NAME ...]");
		console.log("Repeat --scenario to select multiple cases. Default: all.");
		console.log(names.join(", "));
		return;
	}
	const runs = count("runs", values.runs, 1);
	const warmup = count("warmup", values.warmup, 0);
	const selected = new Set(values.scenario ?? names);
	for (const name of selected) {
		if (!names.includes(name)) throw new Error(`unknown scenario "${name}", choose from ${names.join(", ")}`);
	}
	const cases = benchmarks.filter((s) => selected.has(s.name));
	if (memory) fs.accessSync(`/proc/self/task/${process.pid}/children`, fs.constants.R_OK);
	const artifacts = {};
	for (const [name, file] of Object.entries(binaries)) {
		if (name === "extHost" && !cases.some((s) => s.level === "E3")) continue;
		if (!fs.existsSync(file)) throw new Error(`missing ${file}; run node scripts/build-worker.mjs first`);
		artifacts[name] = { bytes: fs.statSync(file).size, sha256: sha256File(file) };
	}
	const cpus = os.cpus();
	const report = {
		schema: "pi-scriptc/benchmark@2",
		memory,
		startedAt: new Date().toISOString(),
		host: {
			platform: process.platform,
			arch: process.arch,
			cpu: cpus[0]?.model,
			logicalCpus: cpus.length,
			node: process.version,
			loadAvgStart: process.platform === "win32" ? undefined : os.loadavg(),
		},
		artifacts,
		fixturesSha256: sha256File(join(root, "test/fixtures/worker-scenarios.json")),
		warmup,
		runs,
		scenarios: [],
	};
	const dir = join(outDir, "benchmark");
	fs.mkdirSync(dir, { recursive: true });
	const workRoot = fs.mkdtempSync(join(dir, "work-"));
	try {
		console.log(`Offline fixture, ${warmup} warmup + ${runs} measured pairs per scenario (alternating order)`);
		if (!memory) console.log("Process-tree RSS is available on Linux only. Reporting latency only.");
		console.log("Scenario               Time N   Node median/p95 ms  Native median/p95 ms  Speedup" +
			(memory ? "  Node RSS MiB (med/p95)   Native RSS MiB (med/p95)  RSS N" : ""));
		const times = (s) => `${s.medianMs.toFixed(2)} / ${s.p95Ms.toFixed(2)}`;
		const rss = ({ peakRssKiB: s }) => `${(s.median / 1024).toFixed(2)} / ${(s.p95 / 1024).toFixed(2)}`;
		for (const scenario of cases) {
			const row = await benchmarkScenario(scenario, { warmup, runs, workRoot, memory });
			report.scenarios.push(row);
			console.log(
				row.name.padEnd(22),
				String(row.node.samplesMs.length).padEnd(8),
				times(row.node).padEnd(19),
				times(row.native).padEnd(21),
				`${row.speedup.toFixed(2)}x`.padEnd(8),
				...(memory ? [rss(row.node).padEnd(24), rss(row.native).padEnd(25), row.native.peakRssKiB.samples.length] : []),
			);
		}
		report.finishedAt = new Date().toISOString();
		if (process.platform !== "win32") report.host.loadAvgEnd = os.loadavg();
		// Publish only a complete report after all checks have passed. No prompts, paths or worker logs.
		const target = join(dir, "report.json");
		const temporary = join(workRoot, "report.json");
		fs.writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`);
		fs.renameSync(temporary, target);
		console.log(`All pairs matched. Report: ${target}`);
	} finally {
		fs.rmSync(workRoot, { recursive: true, force: true });
	}
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
