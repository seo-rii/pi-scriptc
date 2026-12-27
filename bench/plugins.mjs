// The stock CLI loads TypeScript in-process. Both native modes use the same executable.
import assert from "node:assert/strict";
import { join } from "node:path";
import { comparable, firstDifference, root } from "../test/conformance/harness.mjs";
import { summarize } from "./runner.mjs";

export const pluginFiles = {
	"word-count": join(root, "extensions/static/word-count.ts"),
	"protected-paths": join(root, "upstream/pi/packages/coding-agent/examples/extensions/protected-paths.ts"),
};

const hook = "The word_count tool counts words exactly; prefer it to estimating.";
const blocked = 'Path "example.env" is protected';
const inputs = [
	["one two three\nfour", 4, 2, 18],
	["  hello\tworld! \n next \n", 3, 3, 23],
	["한글 테스트\none 😀", 4, 2, 13],
	["", 0, 0, 0],
	[" alpha ", 1, 1, 7],
	["one\n\ntwo\tthree", 3, 3, 14],
];

export const cases = ["hook", "tool", "first-use", "two-plugins", "rpc"];
const modes = ["stock", "dynamic", "static"];

export function pluginScenario(name, mode) {
	const enabled = !mode.endsWith("-none");
	const plugins = !enabled ? [] : name === "two-plugins" ? ["word-count", "protected-paths"] : ["word-count"];
	const prompts = inputs.slice(0, name === "rpc" ? inputs.length : 1).map(([text, words, lines, characters], i) => ({
		id: "wc-" + (i + 1),
		prompt: "count these words " + (i + 1),
		text,
		details: { words, lines, characters },
		result: words + " words, " + lines + " lines, " + characters + " characters",
		answer: "Done " + (i + 1),
	}));
	const turns = [];
	for (const { id, text, answer } of prompts) {
		if (name !== "hook") turns.push({ toolCalls: [{ id, name: "word_count", arguments: { text } }] });
		if (name === "two-plugins") {
			turns.push({ toolCalls: [{ id: "write-1", name: "write", arguments: { path: "example.env", content: "fixture" } }] });
		}
		turns.push({ text: [answer] });
	}
	const rpc = name === "rpc" ? prompts.map(({ id, prompt }) => ({
		send: { id, type: "prompt", message: prompt },
		until: (r) => r.type === "agent_settled",
	})) : undefined;
	const args = [
		"--mode", rpc ? "rpc" : "json", "--no-session", "--no-extensions", "--no-mcp",
		"--no-context-files", "--no-skills", "--no-prompt-templates", "--no-themes",
		"--system-prompt", "Benchmark fixture.",
		...(mode === "static" ? ["--static-extensions", plugins.join(",")] : plugins.flatMap((p) => ["-e", pluginFiles[p]])),
		...(rpc ? [] : [prompts[0].prompt]),
	];
	return { name, mode, plugins, prompts, args, rpc, turns, settings: { retry: { enabled: false } } };
}

export function checkPluginResult(scenario, result) {
	const { name, plugins, prompts, turns, rpc } = scenario;
	const { runs: [run], requests, files } = result;
	assert.equal(run.exitCode, 0, run.stderr);
	assert.deepEqual(files, {}, "unexpected file write");
	assert.equal(requests.length, turns.length, "wrong model request count");
	const enabled = plugins.length > 0;
	for (const { body } of requests) {
		assert.equal(body.model, "fixture-model");
		const system = body.messages[0];
		assert.equal(system.role, "system");
		assert.equal(system.content.split(hook).length - 1, Number(enabled), "wrong before_agent_start hook count");
		assert.deepEqual(body.tools.map((t) => t.function.name), ["read", "bash", "edit", "write", ...(enabled ? ["word_count"] : [])]);
	}
	const events = (type) => run.records.filter((r) => r.type === type);
	assert.deepEqual(events("agent_settled").map((e) => e.aborted), prompts.map(() => false));
	assert.deepEqual(events("response").map((e) => [e.id, e.command, e.success]), (rpc ?? []).map(({ send }) => [send.id, "prompt", true]));
	assert.equal(run.rpcMs.length, rpc?.length ?? 0);
	const answers = events("message_end").map((e) => e.message).filter((m) => m.role === "assistant" && m.stopReason === "stop");
	assert.deepEqual(answers.map((m) => m.content), prompts.map((p) => [{ type: "text", text: p.answer }]));
	const tools = events("tool_execution_end");
	let index = 0;
	for (const prompt of prompts) {
		const user = requests[index++].body.messages.at(-1);
		assert.deepEqual(user, { role: "user", content: [{ type: "text", text: prompt.prompt }] });
		if (name === "hook") continue;
		const call = turns[index - 1].toolCalls[0];
		const messages = requests[index++].body.messages;
		const sent = messages.at(-2).tool_calls;
		assert.equal(sent.length, 1);
		assert.equal(sent[0].id, call.id);
		assert.equal(sent[0].function.name, call.name);
		assert.deepEqual(JSON.parse(sent[0].function.arguments), call.arguments);
		assert.deepEqual(messages.at(-1), { role: "tool", tool_call_id: prompt.id, content: prompt.result });
		const event = tools.shift();
		assert.equal(event?.toolCallId, prompt.id, "missing word_count result");
		assert.equal(event.toolName, "word_count");
		assert.equal(event.isError, false);
		assert.deepEqual(event.result, { content: [{ type: "text", text: prompt.result }], details: prompt.details });
		if (name === "two-plugins") {
			const write = tools.shift();
			assert.equal(write?.toolName, "write");
			assert.equal(write.isError, true);
			assert.equal(write.result.content[0].text, blocked);
			assert.deepEqual(requests[index++].body.messages.at(-1), { role: "tool", tool_call_id: "write-1", content: blocked });
		}
	}
	assert.equal(tools.length, 0, "extra tool execution");
}

// Stock emits an empty assistant start. The headless provider can already have the
// first SSE fragment and response id at this point. Keep all deltas and finished messages.
export function pluginComparison(result, scenario) {
	const output = comparable(result, scenario);
	for (const { type, message } of output.runs[0].records) {
		if (type === "message_start" && message.role === "assistant" && message.stopReason === "pending") {
			delete message.content;
			delete message.responseId;
		}
	}
	return output;
}

// Rotate the starting point and reverse every second round. Each pair trades places.
export function runOrder(labels, round) {
	const i = Math.floor(round / 2) % labels.length;
	const order = labels.slice(i).concat(labels.slice(0, i));
	return round % 2 ? order.reverse() : order;
}

export async function measurePlugins(name, { warmup, runs, memory }, launch) {
	const labels = name === "hook" ? [...modes, "stock-none", "native-none"] : modes;
	const samples = Object.fromEntries(labels.map((label) => [label, { ms: [], peaks: [], first: [] }]));
	const scenarios = Object.fromEntries(labels.map((label) => [label, pluginScenario(name, label)]));
	const order = [];
	for (let i = -warmup; i < runs; i++) {
		const sequence = runOrder(labels, i < 0 ? i + warmup : i);
		if (i >= 0) order.push(sequence);
		const reference = new Map();
		for (const label of sequence) {
			try {
				const scenario = scenarios[label];
				const result = await launch(scenario);
				checkPluginResult(scenario, result);
				const output = pluginComparison(result, scenario);
				const enabled = scenario.plugins.length > 0;
				if (!reference.has(enabled)) reference.set(enabled, output);
				const diff = firstDifference(reference.get(enabled), output);
				if (diff) throw new Error("outputs differ at " + diff.at);
				const [run] = result.runs;
				if (i >= 0) {
					if (scenario.rpc) samples[label].first.push(run.rpcMs[0]);
					samples[label].ms.push(...(scenario.rpc ? run.rpcMs.slice(1) : [run.wallMs]));
					if (memory) samples[label].peaks.push(run.peakRssKiB);
				}
			} catch (error) {
				const phase = i < 0 ? "warmup " + (i + warmup + 1) : "run " + (i + 1);
				throw new Error([name, label, phase, error.message].join(" "), { cause: error });
			}
		}
	}
	const row = { name, metric: name === "rpc" ? "rpc-turn" : "worker-wall", order };
	for (const [label, { ms, peaks, first }] of Object.entries(samples)) {
		row[label] = summarize(ms, memory ? peaks : undefined);
		if (first.length) row[label].firstPrompt = summarize(first);
	}
	return row;
}
