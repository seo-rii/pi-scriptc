// Node-vs-native conformance. Build first: node scripts/build-worker.mjs
//   node --test test/conformance.test.mjs
// Env: PI_SCRIPTC_RUNTIMES=node,native (default: both; native is skipped with a visible reason when the binary is
//      missing unless PI_SCRIPTC_REQUIRE_NATIVE=1), PI_SCRIPTC_SCENARIOS=name,name (subset).
// Writes out/conformance/report.json: per scenario and runtime, the outcome, wall time, the run manifest the worker
// wrote, and the hashes of the binaries and fixtures used.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { variants } from "../scripts/variants.mjs";
import { binaries, comparable, firstDifference, nativeVariant, root, runScenario, sha256File } from "./conformance/harness.mjs";
import { scenarios } from "./conformance/scenarios.mjs";

const workRoot = process.env.PI_SCRIPTC_OUT
	? path.join(path.resolve(process.env.PI_SCRIPTC_OUT), "conformance")
	: path.join(root, "out", "conformance");
const wantedRuntimes = (process.env.PI_SCRIPTC_RUNTIMES ?? "node,native").split(",");
const wantedScenarios = process.env.PI_SCRIPTC_SCENARIOS?.split(",");
const nativeAvailable = fs.existsSync(binaries.native);
if (process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1" && wantedRuntimes.includes("native")) {
	assert.ok(nativeAvailable, `native binary missing: ${binaries.native}`);
}
const runtimes = wantedRuntimes.filter((runtime) => runtime !== "native" || nativeAvailable);
const report = {
	schema: "pi-scriptc/conformance-report@1",
	host: { platform: process.platform, arch: process.arch, node: process.version },
	binaries: Object.fromEntries(
		Object.entries(binaries)
			.filter(([, file]) => fs.existsSync(file))
			.map(([name, file]) => [name, { file: path.relative(root, file), sha256: sha256File(file), bytes: fs.statSync(file).size }]),
	),
	fixtures: Object.fromEntries(
		[
			"test/fixtures/openai-server.mjs",
			"test/fixtures/extensions/edge.js",
			"test/fixtures/extensions/probe.ts",
			"test/fixtures/worker-scenarios.json",
			"test/conformance/scenarios.mjs",
		].map((file) => [file, sha256File(path.join(root, file))]),
	),
	skipped: wantedRuntimes.filter((runtime) => !runtimes.includes(runtime)).map((runtime) => ({ runtime, reason: "binary missing" })),
	scenarios: [],
};

fs.mkdirSync(workRoot, { recursive: true });

for (const scenario of scenarios) {
	if (wantedScenarios && !wantedScenarios.includes(scenario.name)) continue;
	// E3 extensions run in the Node host. test/variants.test.mjs checks how builds without one refuse them.
	const skip = scenario.level === "E3" && !variants[nativeVariant()].nodeHosts && "this variant has no extension host";
	test(`${scenario.name} [${scenario.level}]`, { skip }, async (t) => {
		const results = {};
		const entry = { name: scenario.name, level: scenario.level, runtimes: {} };
		report.scenarios.push(entry);
		for (const runtime of runtimes) {
			const result = await runScenario(runtime, scenario, workRoot);
			results[runtime] = result;
			entry.runtimes[runtime] = {
				exitCodes: result.runs.map((run) => run.exitCode),
				wallMs: result.runs.map((run) => run.wallMs),
				manifests: result.runs.map((run) => run.manifest),
				check: "pending",
			};
			await t.test(`${runtime}: scenario check`, () => {
				try {
					scenario.check(result);
					entry.runtimes[runtime].check = "pass";
				} catch (error) {
					entry.runtimes[runtime].check = `fail: ${error.message.split("\n")[0]}`;
					const stderr = result.runs.map((run) => run.stderr).join("\n").slice(-3000);
					error.message += `\n--- ${runtime} stderr (tail) ---\n${stderr}`;
					throw error;
				}
			});
		}
		if (scenario.compare !== false && results.node && results.native) {
			await t.test("node == native", () => {
				const node = comparable(results.node, scenario);
				const native = comparable(results.native, scenario);
				fs.writeFileSync(path.join(workRoot, scenario.name, "node.normalized.json"), JSON.stringify(node, null, 1));
				fs.writeFileSync(path.join(workRoot, scenario.name, "native.normalized.json"), JSON.stringify(native, null, 1));
				const diff = firstDifference(node, native);
				entry.identical = diff === null;
				if (diff) entry.firstDifference = diff;
				assert.equal(diff, null, `first difference at ${diff?.at}:\n node:   ${JSON.stringify(diff?.node)?.slice(0, 400)}\n native: ${JSON.stringify(diff?.native)?.slice(0, 400)}`);
			});
		}
	});
}

test.after(() => {
	fs.writeFileSync(path.join(workRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
});
