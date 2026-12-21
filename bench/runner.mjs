import assert from "node:assert/strict";
import { comparable, firstDifference, runScenario } from "../test/conformance/harness.mjs";
import { watchRss } from "./rss.mjs";

// Keep samples in execution order. Median averages the two middle values, p95 uses nearest rank.
function distribution(samples) {
	assert.ok(samples.length && samples.every((x) => Number.isFinite(x) && x > 0), "invalid sample");
	const sorted = samples.toSorted((a, b) => a - b);
	const n = sorted.length;
	return {
		median: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
		p95: sorted[Math.ceil(0.95 * n) - 1],
		samples,
	};
}

export function summarize(samplesMs, peaks) {
	const { median, p95 } = distribution(samplesMs);
	const stats = { medianMs: median, p95Ms: p95, samplesMs };
	if (peaks) stats.peakRssKiB = distribution(peaks);
	return stats;
}

function timings(scenario, runs) {
	if (scenario.warmRpc) {
		assert.equal(runs.length, 1);
		assert.equal(runs[0].rpcMs.length, scenario.rpc.length);
		// The first prompt also pays for startup. Keep the subsequent prompts as individual samples.
		return runs[0].rpcMs.slice(1);
	}
	// session-continue starts two workers. Include both, excluding fixture setup and validation.
	return [runs.reduce((ms, run) => ms + run.wallMs, 0)];
}

export async function benchmarkScenario(scenario, { warmup, runs, workRoot, memory }, run = runScenario) {
	const samples = { node: [], native: [] };
	const peaks = memory ? { node: [], native: [] } : null;
	let build;
	for (let i = -warmup; i < runs; i++) {
		const label = `${scenario.name} ${i < 0 ? "warmup" : "run"} ${i < 0 ? warmup + i + 1 : i + 1}`;
		const outputs = {};
		// Alternate the first worker in each pair. Never run them concurrently.
		for (const runtime of i % 2 === 0 ? ["node", "native"] : ["native", "node"]) {
			try {
				const result = await run(runtime, scenario, workRoot, memory ? watchRss : undefined);
				scenario.check(result);
				for (const { manifest, exitCode } of result.runs) {
					assert.equal(exitCode, 0);
					assert.equal(manifest?.runtime, runtime, "unexpected worker runtime");
					const { piVersion, build: { upstreamSha, stageDigest, scriptcVersion } } = manifest;
					assert.ok(stageDigest, "missing stage digest");
					const identity = { piVersion, upstreamSha, stageDigest, scriptcVersion };
					build ??= identity;
					assert.deepEqual(identity, build, "worker builds differ; rebuild both workers");
				}
				outputs[runtime] = comparable(result, scenario);
				if (i >= 0) {
					samples[runtime].push(...timings(scenario, result.runs));
					// Session workers run sequentially. RPC turns share a single process.
					if (peaks) peaks[runtime].push(Math.max(...result.runs.map((step) => step.peakRssKiB)));
				}
			} catch (error) {
				throw new Error(`${label} (${runtime}): ${error.message}`, { cause: error });
			}
		}
		const diff = firstDifference(outputs.node, outputs.native);
		if (diff) throw new Error(`${label}: Node and native differ at ${diff.at}`);
	}
	const node = summarize(samples.node, peaks?.node);
	const native = summarize(samples.native, peaks?.native);
	return {
		name: scenario.name,
		metric: scenario.warmRpc ? "rpc-turn" : "worker-wall",
		build,
		node,
		native,
		speedup: node.medianMs / native.medianMs,
	};
}
