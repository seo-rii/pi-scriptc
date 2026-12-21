// Used by build-worker --pgo. Run an offline print session, then continue it over RPC.
// Keep this workload independent of the timed benchmarks. No user extensions or shell commands.
import assert from "node:assert/strict";
import { join } from "node:path";
import { outDir, runScenario } from "../test/conformance/harness.mjs";

assert.ok(process.env.PI_SCRIPTC_OUT && process.env.LLVM_PROFILE_FILE, "Run via build-worker.mjs --pgo");
const flags = [
	"--session-dir", "{sessionDir}", "--no-extensions", "--no-mcp", "--no-skills",
	"--no-prompt-templates", "--no-themes", "--no-context-files",
];
const scenario = {
	name: "profile",
	steps: [
		{ args: [...flags, "-p", "Save a greeting."] },
		{
			args: [...flags, "--mode", "rpc", "--continue"],
			rpc: ["What did you save?", "Translate it in the file."].map((message, id) => ({
				send: { id: String(id), type: "prompt", message },
				until: (event) => event.type === "agent_settled",
			})),
		},
	],
	turns: [
		{ toolCalls: [{ id: "write", name: "write", arguments: { path: "greeting.txt", content: "안녕하세요\n" } }] },
		{ text: ["Saved."] },
		{ toolCalls: [{ id: "read", name: "read", arguments: { path: "greeting.txt" } }] },
		{ text: ["안녕하세요"] },
		{
			toolCalls: [{
				id: "edit", name: "edit",
				arguments: { path: "greeting.txt", edits: [{ oldText: "안녕하세요", newText: "Good morning." }] },
			}],
		},
		{ text: ["Good ", "morning."] },
	],
};

const { runs, files, requests } = await runScenario("native", scenario, join(outDir, "training"));
for (const run of runs) assert.equal(run.exitCode, 0, run.stderr);
assert.equal(files["greeting.txt"], "Good morning.\n");
assert.equal(runs[0].stdout.trim(), "Saved.");
assert.equal(requests.length, scenario.turns.length);
assert.match(JSON.stringify(requests[2].body.messages), /Save a greeting/);
assert.equal(runs[1].records.filter((event) => event.type === "agent_settled").length, 2);
const results = runs[1].records.filter((event) => event.type === "tool_execution_end");
assert.deepEqual(results.map((event) => [event.toolName, event.isError]), [["read", false], ["edit", false]]);
assert.equal(results[0].result.content[0].text, "안녕하세요\n");
