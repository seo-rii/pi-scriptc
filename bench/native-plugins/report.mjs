// Prints the tables of docs/benchmark.md from a report of compare.mjs: node bench/native-plugins/report.mjs REPORT.json...
// Differences are between runs of the same round, with a 95% interval from 10,000 bootstrap draws of whole rounds. An
// interval that contains 0 is printed as "~": it does not show a difference.
import assert from "node:assert/strict";
import * as fs from "node:fs";

const median = (values) => {
	const sorted = values.toSorted((a, b) => a - b);
	const n = sorted.length;
	return (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2;
};
const p95 = (values) => values.toSorted((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1];

function random(seed) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Median of the differences by round, and its interval. */
export function difference(a, b) {
	assert.ok(a.length > 0 && a.length === b.length, "Paired runs must have the same non-zero sample count");
	const pairs = a.map((value, i) => value - b[i]);
	if (pairs.length === 1) return { median: pairs[0] };
	const next = random(1);
	const draws = Array.from({ length: 10_000 }, () => median(pairs.map(() => pairs[Math.floor(next() * pairs.length)]))).sort((x, y) => x - y);
	return { median: median(pairs), low: draws[249], high: draws[9749] };
}
function show({ median, low, high }, digits = 1) {
	const value = `${median > 0 ? "+" : ""}${median.toFixed(digits)}`;
	if (low === undefined) return value;
	return low <= 0 && high >= 0 ? "~" : `${value} [${low.toFixed(digits)}, ${high.toFixed(digits)}]`;
}

/** One value per round: the run, or the median of the follow-up requests of an RPC session. */
const timeOf = ({ wallMs, rpcMs }) => (rpcMs ? median(rpcMs.slice(1)) : wallMs);
const MIB = 1024;

const isControl = (setup) => setup === "none" || setup === "before-none";

function referenceFor(setup, samples, target) {
	// A control can return a missing-tool error. Only compare it with its matching control.
	if (isControl(setup)) return samples.none ? "none" : setup;
	if (setup === "before" && samples.dynamic) return "dynamic";
	if (setup.startsWith("before-") && samples[setup.slice(7)]) return setup.slice(7);
	return target;
}

function table(header, rows) {
	console.log(`| ${header.join(" | ")} |\n| --- |${" ---: |".repeat(header.length - 1)}\n${rows.map((row) => `| ${row.join(" | ")} |`).join("\n")}\n`);
}

for (const path of process.argv.slice(2)) {
	const report = JSON.parse(fs.readFileSync(path, "utf8"));
	console.log(`${path}: Pi ${report.pi}, ${report.host.cpu}, ${report.host.cpus} CPUs, Node ${report.host.node}\n`);
	for (const { name, samples } of report.scenarios) {
		const target = ["native", "native-each", "dynamic", "static", "stock"].find((s) => samples[s])
			?? Object.keys(samples).find((s) => !isControl(s)) ?? (samples.none ? "none" : "before-none");
		const rows = Object.entries(samples).map(([setup, { time, memory, traffic }]) => {
			const label = referenceFor(setup, samples, target);
			const reference = samples[label];
			const times = time.flatMap((run) => run.rpcMs?.slice(1) ?? [run.wallMs]);
			const rss = memory.map((run) => run.peakKiB.Rss / MIB);
			const pss = memory.map((run) => run.peakKiB.Pss / MIB);
			const same = setup === label;
			const tools = time.flatMap((run) => run.toolMs?.slice(0, 1) ?? []);
			const later = time.flatMap((run) => run.toolMs?.slice(1) ?? []);
			return [
				`\`${setup}\``, same ? "" : `\`${label}\``, median(times).toFixed(1), p95(times).toFixed(1),
				same ? "" : show(difference(time.map(timeOf), reference.time.map(timeOf))),
				time[0].rpcMs ? median(time.map((run) => run.rpcMs[0])).toFixed(1) : "",
				tools.length ? median(tools).toFixed(2) : "", later.length ? median(later).toFixed(2) : "",
				memory.every((run) => Number.isFinite(run.cpuMs)) ? median(memory.map((run) => run.cpuMs)).toFixed(1) : "",
				median(rss).toFixed(1), median(pss).toFixed(1), same ? "" : show(difference(pss, reference.memory.map((run) => run.peakKiB.Pss / MIB))),
				median(memory.map((run) => run.peakKiB.HostRss / MIB)).toFixed(1), median(memory.map((run) => run.hosts)),
				traffic ? `${traffic.toHost.bytes} / ${traffic.fromHost.bytes}` : "",
			];
		});
		console.log(`### ${name} (${samples[target].time.length} timed, ${samples[target].memory.length} memory runs)\n`);
		const columns = ["Setup", "Compared to", "Median ms", "p95 ms", "Δ ms", "First request ms", "First tool ms", "Later tools ms",
			"Session CPU ms", "Peak RSS MiB", "Peak PSS MiB", "Δ PSS MiB", "Host RSS MiB", "Processes", "Bytes to / from host"];
		const used = columns.map((_, i) => i).filter((i) => rows.some((row) => row[i] !== ""));
		table(used.map((i) => columns[i]), rows.map((row) => used.map((i) => row[i])));
		const prompts = Object.keys(samples[target].memory[0].afterToolKiB ?? {}).map(Number);
		if (prompts.length) {
			console.log("Prompt latency in timed sessions and memory at the final model request of each window.\n");
			table(["Setup", "Prompts", "Median ms", "Sampled at", "Worker RSS MiB", "Host RSS MiB", "Total RSS MiB", "PSS MiB"],
				Object.entries(samples).flatMap(([setup, { time, memory }]) => prompts.map((end) => {
					const start = end === 1 ? 1 : Math.max(2, end - 19);
					const ms = time.flatMap(({ rpcMs }) => rpcMs.slice(start - 1, end));
					const mib = (key) => median(memory.map((run) => run.afterToolKiB[end][key] / MIB)).toFixed(1);
					return [
						`\`${setup}\``, start === end ? start : `${start}–${end}`, median(ms).toFixed(1), end,
						mib("WorkerRss"), mib("HostRss"), mib("Rss"), mib("Pss"),
					];
				})));
		}
	}
	const { workers, plugins } = report.artifacts;
	table(["Artifact", "MiB", "Built in s"], [
		...Object.entries(workers).map(([name, { exe, pgoNativePlugin }]) => [
			`worker \`${name}\`${pgoNativePlugin ? " (native plugin training)" : ""}`, (exe.bytes / MIB / MIB).toFixed(1), "",
		]),
		...Object.entries(plugins).map(([name, { bytes, build }]) => [name, (bytes / MIB / MIB).toFixed(2), build.seconds.toFixed(1)]),
	]);
}
