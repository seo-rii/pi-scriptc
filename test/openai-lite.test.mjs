import assert from "node:assert/strict";
import { test } from "node:test";
import ReferenceOpenAI from "openai";
import OpenAI, { APIError } from "../overlays/pi/packages/ai/src/pi-scriptc/openai-lite.ts";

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
