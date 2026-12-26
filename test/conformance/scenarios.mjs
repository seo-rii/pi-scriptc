// Conformance scenarios. Each runs against the fixture server with scripted model turns; `check` states what the
// scenario is for and is asserted on BOTH runtimes, then the Node and native results are compared (unless
// `compare` is false, for scenarios whose output depends on timing).
import assert from "node:assert/strict";
import inputs from "../fixtures/worker-scenarios.json" with { type: "json" };

const probeExtension = "{root}/test/fixtures/extensions/probe.ts";
const edgeExtension = "{root}/test/fixtures/extensions/edge.js";
const toolResults = (run) =>
	run.records.filter((record) => record.type === "tool_execution_end").map((record) => ({
		name: record.toolName,
		isError: record.isError,
		text: record.result.content.map((part) => part.text ?? "").join(""),
	}));
const requestText = (request) => JSON.stringify(request.body);
const noRetry = { retry: { enabled: false } };

export const scenarios = [
	{
		name: "basic-static-tool",
		level: "E1",
		...inputs["basic-static-tool"],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			assert.deepEqual(toolResults(run), [
				{ name: "word_count", isError: false, text: "4 words, 2 lines, 18 characters" },
				{ name: "read", isError: false, text: "hello from the fixture\n" },
			]);
			// word-count's before_agent_start handler extends the system prompt sent to the provider.
			assert.match(requestText(result.requests[0]), /prefer it to estimating/);
			// The fixture sends the ID in the first chunk, after the start event.
			const first = run.records.find((r) => r.type === "message_start" && r.message.role === "assistant");
			const last = run.records.find((r) => r.type === "message_end" && r.message.role === "assistant");
			assert.equal(first.message.responseId, undefined);
			assert.equal(last.message.responseId, "chatcmpl-fixture-1");
			assert.equal(run.records.at(-1).type, "agent_settled");
		},
	},
	{
		name: "typed-model-overrides",
		level: "E0",
		settings: noRetry,
		args: ["--mode", "json", "--no-session", "--no-tools", "reply to the chat model"],
		providerConfig: {
			models: [
				{ id: "fixture-model", headers: { "X-Fixture-Model": "base" } },
				{ id: "fixture-model", type: "image", api: "test-images" },
				{ id: "fixture-model", type: "classifier", api: "typesafe-system-one", contextWindow: 2048 },
			],
			modelOverrides: { "fixture-model": { headers: { "X-Fixture-Model": "chat" } } },
			imageModelOverrides: { "fixture-model": { headers: { "X-Fixture-Model": "image" } } },
			classifierModelOverrides: { "fixture-model": { headers: { "X-Fixture-Model": "classifier" } } },
		},
		turns: [{ text: ["chat reply"] }],
		check({ runs: [run], requests }) {
			assert.equal(run.signal, null);
			assert.equal(run.exitCode, 0, run.stderr);
			assert.equal(requests.length, 1);
			assert.equal(requests[0].body.model, "fixture-model");
			assert.equal(requests[0].modelHeader, "chat");
			const reply = run.records.find((r) => r.type === "message_end" && r.message.role === "assistant");
			assert.equal(reply.message.content[0].text, "chat reply");
		},
	},
	{
		// Anthropic-style prompt caching through an OpenAI-compatible endpoint: the provider writes cache_control into
		// the request's system prompt, last tool and last conversation message after building them.
		name: "provider-cache-control",
		level: "E0",
		args: ["--mode", "json", "--no-session", "--tools", "read", "read the file"],
		modelCompat: { cacheControlFormat: "anthropic" },
		files: { "hello.txt": "cached hello\n" },
		turns: [{ toolCalls: [{ id: "r1", name: "read", arguments: { path: "hello.txt" } }] }, { text: ["read it"] }],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			for (const request of result.requests) {
				const body = request.body;
				const marked = (part) => part?.cache_control?.type === "ephemeral";
				const system = body.messages.find((m) => m.role === "system" || m.role === "developer");
				assert.ok(Array.isArray(system.content) && marked(system.content.at(-1)), "system prompt marked");
				assert.ok(marked(body.tools.at(-1)), "last tool marked");
				const last = body.messages.at(-1);
				assert.ok(Array.isArray(last.content) && marked(last.content.at(-1)), `last ${last.role} message marked`);
			}
		},
	},
	{
		name: "builtin-tools",
		level: "E0",
		args: ["--mode", "json", "--no-session", "--tools", "read,bash,edit,write,ls,grep,find", "edit the notes"],
		files: { "notes.txt": "alpha\nbeta\ngamma\n", "src/a.ts": "export const a = 1;\n", "src/b.ts": "// TODO: b\n" },
		turns: [
			{ toolCalls: [{ id: "t1", name: "write", arguments: { path: "out/new.txt", content: "created\nby write\n" } }] },
			{ toolCalls: [{ id: "t2", name: "edit", arguments: { path: "notes.txt", edits: [{ oldText: "beta", newText: "BETA" }] } }] },
			// stdout and stderr are separate pipes: the order a reader sees writes on the two is a race, in Node as
			// natively. Each streamed update also carries whatever output had arrived, so which writes share one
			// chunk is timing too. The pauses keep the merged output, and the chunks, in one order.
			{ toolCalls: [{ id: "t3", name: "bash", arguments: { command: "echo out; sleep 0.3; cat notes.txt; sleep 0.3; echo err 1>&2" } }] },
			{ toolCalls: [{ id: "t4", name: "ls", arguments: { path: "." } }] },
			{ toolCalls: [{ id: "t5", name: "grep", arguments: { pattern: "TODO", path: "src" } }] },
			{ toolCalls: [{ id: "t6", name: "find", arguments: { pattern: "*.ts", path: "src" } }] },
			{ toolCalls: [{ id: "t7", name: "read", arguments: { path: "notes.txt", offset: 2, limit: 1 } }] },
			{ toolCalls: [{ id: "t8", name: "edit", arguments: { path: "notes.txt", edits: [{ oldText: "missing", newText: "x" }] } }] },
			{ toolCalls: [{ id: "t9", name: "bash", arguments: { command: "exit 3" } }] },
			{ text: ["done"] },
		],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			assert.equal(result.files["out/new.txt"], "created\nby write\n");
			assert.equal(result.files["notes.txt"], "alpha\nBETA\ngamma\n");
			const results = toolResults(run);
			assert.deepEqual(
				results.map((r) => [r.name, r.isError]),
				[
					["write", false],
					["edit", false],
					["bash", false],
					["ls", false],
					["grep", false],
					["find", false],
					["read", false],
					["edit", true],
					["bash", true],
				],
			);
			assert.match(results[2].text, /out/);
			assert.match(results[2].text, /BETA/);
			assert.match(results[4].text, /b\.ts.*TODO/);
			assert.match(results[5].text, /a\.ts/);
			assert.match(results[6].text, /BETA/);
		},
	},
	{
		name: "literal-file-paths",
		level: "E0",
		args: ["--mode", "json", "--no-session", "--tools", "read,edit,write", "update the memo"],
		// A leading @ and an ideographic space can both be part of a real filename.
		files: { "@회의\u3000메모.txt": "original\n", "@회의 메모.txt": "plain space\n", "회의\u3000메모.txt": "no prefix\n" },
		turns: [
			{ toolCalls: [{ id: "r", name: "read", arguments: { path: "@회의\u3000메모.txt" } }] },
			{ toolCalls: [{
				id: "e", name: "edit",
				arguments: { path: "@회의\u3000메모.txt", edits: [{ oldText: "original", newText: "updated" }] },
			}] },
			{ toolCalls: [{ id: "w", name: "write", arguments: { path: "@새\u3000메모.txt", content: "new\n" } }] },
			{ text: ["done"] },
		],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			const results = toolResults(run);
			assert.deepEqual(results.map((r) => [r.name, r.isError]), [["read", false], ["edit", false], ["write", false]]);
			assert.equal(results[0].text, "original\n");
			assert.equal(result.files["@회의\u3000메모.txt"], "updated\n");
			assert.equal(result.files["@회의 메모.txt"], "plain space\n");
			assert.equal(result.files["회의\u3000메모.txt"], "no prefix\n");
			assert.equal(result.files["@새\u3000메모.txt"], "new\n");
		},
	},
	{
		name: "static-guards-print",
		level: "E1",
		// No UI in json mode: protected-paths blocks writes to .env, permission-gate blocks rm -rf.
		args: ["--mode", "json", "--no-session", "--static-extensions", "protected-paths,permission-gate", "clean up"],
		files: { ".env": "SECRET=keep\n", "build/keep.txt": "keep\n" },
		turns: [
			{ toolCalls: [{ id: "g1", name: "write", arguments: { path: ".env", content: "SECRET=overwritten\n" } }] },
			{ toolCalls: [{ id: "g2", name: "bash", arguments: { command: "rm -rf build" } }] },
			{ toolCalls: [{ id: "g3", name: "bash", arguments: { command: "echo safe" } }] },
			{ text: ["ok"] },
		],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			assert.equal(result.files[".env"], "SECRET=keep\n");
			assert.equal(result.files["build/keep.txt"], "keep\n");
			const results = toolResults(run);
			assert.equal(results[0].isError, true);
			assert.match(results[0].text, /protected/);
			assert.equal(results[1].isError, true);
			assert.match(results[1].text, /Dangerous command blocked/);
			assert.deepEqual([results[2].isError, results[2].text.trim()], [false, "safe"]);
		},
	},
	{
		name: "rpc-static-command-and-dialog",
		level: "E1",
		// RPC has UI: /pirate toggles a mode through a command, permission-gate asks through a select dialog.
		args: ["--mode", "rpc", "--no-session", "--static-extensions", "pirate,permission-gate"],
		files: { "build/keep.txt": "keep\n" },
		turns: [
			{ toolCalls: [{ id: "p1", name: "bash", arguments: { command: "rm -rf build" } }] },
			{ text: ["Arrr, done."] },
		],
		rpc: [
			{ send: { id: "1", type: "prompt", message: "/pirate" }, until: (r) => r.type === "response" && r.id === "1" },
			{ send: { id: "2", type: "prompt", message: "remove build" }, until: (r) => r.type === "extension_ui_request" && r.method === "select" },
			{
				send: (records) => ({
					type: "extension_ui_response",
					id: records.find((r) => r.type === "extension_ui_request" && r.method === "select").id,
					value: "No",
				}),
				until: (r) => r.type === "agent_settled",
			},
			{ send: { id: "3", type: "get_state" }, until: (r) => r.type === "response" && r.id === "3" },
		],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			assert.match(requestText(result.requests[0]), /PIRATE MODE/);
			assert.equal(result.files["build/keep.txt"], "keep\n");
			const notify = run.records.find((r) => r.type === "extension_ui_request" && r.method === "notify");
			assert.match(notify.message, /Pirate mode enabled/);
			const [blocked] = toolResults(run);
			assert.deepEqual([blocked.isError, blocked.text], [true, "Blocked by user"]);
		},
	},
	{
		name: "dynamic-extension",
		level: "E3",
		args: ["--mode", "json", "--no-session", "--static-extensions", "word-count", "-e", probeExtension, "!probe hello"],
		turns: [
			{ text: ["Counting."], toolCalls: [{ id: "d1", name: "slow_count", arguments: { n: 3, ms: 10 } }] },
			{ text: ["State."], toolCalls: [{ id: "d2", name: "probe_state", arguments: {} }] },
			{
				text: ["Late."],
				toolCalls: [
					{ id: "d3", name: "late_tool", arguments: { x: "yes" } },
					{ id: "d4", name: "word_count", arguments: { text: "a b" } },
				],
			},
			{ text: ["Failing."], toolCalls: [{ id: "d5", name: "fail_tool", arguments: {} }] },
			{ text: ["All done."] },
		],
		// Tool calls in one turn run in parallel; their end events may interleave differently between runs.
		ignoreEventTypes: ["tool_execution_update"],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			const user = run.records.find((r) => r.type === "message_end" && r.message.role === "user");
			assert.equal(user.message.content[0].text, "HELLO", "input handler transformed the prompt");
			const results = Object.fromEntries(toolResults(run).map((r) => [r.name, r]));
			assert.equal(results.slow_count.text, "counted to 3");
			assert.equal(results.late_tool.text, "late yes");
			assert.equal(results.word_count.text, "2 words, 1 lines, 3 characters");
			assert.deepEqual([results.fail_tool.isError, results.fail_tool.text], [true, "fail_tool failed on purpose"]);
			const state = JSON.parse(results.probe_state.text);
			assert.equal(state.mode, "json");
			assert.equal(state.model, "fixture-model");
			assert.ok(state.activeTools.includes("late_tool") || state.activeTools.includes("slow_count"));
			// context handler appended a message; before_provider_headers added a header (not visible in body).
			assert.match(requestText(result.requests[0]), /probe context/);
			assert.ok(run.records.some((r) => r.type === "session_info_changed" && r.name === "probe session"));
			// Extension console output goes to stderr, never into the JSON stream.
			assert.ok(run.records.every((r) => !("unparsedLine" in r)));
			assert.match(run.stderr, /probe: console\.log during load/);
		},
	},
	{
		name: "dynamic-edge-cases",
		level: "E3",
		// Loose values an untyped extension may hand Pi (see test/fixtures/extensions/edge.js and ext-wire.ts).
		args: ["--mode", "json", "--no-session", "-e", edgeExtension, "go"],
		turns: [
			{ text: ["Bare."], toolCalls: [{ id: "e1", name: "bare_tool", arguments: {} }] },
			{ text: ["Asking."], toolCalls: [{ id: "e2", name: "ask_model", arguments: { q: "ping" } }] },
			// Served to the ask_model tool's ctx.modelRegistry.complete() call.
			{ text: ["pong"] },
			// edge.js's message_end handler replaces this message's text, keeping the tool call.
			{ text: ["REWRITE-ME"], toolCalls: [{ id: "e3", name: "edge_state", arguments: {} }] },
			{ text: ["Done."] },
		],
		ignoreEventTypes: ["tool_execution_update"],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			const results = Object.fromEntries(toolResults(run).map((r) => [r.name, r]));
			assert.deepEqual([results.bare_tool.isError, results.bare_tool.text], [false, ""], "a missing content is empty");
			assert.equal(results.ask_model.text, "model said: pong");
			// tool_call returned true (no block); tool_result kept the content (null) and replaced details.
			const end = run.records.find((r) => r.type === "tool_execution_end" && r.toolName === "edge_state");
			assert.equal(end.isError, false);
			assert.deepEqual(end.result.details, { patched: true });
			const state = JSON.parse(results.edge_state.text);
			assert.equal(state.catalogHasEdgeModel, true, "the provider registered without its oauth functions");
			assert.equal(state.allCount, true);
			assert.deepEqual(state.signals, [{ defaulted: true }], "emit(undefined) reaches the listener as undefined");
			assert.match(run.stderr, /registerProvider\(edge-provider\) config members holding functions \(oauth\) is not supported/);
			assert.doesNotMatch(run.stderr, /could not resolve/);
			// The replacement reaches the loop's context: the request after that turn carries it, not the original.
			const afterRewrite = requestText(result.requests.at(-1));
			assert.match(afterRewrite, /rewritten by message_end/);
			assert.doesNotMatch(afterRewrite, /REWRITE-ME/);
			// turn_end runs once per turn: one edge-turn entry each.
			const turnEntries = run.records.filter((r) => r.type === "entry_appended" && r.entry.customType === "edge-turn");
			assert.equal(turnEntries.length, run.records.filter((r) => r.type === "turn_end").length);
		},
	},
	{
		name: "rpc-dynamic-command-dialog",
		level: "E3",
		args: ["--mode", "rpc", "--no-session", "-e", probeExtension],
		turns: [],
		rpc: [
			{ send: { id: "1", type: "prompt", message: "/probe abc" }, until: (r) => r.type === "extension_ui_request" && r.method === "input" },
			{
				send: (records) => ({
					type: "extension_ui_response",
					id: records.find((r) => r.type === "extension_ui_request" && r.method === "input").id,
					value: "typed",
				}),
				// Wait for the prompt's own response, not just the command's last UI call: the response needs one more
				// round trip to the extension host, so a request sent earlier may be answered first, in either runtime.
				until: (r) => r.type === "response" && r.id === "1",
			},
			{ send: { id: "2", type: "get_commands" }, until: (r) => r.type === "response" && r.id === "2" },
		],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			const notes = run.records.filter((r) => r.type === "extension_ui_request" && r.method === "notify").map((r) => r.message);
			assert.ok(notes.includes("probe command: abc -> typed"), JSON.stringify(notes));
			assert.ok(run.records.some((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusText === "running"));
			const commands = run.records.find((r) => r.type === "response" && r.id === "2");
			assert.ok(commands.success, JSON.stringify(commands));
			assert.ok(JSON.stringify(commands.data).includes("probe"));
		},
	},
	{
		name: "session-continue",
		level: "E0",
		...inputs["session-continue"],
		check(result) {
			assert.deepEqual(result.runs.map((run) => run.exitCode), [0, 0], result.runs.map((r) => r.stderr).join("\n"));
			const second = requestText(result.requests[1]);
			assert.match(second, /first question/);
			assert.match(second, /first answer/);
			assert.match(second, /second question/);
			const sessionFiles = Object.keys(result.sessions);
			assert.equal(sessionFiles.length, 1, sessionFiles.join(", "));
			const entries = Object.values(result.sessions)[0].trim().split("\n").map((line) => JSON.parse(line));
			const messages = entries.filter((e) => e.type === "message").map((e) => e.message.role);
			assert.deepEqual(messages, ["system", "user", "assistant", "user", "assistant"]);
		},
	},
	{
		name: "provider-error",
		level: "E0",
		settings: noRetry,
		args: ["--mode", "json", "--no-session", "trigger an error"],
		turns: [{ status: 500, error: "fixture upstream exploded" }],
		check(result) {
			const [run] = result.runs;
			const end = run.records.filter((r) => r.type === "message_end" && r.message.role === "assistant").at(-1);
			assert.equal(end.message.stopReason, "error");
			assert.match(end.message.errorMessage, /500/);
		},
	},
	{
		// The patterns that classify an error compile on first use (patch 0070), so run both of them.
		name: "provider-retry",
		level: "E0",
		settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		args: ["--mode", "json", "--no-session", "retry this"],
		turns: [{ status: 503, error: "Service Unavailable" }, { text: "recovered" }],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			assert.equal(result.requests.length, 2);
			assert.deepEqual(
				run.records.filter((r) => r.type.startsWith("auto_retry")).map((r) => [r.type, r.attempt, r.success]),
				[["auto_retry_start", 1, undefined], ["auto_retry_end", 1, true]],
			);
			const end = run.records.filter((r) => r.type === "message_end" && r.message.role === "assistant").at(-1);
			assert.equal(end.message.content[0].text, "recovered");
		},
	},
	{
		name: "provider-limit-no-retry",
		level: "E0",
		settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		args: ["--mode", "json", "--no-session", "do not retry this"],
		turns: [{ status: 429, error: "quota exceeded" }, { text: "unreachable" }],
		check(result) {
			const [run] = result.runs;
			assert.equal(result.requests.length, 1);
			assert.ok(!run.records.some((r) => r.type.startsWith("auto_retry")));
		},
	},
	{
		name: "rpc-abort",
		level: "E3",
		compare: false,
		args: ["--mode", "rpc", "--no-session", "-e", probeExtension],
		turns: [{ toolCalls: [{ id: "a1", name: "slow_count", arguments: { n: 200, ms: 20 } }] }, { text: ["after abort"] }],
		rpc: [
			{ send: { id: "1", type: "prompt", message: "count slowly" }, until: (r) => r.type === "tool_execution_update" },
			{ send: { id: "2", type: "abort" }, until: (r) => r.type === "agent_settled" },
		],
		check(result) {
			const [run] = result.runs;
			assert.equal(run.exitCode, 0, run.stderr);
			const [counted] = toolResults(run);
			assert.match(counted.text, /^aborted at \d+$/);
			assert.ok(Number(counted.text.split(" ").at(-1)) < 200);
			assert.equal(result.requests.length, 1, "no further provider request after abort");
		},
	},
];
