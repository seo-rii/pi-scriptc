import assert from "node:assert/strict";
import { comparable, firstDifference, runScenario } from "../test/conformance/harness.mjs";

// Keep samples in execution order. Median averages the two middle values, p95 uses nearest rank.
export function summarize(samplesMs) {
	assert.ok(samplesMs.length && samplesMs.every((ms) => Number.isFinite(ms) && ms > 0), "invalid timing sample");
	const sorted = samplesMs.toSorted((a, b) => a - b);
	const n = sorted.length;
	return {
		medianMs: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
		p95Ms: sorted[Math.ceil(0.95 * n) - 1],
		samplesMs,
	};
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

export async function benchmarkScenario(scenario, { warmup, runs, workRoot }, run = runScenario) {
	const samples = { node: [], native: [] };
	let build;
	for (let i = -warmup; i < runs; i++) {
		const label = `${scenario.name} ${i < 0 ? "warmup" : "run"} ${i < 0 ? warmup + i + 1 : i + 1}`;
		const outputs = {};
		// Alternate the first worker in each pair. Never run them concurrently.
		for (const runtime of i % 2 === 0 ? ["node", "native"] : ["native", "node"]) {
			try {
				const result = await run(runtime, scenario, workRoot);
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
				if (i >= 0) samples[runtime].push(...timings(scenario, result.runs));
			} catch (error) {
				throw new Error(`${label} (${runtime}): ${error.message}`, { cause: error });
			}
		}
		const diff = firstDifference(outputs.node, outputs.native);
		if (diff) throw new Error(`${label}: Node and native differ at ${diff.at}`);
	}
	const node = summarize(samples.node);
	const native = summarize(samples.native);
	return {
		name: scenario.name,
		metric: scenario.warmRpc ? "rpc-turn" : "worker-wall",
		build,
		node,
		native,
		speedup: node.medianMs / native.medianMs,
	};
}
