import assert from "node:assert/strict";
import { test } from "node:test";
import ReferenceOpenAI from "openai";
import OpenAI, { APIError, stringifyChatParams } from "../overlays/pi/packages/ai/src/pi-scriptc/openai-lite.ts";

async function decode(chunks, Client = OpenAI) {
	const client = new Client({
		apiKey: "fixture",
		fetch: async () =>
			new Response(
				new ReadableStream({
					start(controller) {
						for (const chunk of chunks) controller.enqueue(chunk);
						controller.close();
					},
				}),
			),
	});
	const { data } = await client.chat.completions.create({ model: "fixture", messages: [], stream: true }).withResponse();
	const result = [];
	for await (const event of data) result.push(event);
	return result;
}

const encoder = new TextEncoder();

test("mixed line endings, multiline data and UTF-8 survive every byte boundary", async () => {
	const bytes = encoder.encode(
		':comment\r\nevent: message\rdata: {"text":\ndata: "한글 😀"}\r\n\r\n' +
			'data:{"second":true}\r\rdata: [DONE]\n\ndata: invalid\n\n',
	);
	const expected = [{ text: "한글 😀" }, { second: true }];
	for (let i = 0; i <= bytes.length; i++) {
		assert.deepEqual(await decode([bytes.subarray(0, i), bytes.subarray(i)]), expected, "split at byte " + i);
	}
	assert.deepEqual(await decode(Array.from(bytes, (byte) => Uint8Array.of(byte))), expected);
});

test("a single LF-only chunk preserves order and flushes an unterminated final event", async () => {
	const events = Array.from({ length: 512 }, (_, index) => ({ index }));
	const text = events.map((event) => "data: " + JSON.stringify(event)).join("\n\n");
	assert.deepEqual(await decode([encoder.encode(text)]), events);
});

test("event names survive a CRLF split across chunks", async () => {
	const chunks = ["event: error\r", "", '\ndata: {"message":"failed"}\r\n\r', "\n"];
	await assert.rejects(decode(chunks.map((text) => encoder.encode(text))), (error) => {
		assert.ok(error instanceof APIError);
		assert.equal(error.error.message, "failed");
		return true;
	});
});

test("single-line chunks preserve pending data and completed event boundaries", async () => {
	const chunks = [
		'data: {"id":1}\n\n',
		'data: {"id":2}\r\n\r\n',
		'data: {"id":\n',
		"data: 3}\r\n\r\n",
		'data: {"id":',
		"4}\n\n",
		"data: [DONE]\r\n\r\n",
	];
	const bytes = chunks.map((text) => encoder.encode(text));
	const result = await decode(bytes);
	assert.deepEqual(result, await decode(bytes, ReferenceOpenAI));
	assert.deepEqual(result, [
		{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 },
	]);
});

async function sentBody(params, Client = OpenAI) {
	let body;
	const client = new Client({
		apiKey: "fixture",
		fetch: async (_url, init) => {
			body = init.body;
			return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
		},
	});
	const { data } = await client.chat.completions.create(params).withResponse();
	for await (const _ of data);
	return body;
}

test("chat request bodies carry the same data as the SDK's", async () => {
	const messages = [
		{ role: "system", content: "quotes \" \\ \n \u2028 é 😀" },
		{ role: "user", name: undefined, content: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }] },
		{ role: "assistant", content: null, reasoning_content: "why", reasoning_details: [{ type: "x", n: [1, null] }],
			tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }] },
		{ role: "tool", tool_call_id: "c", content: "ok" },
		{ role: "system", tools: [{ type: "function", function: { name: "g" } }] },
	];
	const requests = [
		{ model: "m", messages, stream: true, max_tokens: undefined, tools: [], thinking: { type: "enabled" }, priority: 0 },
		{ model: "m", messages: [], stream: true },
		{ messages },
		// Whatever a payload hook returns is sent as it is.
		{ model: "m", stream: true },
		{ model: "m", messages: null, stream: true },
		{ model: "m", messages: "text", stream: true },
		{},
	];
	for (const params of requests) {
		const body = JSON.parse(await sentBody(params));
		assert.deepEqual(body, JSON.parse(JSON.stringify(params)));
		// Run the native worker's split serializer on the same requests.
		assert.deepEqual(JSON.parse(stringifyChatParams(params)), body);
		// The SDK reads `stream` to pick the response type, so only streaming requests can be compared with it.
		if (params.stream) assert.deepEqual(body, JSON.parse(await sentBody(params, ReferenceOpenAI)));
	}
});

test("Node payload hooks preserve custom toJSON methods on requests and message arrays", async () => {
	class Request {
		stream = true;
		messages = [];
		toJSON() {
			return { model: "m", messages: [{ role: "user", content: "replacement" }], stream: true };
		}
	}
	const messages = Object.assign([], {
		toJSON(key) {
			return [{ role: "user", content: key }];
		},
	});
	for (const params of [
		{ ...new Request(), toJSON: Request.prototype.toJSON },
		new Request(),
		{ model: "m", messages, stream: true },
	]) {
		// Compare the wire text so duplicate "messages" keys cannot disappear during parsing.
		assert.equal(await sentBody(params), await sentBody(params, ReferenceOpenAI));
	}
});
