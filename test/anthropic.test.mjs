import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import ReferenceAnthropic from "@anthropic-ai/sdk";
import Anthropic, { APIError } from "../overlays/pi/packages/ai/src/pi-scriptc/anthropic-lite.ts";
import { image, runProvider, skipRuntime } from "./provider-worker.mjs";

// Only compare the HTTP fields relevant to Pi. The SDK also sends its own telemetry.
const baseURL = "http://127.0.0.1:1/proxy/";
const params = {
	model: "fixture-model", messages: [{ role: "user", content: "hello" }], max_tokens: 400, stream: true,
	betas: ["first", "second"], workspace_id: "fixture-workspace", user_profile_id: "fixture-user",
	thread: { type: "create" }, extra: "set by onPayload",
};

async function capture(Client, auth) {
	let request;
	const client = new Client({
		...auth, baseURL, defaultHeaders: { "x-custom": "fixture", "x-removed": null },
		fetch: async (url, init) => {
			const headers = new Headers(init.headers);
			const names = ["anthropic-version", "anthropic-beta", "x-api-key", "authorization", "content-type",
				"x-custom", "x-removed", "anthropic-workspace-id", "anthropic-user-profile-id"];
			request = {
				url: String(url), method: init.method, body: JSON.parse(init.body),
				headers: Object.fromEntries(names.map((name) => [name, headers.get(name)])),
			};
			return new Response("mock");
		},
	});
	const response = await client.beta.messages.create(params, { maxRetries: 0 }).asResponse();
	assert.equal(await response.text(), "mock");
	return request;
}

test("Anthropic Messages request path, JSON and auth headers match the pinned SDK", async () => {
	for (const auth of [{ apiKey: "fixture-key", authToken: null }, { apiKey: null, authToken: "fixture-token" }]) {
		assert.deepEqual(await capture(Anthropic, auth), await capture(ReferenceAnthropic, auth));
	}
});

test("Anthropic HTTP failures keep retry headers and structured error codes", async () => {
	const failure = { type: "error", error: {
		type: "invalid_request_error", message: "Thread unavailable", details: { error_code: "thread_not_found" },
	} };
	const client = new Anthropic({
		baseURL, apiKey: "fixture-key", authToken: null,
		fetch: async () => Response.json(failure, { status: 400, headers: { "x-should-retry": "false" } }),
	});
	await assert.rejects(client.beta.messages.create(params, {}).asResponse(), (error) => {
		assert.ok(error instanceof APIError);
		assert.equal(error.status, 400);
		assert.equal(error.type, failure.error.type);
		assert.deepEqual(error.error, failure);
		assert.equal(error.headers.get("x-should-retry"), "false");
		assert.equal(error.message, "400 " + JSON.stringify(failure));
		return true;
	});
});

test("Anthropic requests support timeouts and caller cancellation", async () => {
	const client = new Anthropic({
		baseURL, apiKey: "fixture-key", authToken: null,
		fetch: async (_, { signal }) => {
			await once(signal, "abort");
			throw signal.reason;
		},
	});
	await assert.rejects(client.beta.messages.create(params, { timeout: 5 }).asResponse(), /timed out/);
	const controller = new AbortController();
	const pending = client.beta.messages.create(params, { signal: controller.signal }).asResponse();
	controller.abort();
	await assert.rejects(pending, /aborted/);
});

function event(type, payload = {}) {
	return "event: " + type + "\r\ndata: " + JSON.stringify({ type, ...payload }) + "\r\n\r\n";
}

function reply(tool = false) {
	const blocks = tool
		? [
			[{ type: "thinking", thinking: "", signature: "" },
				{ type: "thinking_delta", thinking: "plan" }, { type: "signature_delta", signature: "opaque" }],
			[{ type: "tool_use", id: "call_1", name: "read", input: {} },
				{ type: "input_json_delta", partial_json: '{"path":' }, { type: "input_json_delta", partial_json: '"sample.txt"}' }],
		]
		: [[{ type: "text", text: "" }, { type: "text_delta", text: "읽었어요" }, { type: "citations_delta" }]];
	return [
		event("message_start", { message: { id: tool ? "msg_1" : "msg_2", model: params.model, usage: { input_tokens: 11 } } }),
		...blocks.flatMap(([content_block, ...deltas], index) => [
			event("content_block_start", { index, content_block }),
			...deltas.map((delta) => event("content_block_delta", { index, delta })),
			event("content_block_stop", { index }),
		]),
		event("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } }),
		event("message_stop"),
	].join("");
}

function runWorker(t, runtime, turns, compat = {}) {
	return runProvider(t, runtime, {
		api: "anthropic-messages", turns, model: { id: params.model, compat }, args: ["--tools", "read"],
		files: { "sample.txt": "fixture result" },
	});
}

for (const runtime of ["node", "native"]) {
	const skip = skipRuntime(runtime);
	test(`${runtime} sends images to the configured endpoint of a built-in Anthropic model`, { skip }, async (t) => {
		const { requests, messages, code, stderr } = await runProvider(t, runtime, {
			provider: "anthropic", model: { id: "claude-sonnet-4-6" }, turns: [reply()],
			args: ["@pixel.gif"], files: { "pixel.gif": Buffer.from(image, "base64") },
		});
		assert.equal(code, 0, stderr || messages.at(-1)?.errorMessage);
		assert.equal(requests[0].path, "/proxy/v1/messages?beta=true");
		assert.equal(requests[0].headers["x-api-key"], "fixture-key");
		const { model, messages: sent } = requests[0].body;
		assert.equal(model, "claude-sonnet-4-6");
		const block = sent.at(-1).content.find((part) => part.type === "image");
		assert.deepEqual(block.source, { type: "base64", media_type: "image/gif", data: image });
	});

	test(`${runtime} streams Anthropic thinking, tool calls and UTF-8 text without a Node host`, { skip }, async (t) => {
		const { requests, messages, code, stderr } = await runWorker(t, runtime, [reply(true), reply()]);
		assert.equal(code, 0, stderr);
		assert.equal(requests.length, 2, messages.at(-1)?.errorMessage);
		const [first, next] = requests;
		assert.equal(first.path, "/proxy/v1/messages?beta=true");
		assert.equal(first.headers["x-api-key"], "fixture-key");
		assert.equal(first.headers["anthropic-version"], "2023-06-01");
		assert.equal(first.body.tools[0].name, "read");
		assert.equal(first.body.tools[0].input_schema.type, "object");
		assert.equal(first.body.messages.at(-1).content.at(-1).cache_control.type, "ephemeral");
		assert.equal(messages[0].content[0].thinkingSignature, "opaque");
		assert.deepEqual(messages[0].content[1].arguments, { path: "sample.txt" });
		const result = next.body.messages.at(-1).content[0];
		assert.equal(result.type, "tool_result");
		assert.equal(result.tool_use_id, "call_1");
		assert.match(result.content, /fixture result/);
		assert.equal(messages[1].content[0].text, "읽었어요");
		assert.equal(messages[1].usage.totalTokens, 16);
	});

	test(`${runtime} retries a rejected Anthropic schema without preferred strict tools for the rest of the session`, { skip }, async (t) => {
		const rejected = { error: {
			type: "invalid_request_error", message: "A tool property is not supported, because it is not a JSON Schema keyword.",
		} };
		const turns = [rejected, reply(true), reply()];
		const { requests, messages, code, stderr } = await runWorker(t, runtime, turns, { supportsStrictTools: true });
		assert.equal(code, 0, stderr || messages.at(-1)?.errorMessage);
		assert.deepEqual(requests.map((r) => r.body.tools[0].strict), [true, undefined, undefined]);
		assert.deepEqual(requests[1].body.messages, requests[0].body.messages);
		const fallback = messages[0].diagnostics?.find((d) => d.type === "anthropic_strict_tools_fallback");
		assert.equal(fallback?.details.reason, "strict_tool_schema_unsupported");
		assert.equal(messages[1].stopReason, "stop");
	});

	test(`${runtime} retries unsupported Anthropic threads with the full request`, { skip }, async (t) => {
		const unsupported = { error: { type: "invalid_request_error", details: { error_code: "thread_unsupported_request" } } };
		const { requests, messages, code, stderr } = await runWorker(t, runtime, [unsupported, reply()], { supportsMessageThreads: true });
		assert.equal(code, 0, stderr);
		assert.equal(requests.length, 2, messages.at(-1)?.errorMessage);
		assert.deepEqual(requests[0].body.thread, { type: "create" });
		assert.match(requests[0].headers["anthropic-beta"], /message-threads/);
		assert.equal(requests[1].body.thread, undefined);
		assert.deepEqual(requests[1].body.messages, requests[0].body.messages);
		assert.equal(messages[0].stopReason, "stop");
	});

	test(`${runtime} retains Anthropic session affinity and reasoning through request preparation`, { skip }, async (t) => {
		const compat = { sendSessionAffinityHeaders: true, sessionAffinityFormat: "openrouter" };
		const { requests, messages, code, stderr } = await runProvider(t, runtime, {
			api: "anthropic-messages", turns: [reply()], model: { id: params.model, reasoning: true, compat },
			args: ["--thinking", "low"],
		});
		assert.equal(code, 0, stderr);
		assert.equal(requests.length, 1, messages.at(-1)?.errorMessage);
		assert.ok(requests[0].headers["x-session-id"]);
		assert.equal(requests[0].body.thinking.type, "enabled");
		assert.equal(requests[0].body.thinking.budget_tokens, 2048);
	});

	test(`${runtime} reports Anthropic streams truncated before message_stop`, { skip }, async (t) => {
		const { messages } = await runWorker(t, runtime, [reply().split("event: message_stop")[0]]);
		assert.equal(messages[0].stopReason, "error");
		assert.match(messages[0].errorMessage, /ended before message_stop/);
	});
}
