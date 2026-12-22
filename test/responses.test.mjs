import assert from "node:assert/strict";
import { test } from "node:test";
import { image, runProvider, skipRuntime } from "./provider-worker.mjs";

const thought = {
	type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Count" }],
	encrypted_content: "opaque-replay-value",
};
const tool = {
	type: "function_call", id: "fc_1", call_id: "call_1", name: "word_count",
	arguments: '{"text":"하나 둘"}', status: "completed",
};
const message = {
	type: "message", id: "msg_1", role: "assistant", phase: "final_answer", status: "completed",
	content: [{ type: "output_text", text: "두 단어", annotations: [] }],
};
const usage = {
	input_tokens: 18, output_tokens: 5, total_tokens: 23,
	input_tokens_details: { cached_tokens: 7 }, output_tokens_details: { reasoning_tokens: 3 },
};

function event(type, payload) {
	return "event: " + type + "\r\ndata: " + JSON.stringify({ type, ...payload }) + "\r\n\r\n";
}
function start(id) {
	const response = { id, object: "response", status: "in_progress", output: [] };
	return event("response.created", { response }) + event("response.in_progress", { response });
}
function item(state, output_index, item) {
	return event("response.output_item." + state, { output_index, item });
}
function finish(id, output) {
	return event("response.completed", { response: { id, object: "response", status: "completed", output, usage } });
}
const toolStart = item("added", 1, { ...tool, status: "in_progress", arguments: "" }) +
	event("response.function_call_arguments.delta", { output_index: 1, delta: '{"text":"하나' });
const toolReply = start("resp_1") + item("added", 0, { ...thought, encrypted_content: null, summary: [] }) +
	event("response.reasoning_summary_text.delta", { output_index: 0, delta: "Count" }) +
	item("done", 0, { ...thought, encrypted_content: null }) + toolStart +
	event("response.function_call_arguments.delta", { output_index: 1, delta: ' 둘"}' }) +
	event("response.function_call_arguments.done", { output_index: 1, arguments: tool.arguments }) +
	item("done", 1, tool) + finish("resp_1", [thought, tool]);
const text = item("added", 0, { ...message, status: "in_progress", content: [] }) +
	event("response.content_part.added", { output_index: 0, part: { type: "output_text", text: "", annotations: [] } }) +
	event("response.output_text.delta", { output_index: 0, content_index: 0, delta: "두 " }) +
	event("response.output_text.delta", { output_index: 0, content_index: 0, delta: "단어" }) +
	item("done", 0, message);

function run(t, runtime, ...turns) {
	return runProvider(t, runtime, {
		api: "openai-responses", turns, model: { id: "responses-test", reasoning: true },
		args: ["--no-builtin-tools", "--static-extensions", "word-count"],
	});
}

for (const runtime of ["node", "native"]) {
	const skip = skipRuntime(runtime);
	test(runtime + " sends images to the configured endpoint of a built-in Responses model", { skip }, async (t) => {
		const { requests, messages, code, stderr } = await runProvider(t, runtime, {
			provider: "openai", model: { id: "gpt-4o" }, turns: [start("resp_1") + text + finish("resp_1", [message])],
			args: ["@pixel.gif"], files: { "pixel.gif": Buffer.from(image, "base64") },
		});
		assert.equal(code, 0, stderr || messages.at(-1)?.errorMessage);
		assert.equal(requests[0].path, "/proxy/responses");
		assert.equal(requests[0].headers.authorization, "Bearer fixture-key");
		const { model, input } = requests[0].body;
		assert.equal(model, "gpt-4o");
		const block = input.at(-1).content.find((part) => part.type === "input_image");
		assert.equal(block.image_url, "data:image/gif;base64," + image);
	});

	test(runtime + " replays Responses reasoning and function results without a Node host", { skip }, async (t) => {
		const result = await run(t, runtime, toolReply, start("resp_2") + text + finish("resp_2", [message]));
		const { code, stderr, requests, messages } = result;
		assert.equal(code, 0, stderr || messages.at(-1)?.errorMessage);
		assert.equal(requests.length, 2, messages.at(-1)?.errorMessage);
		const [first, next] = requests;
		assert.equal(first.path, "/proxy/responses");
		assert.equal(first.headers.authorization, "Bearer fixture-key");
		assert.equal(first.body.model, "responses-test");
		assert.equal(first.body.stream, true);
		assert.equal(first.body.store, false);
		assert.equal(first.body.tools[0].type, "function");
		assert.equal(first.body.tools[0].name, tool.name);
		assert.equal(first.body.input.at(-1).content[0].text, "test prompt");
		const starts = result.records.filter((r) => r.type === "message_start" && r.message.role === "assistant");
		assert.equal(starts.length, 2);
		for (const { message } of starts) {
			assert.equal(message.responseId, undefined);
			assert.deepEqual(message.content, []);
		}
		assert.equal(messages[0].stopReason, "toolUse");
		assert.equal(messages[0].content[0].thinking, "Count");
		assert.equal(messages[0].content[1].id, "call_1|fc_1");
		assert.deepEqual(messages[0].content[1].arguments, { text: "하나 둘" });
		assert.equal(next.body.input.find((i) => i.type === "reasoning").encrypted_content, thought.encrypted_content);
		const output = next.body.input.find((i) => i.type === "function_call_output");
		assert.equal(output.call_id, tool.call_id);
		assert.match(JSON.stringify(output.output), /2 words/);
		assert.equal(messages[1].responseId, "resp_2");
		assert.equal(messages[1].content[0].text, "두 단어");
		assert.equal(messages[1].usage.cacheRead, 7);
		assert.equal(messages[1].usage.input, 11);
		assert.equal(messages[1].usage.reasoning, 3);
		assert.equal(messages[1].usage.totalTokens, 23);
	});

	test(runtime + " distinguishes Responses length limits from failures", { skip }, async (t) => {
		const incomplete = event("response.incomplete", { response: {
			id: "resp_1", status: "incomplete", output: [message], incomplete_details: { reason: "max_output_tokens" },
		} });
		const { messages } = await run(t, runtime, start("resp_1") + text + incomplete);
		assert.equal(messages[0].stopReason, "length");
		assert.equal(messages[0].rawStopReason, "incomplete.max_output_tokens");
	});

	for (const [name, stream, error] of [
		["truncated stream", text, /before a terminal response event/],
		["incomplete tool", toolStart + finish("resp_1", []), /unfinished tool call/],
		["malformed event", "data: {bad json}\n\n", /malformed server-sent event JSON/],
		["failed response", event("response.failed", { response: {
			id: "resp_1", status: "failed", error: { code: "invalid_request", message: "fixture failure" },
		} }), /invalid_request: fixture failure/],
	]) {
		test(runtime + " rejects a Responses " + name, { skip }, async (t) => {
			const { messages, requests } = await run(t, runtime, start("resp_1") + stream);
			assert.equal(messages[0].stopReason, "error");
			assert.match(messages[0].errorMessage, error);
			assert.equal(requests.length, 1);
		});
	}
}
