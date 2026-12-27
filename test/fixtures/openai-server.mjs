#!/usr/bin/env node
// Local OpenAI-compatible chat-completions server for replay tests (no network, deterministic).
//
//   node test/fixtures/openai-server.mjs [--port 0] [--script file.json]
//
// Prints `{"port":N}` on stdout once listening. Each POST /v1/chat/completions consumes the next scripted turn:
//   { "text": ["chunk", ...], "toolCalls": [{ "id", "name", "arguments": {...} }], "status": 200, "error": "..." ,
//     "chunkSplit": 7 }   // chunkSplit: also split every SSE line into pieces of this many bytes (tests framing)
// When the script runs out, it answers "(end of script)". Requests are appended to the `requests` log, which
// GET /__requests returns (used by tests to check what the client sent).
import * as fs from "node:fs";
import * as http from "node:http";

const args = process.argv.slice(2);
function arg(name, fallback) {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : fallback;
}
const port = Number(arg("--port", "0"));
const scriptPath = arg("--script", undefined);
const checkpoint = arg("--checkpoint", undefined);
const turns = scriptPath ? JSON.parse(fs.readFileSync(scriptPath, "utf8")) : [];
const requests = [];
let turnIndex = 0;

function chunk(id, delta, finish) {
	return {
		id,
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "fixture-model",
		choices: [{ index: 0, delta, finish_reason: finish ?? null }],
	};
}

function sseLines(turn, id) {
	const lines = [];
	lines.push(chunk(id, { role: "assistant", content: "" }));
	for (const piece of turn.text ?? []) lines.push(chunk(id, { content: piece }));
	(turn.toolCalls ?? []).forEach((call, index) => {
		const json = JSON.stringify(call.arguments ?? {});
		const half = Math.floor(json.length / 2);
		lines.push(
			chunk(id, {
				tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: json.slice(0, half) } }],
			}),
		);
		lines.push(chunk(id, { tool_calls: [{ index, function: { arguments: json.slice(half) } }] }));
	});
	const finish = (turn.toolCalls ?? []).length > 0 ? "tool_calls" : "stop";
	lines.push(chunk(id, {}, finish));
	lines.push({
		id,
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "fixture-model",
		choices: [],
		usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
	});
	return lines.map((l) => `data: ${JSON.stringify(l)}\n\n`).concat(["data: [DONE]\n\n"]);
}

const server = http.createServer((req, res) => {
	if (req.method === "GET" && req.url === "/__requests") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(requests));
		return;
	}
	let body = "";
	req.setEncoding("utf8");
	req.on("data", (d) => {
		body += d;
	});
	req.on("end", async () => {
		let parsed = null;
		try {
			parsed = JSON.parse(body);
		} catch {}
		requests.push({
			method: req.method, url: req.url, auth: req.headers.authorization ?? null,
			modelHeader: req.headers["x-fixture-model"], body: parsed,
		});
		if (!req.url?.endsWith("/chat/completions")) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "not found" } }));
			return;
		}
		// In memory-only runs the sampler acknowledges a snapshot while the worker is
		// waiting for the model. A short tool call could otherwise finish between polls.
		if (checkpoint) {
			fs.writeFileSync(checkpoint, "", { flag: "wx" });
			const deadline = performance.now() + 10_000;
			while (fs.existsSync(checkpoint)) {
				if (performance.now() > deadline) throw new Error("Memory sampler did not acknowledge model request");
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
		}
		const turn = turns[turnIndex++] ?? { text: ["(end of script)"] };
		if (turn.status && turn.status !== 200) {
			res.writeHead(turn.status, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: turn.error ?? "scripted error", type: "fixture_error" } }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
		const id = `chatcmpl-fixture-${turnIndex}`;
		for (const line of sseLines(turn, id)) {
			if (turn.chunkSplit) {
				// Byte-based, so multi-byte UTF-8 characters are split across writes too.
				const bytes = Buffer.from(line, "utf8");
				for (let i = 0; i < bytes.length; i += turn.chunkSplit) {
					res.write(bytes.subarray(i, i + turn.chunkSplit));
					await new Promise((r) => setTimeout(r, 1));
				}
			} else {
				res.write(line);
			}
			if (turn.dropAfter !== undefined && line.includes(turn.dropAfter)) {
				res.destroy();
				return;
			}
		}
		res.end();
	});
});

server.listen(port, "127.0.0.1", () => {
	const address = server.address();
	process.stdout.write(`${JSON.stringify({ port: address.port })}\n`);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
