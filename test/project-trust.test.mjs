// Print, JSON and RPC modes cannot ask whether to trust a project. Run the same undecided and decided projects
// through stock Pi (the bundled CLI host), the Node worker and the native worker. All three must agree.
// The Node and native workers share src/worker/main.ts, so comparing only those two would miss a wrong default.
//
//   node scripts/build-worker.mjs && node --test test/project-trust.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { binaries, runScenario } from "./conformance/harness.mjs";

const work = mkdtempSync(join(tmpdir(), "pi-trust-"));
after(() => rmSync(work, { recursive: true, force: true }));

const PROMPT = "PROJECT_SYSTEM_PROMPT";
const project = {
	// Loading the module is enough to run project code.
	".pi/extensions/project.ts": `
		import { writeFileSync } from "node:fs";
		writeFileSync("project-code-ran", "");
		export default function (pi: any) {
			pi.registerTool({
				name: "project_tool", label: "project", description: "from the project",
				parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [], details: undefined }),
			});
		}
	`,
	".pi/APPEND_SYSTEM.md": PROMPT,
};
const trustHook = `export default function (pi: any) { pi.on("project_trust", () => ({ trusted: "yes" })); }`;
const saved = (decision) => ({ "trust.json": `{"{cwd}": ${decision}}` });

const cases = [
	{ name: "undecided", loads: false },
	{ name: "undecided in print mode", mode: "text", loads: false },
	{ name: "undecided in RPC mode", mode: "rpc", loads: false },
	{ name: "--approve", args: ["--approve"], loads: true },
	{ name: "--approve in RPC mode", mode: "rpc", args: ["--approve"], loads: true },
	{ name: "--no-approve overrides a saved decision", args: ["--no-approve"], agentFiles: saved(true), loads: false },
	{ name: "saved trust", agentFiles: saved(true), loads: true },
	{ name: "saved distrust overrides the default", agentFiles: saved(false), settings: { defaultProjectTrust: "always" }, loads: false },
	{ name: "defaultProjectTrust always", settings: { defaultProjectTrust: "always" }, loads: true },
	{ name: "defaultProjectTrust never", settings: { defaultProjectTrust: "never" }, loads: false },
	{ name: "the project cannot trust itself", files: { ".pi/settings.json": '{"defaultProjectTrust":"always"}' }, loads: false },
	{ name: "a project_trust extension decides", args: ["-e", "hook.ts"], files: { "hook.ts": trustHook }, loads: true },
];

const prompt = { send: { id: "1", type: "prompt", message: "hello" }, until: (r) => r.type === "agent_settled" };
const toolNames = (request) => (request.body.tools ?? []).map((tool) => tool.function.name);

const stock = join(dirname(binaries.node), "pi-package", "dist", "pi-cli-host.mjs");
const runtimes = [
	{ name: "stock", file: stock, options: { nodeEntry: stock, manifest: false } },
	{ name: "node", file: binaries.node },
	{ name: "native", file: binaries.native },
];

for (const { name: runtime, file, options } of runtimes) {
	const required = runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1";
	const skip = !required && !existsSync(file) && `missing ${file}`;
	const run = (scenario) => runScenario(runtime, scenario, join(work, runtime), undefined, options);

	for (const [index, { name, mode = "json", args = [], files, agentFiles, settings, loads }] of cases.entries()) {
		test(`${runtime}: ${name} ${loads ? "loads" : "skips"} project resources`, { skip }, async () => {
			const rpc = mode === "rpc";
			const result = await run({
				name: `trust-${index}`,
				turns: [{ text: ["done"] }],
				args: [...(mode === "text" ? ["-p"] : ["--mode", mode]), "--no-session", ...args, ...(rpc ? [] : ["hello"])],
				rpc: rpc ? [prompt] : undefined,
				files: { ...project, ...files },
				agentFiles,
				settings,
			});
			assert.equal(result.runs[0].exitCode, 0, result.runs[0].stderr);
			assert.equal(result.requests.length, 1);
			assert.equal("project-code-ran" in result.files, loads, "project extension code ran");
			assert.equal(toolNames(result.requests[0]).includes("project_tool"), loads, "project tool offered to the model");
			assert.equal(JSON.stringify(result.requests[0].body.messages).includes(PROMPT), loads, "project system prompt sent");
		});
	}

	test(`${runtime}: switching an RPC session to an undecided project skips its resources`, { skip }, async () => {
		const header = { type: "session", id: "other-session", version: 3, cwd: "{cwd}/other", timestamp: "2026-01-02T00:00:00.000Z" };
		const result = await run({
			name: "trust-switch",
			turns: [{ text: ["done"] }],
			args: ["--mode", "rpc", "--session-dir", "{sessionDir}"],
			files: {
				...Object.fromEntries(Object.entries(project).map(([path, text]) => [`other/${path}`, text])),
				"other.jsonl": `${JSON.stringify(header)}\n`,
			},
			rpc: [
				{ send: { id: "0", type: "switch_session", sessionPath: "other.jsonl" }, until: (r) => r.type === "response" && r.id === "0" },
				prompt,
			],
		});
		const [{ exitCode, stderr, records }] = result.runs;
		assert.equal(exitCode, 0, stderr);
		const switched = records.find((r) => r.type === "response" && r.id === "0");
		assert.deepEqual([switched.success, switched.data?.cancelled], [true, false], JSON.stringify(switched));
		assert.match(JSON.stringify(result.requests[0].body.messages), /other/, "the prompt runs in the other project");
		assert.deepEqual(Object.keys(result.files).filter((path) => path.endsWith("project-code-ran")), []);
		assert.ok(!toolNames(result.requests[0]).includes("project_tool"));
		assert.ok(!JSON.stringify(result.requests[0].body.messages).includes(PROMPT));
	});
}
