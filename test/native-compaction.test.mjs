// Check recovery through the actual RPC transport and the loopback OpenAI fixture.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { binaries, runScenario } from "./conformance/harness.mjs";

const summary = "checkpoint of earlier messages";
const prompts = ["seed", "prior", "trigger", "follow-up"].map((label) => label + " " + "x".repeat(154));
const scenario = {
	name: "rpc-compaction-retry",
	args: ["--mode", "rpc", "--no-tools", "--no-extensions", "--no-session"],
	settings: { compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 64 }, retry: { enabled: false } },
	rpc: prompts.map((message, i) => ({
		send: { id: String(i), type: "prompt", message },
		until: (event) => event.type === "agent_settled",
	})),
	turns: [
		{ text: ["first"] }, { text: ["second"] },
		{ status: 400, error: "This model's maximum context length is 32000 tokens. However, you requested 33000 tokens." },
		{ text: [summary] }, { text: ["recovered"] }, { text: ["done"] },
	],
};

for (const runtime of ["node", "native"]) {
	test(`${runtime} stores an overflow summary, retries once and keeps the summary on the next prompt`, {
		skip: !existsSync(binaries[runtime]) && !(runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1"),
	}, async (t) => {
		const work = mkdtempSync(join(tmpdir(), "pi-compact-"));
		t.after(() => rmSync(work, { recursive: true, force: true }));
		const { runs: [run], requests } = await runScenario(runtime, scenario, work);
		assert.equal(run.exitCode, 0, run.stderr);
		const ends = run.records.filter((event) => event.type === "compaction_end");
		assert.equal(ends.length, 1);
		assert.equal(ends[0].errorMessage, undefined);
		assert.equal(ends[0].reason, "overflow");
		assert.equal(ends[0].willRetry, true);
		assert.equal(ends[0].result.summary, summary);
		assert.equal(requests.length, 6);
		assert.equal(run.records.filter((event) => event.type === "agent_settled").length, 4);
		for (const [index, prompt] of [[4, prompts[2]], [5, prompts[3]]]) {
			const messages = requests[index].body.messages;
			assert.ok(JSON.stringify(messages).includes(summary));
			assert.ok(JSON.stringify(messages.at(-1)).includes(prompt));
		}
	});
}
