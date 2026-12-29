// Used by build-worker --pgo. Train only the parts included in the selected build.
// Run offline with fixed inputs separate from the benchmarks. Never discover user extensions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { outDir, root, runScenario } from "../test/conformance/harness.mjs";

assert.ok(process.env.PI_SCRIPTC_OUT && process.env.LLVM_PROFILE_FILE, "Run via build-worker.mjs --pgo");
const parts = process.argv.slice(2);
const flags = [
	"--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
];
const session = ["--session-dir", "{sessionDir}", ...flags];

// Reopen a conversation of ordinary length. Its messages use the renderer's common paths: Markdown, code, lists,
// tables, links, wide characters and tool results.
const summary = `## 여행 준비 목록

The itinerary is ready. **Three items** still need a decision, and [the packing guide](https://example.com/packing)
covers the rest. 출발 전날까지 \`checklist.md\`를 확인하세요.

1. Confirm the train to Busan and the *return* ticket.
2. 숙소에 늦은 도착 시간을 알리기 🧳
   - The front desk closes at 22:00.
   - After that, use the code from the booking mail.
3. Share the plan with everyone.

| Day | 장소 | Hours |
| --- | --- | ---: |
| 1 | 해운대 | 4 |
| 2 | Gamcheon Culture Village | 3.5 |

> 비가 오면 둘째 날 일정을 실내로 옮깁니다. The museum opens at ten.

\`\`\`python
def total(days: list[Day]) -> float:
    # 이동 시간은 따로 더한다
    return sum(day.hours for day in days) + travel_time(days)
\`\`\`
`;
const usage = {
	input: 20, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 40,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function history(exchanges) {
	const timestamp = "2026-01-02T00:00:00.000Z";
	const lines = [{ type: "session", version: 3, id: "training", cwd: "{cwd}", timestamp }];
	const add = (message) => {
		const parentId = lines.length > 1 ? lines.at(-1).id : null;
		lines.push({ type: "message", id: lines.length.toString(16).padStart(8, "0"), parentId, timestamp, message: { ...message, timestamp: 1 } });
	};
	const reply = (content, stopReason) =>
		add({ role: "assistant", content, api: "openai-completions", provider: "fixture", model: "fixture-model", usage, stopReason });
	for (let i = 1; i <= exchanges; i++) {
		add({ role: "user", content: [{ type: "text", text: `Day ${i}: 일정을 정리하고 the plan을 업데이트해 줘` }] });
		reply([
			{ type: "text", text: "먼저 파일을 읽겠습니다." },
			{ type: "toolCall", id: `call-${i}`, name: "read", arguments: { path: `plans/day-${i}.md` } },
		], "toolUse");
		const text = Array.from({ length: 12 }, (_, line) => `${line + 9}:00 stop ${line + 1} 이동 ${line * 5}분`).join("\n");
		add({ role: "toolResult", toolCallId: `call-${i}`, toolName: "read", content: [{ type: "text", text }], isError: false });
		reply([{ type: "text", text: `${summary}\nPlan ${i} is saved.` }], "stop");
	}
	return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}
const EXCHANGES = 24;

// Draw each key separately, as when someone types.
const type = (text) => Array.from(text, (key) => ["", key]);
const repeat = (key, count) => Array.from({ length: count }, () => ["", key]);
const [PAGE_UP, PAGE_DOWN, WHEEL_UP, WHEEL_DOWN] = ["\x1b[5~", "\x1b[6~", "\x1b[<64;20;10M", "\x1b[<65;20;10M"];
const [LEFT, BACKSPACE, CTRL_D] = ["\x1b[D", "\x7f", "\x04"];
// Stream a few characters per event.
const stream = (text) => ({ text: text.match(/.{1,6}/gsu), chunkSplit: 160 });

const headless = {
	name: "headless",
	steps: [
		{ args: [...session, "-p", "Save a greeting."] },
		{
			args: [...session, "--mode", "rpc", "--continue"],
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
const terminal = {
	name: "terminal",
	files: { "history.jsonl": history(EXCHANGES), "greeting.txt": "Good morning.\n" },
	steps: [
		{
			args: [...flags, "--session", "history.jsonl"],
			terminal: [
				[`Plan ${EXCHANGES} is saved.`, "부"],
				...type("산에서 갈 곳을 more detail로 알려 줘?"),
				...repeat(LEFT, 1), ...repeat(BACKSPACE, 2), ...type(" 줘"),
				["", "\r"],
				["Fullscreen reply ends.", PAGE_UP],
				...repeat(PAGE_UP, 5), ...repeat(PAGE_DOWN, 6),
				...repeat(WHEEL_UP, 12), ...repeat(WHEEL_DOWN, 12),
				...type("/mod"), ...repeat(BACKSPACE, 4),
				["", CTRL_D],
			],
		},
		{
			args: [...flags, "--session", "history.jsonl", "--tui-mode", "regular"],
			terminal: [
				["Fullscreen reply ends.", "G"],
				...type("reeting 파일을 고쳐 줘"),
				["", "\r"],
				["Regular reply ends.", CTRL_D],
			],
		},
	],
	turns: [
		stream(`${summary}\nFullscreen reply ends.`),
		{ toolCalls: [{ id: "tui-read", name: "read", arguments: { path: "greeting.txt" } }] },
		{
			toolCalls: [{
				id: "tui-edit", name: "edit",
				arguments: { path: "greeting.txt", edits: [{ oldText: "Good morning.", newText: "좋은 아침입니다." }] },
			}],
		},
		stream(`${summary}\nRegular reply ends.`),
	],
};

// build-worker.mjs tells the profiles apart by the scenario's name. The worker finds no external tools. Its terminal
// driver needs script and stty from this process's PATH.
async function train(scenario) {
	const LLVM_PROFILE_FILE = process.env.LLVM_PROFILE_FILE.replace("%p", `${scenario.name}-%p`);
	const env = { ...process.env, LLVM_PROFILE_FILE, PATH: join(outDir, "empty") };
	if (scenario.name === "plugin") {
		assert.ok(env.PI_SCRIPTC_EXT_HOST, "Plugin training needs the built extension host");
		env.PI_SCRIPTC_NODE = process.execPath;
	} else if (scenario.name === "native-plugin") {
		// Even the full build must fail training if it falls back to the JavaScript entry.
		env.PI_SCRIPTC_NODE = join(outDir, "empty", "node");
		env.PI_SCRIPTC_EXT_HOST = join(outDir, "empty", "pi-ext-host.mjs");
	}
	const result = await runScenario("native", scenario, join(outDir, "training"), undefined, { env });
	for (const run of result.runs) assert.equal(run.exitCode, 0, run.stderr);
	assert.equal(result.requests.length, scenario.turns.length);
	return result;
}

if (parts.includes("headless")) {
	const { runs, files, requests } = await train(headless);
	assert.equal(files["greeting.txt"], "Good morning.\n");
	assert.equal(runs[0].stdout.trim(), "Saved.");
	assert.match(JSON.stringify(requests[2].body.messages), /Save a greeting/);
	assert.equal(runs[1].records.filter((event) => event.type === "agent_settled").length, 2);
	const results = runs[1].records.filter((event) => event.type === "tool_execution_end");
	assert.deepEqual(results.map((event) => [event.toolName, event.isError]), [["read", false], ["edit", false]]);
	assert.equal(results[0].result.content[0].text, "안녕하세요\n");
}
if (parts.includes("terminal")) {
	// Typing, streaming and tool results must have reached the session, not only the screen.
	const { files, requests } = await train(terminal);
	assert.equal(files["greeting.txt"], "좋은 아침입니다.\n");
	assert.match(JSON.stringify(requests[0].body.messages.at(-1)), /부산에서 갈 곳을 more detail로 알려 줘\?/);
	assert.match(JSON.stringify(requests[3].body.messages), /Fullscreen reply ends\..*Greeting 파일을 고쳐 줘/);
}
for (const name of ["plugin", "native-plugin"]) {
	if (!parts.includes(name)) continue;
	const native = name === "native-plugin";
	const pluginPath = native ? join(outDir, "route-label") : join(root, "test/fixtures/extensions/route-label.ts");
	if (native) {
		const manifest = JSON.parse(readFileSync(join(pluginPath, "pi-plugin.json"), "utf8"));
		assert.equal(manifest.executable, "pi-plugin");
		assert.equal(manifest.target, `${process.platform}-${process.arch}`);
		assert.deepEqual(manifest.plugins.map((item) => item.entry), ["route-label.js"]);
	}
	const { runs: [run], requests } = await train({
		name,
		args: [...flags, "--mode", "json", "--no-session", "--static-extensions", "none",
			"-e", pluginPath, "Prepare the departure board for the afternoon train."],
		turns: [
			{ toolCalls: [{ id: "board", name: "route_label", arguments: { destination: "대전", platform: 5 } }] },
			{ text: ["Board updated."] },
		],
	});
	assert.equal(run.manifest.runtime, "native");
	assert.deepEqual(run.manifest.extensions.static, []);
	assert.deepEqual(run.manifest.extensions.dynamic, [pluginPath]);
	assert.equal(run.manifest.extensions.dynamicHost, native ? "native-plugin" : "node-sidecar");
	for (const { body } of requests) {
		assert.equal(body.tools.filter((tool) => tool.function.name === "route_label").length, 1);
		assert.equal(body.messages[0].content.split("Use route_label for the departure board.").length, 2);
	}
	const tools = run.records.filter((event) => event.type === "tool_execution_end");
	assert.deepEqual(tools.map((event) => [event.toolName, event.isError]), [["route_label", false]]);
	assert.deepEqual(requests[1].body.messages.at(-1), { role: "tool", tool_call_id: "board", content: "대전 · Platform 5" });
	assert.equal(run.records.at(-1).type, "agent_settled");
}
console.log("Collected the training profiles");
