// Exercise both workers against the same loopback provider. A missing
// PI_SCRIPTC_NODE binary guards against silently delegating HTTP to Node.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaries } from "./conformance/harness.mjs";

export function skipRuntime(runtime) {
	return !existsSync(binaries[runtime]) && !(runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1");
}

// 1x1 GIF. Pin the complete image so tests can verify byte-for-byte forwarding.
export const image = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";

export async function runProvider(t, runtime, { api, turns, model, args, files = {}, provider = "fixture" }) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-provider-"));
	const requests = [];
	const server = createServer(async (req, res) => {
		let text = "";
		req.setEncoding("utf8");
		for await (const chunk of req) text += chunk;
		const turn = turns[requests.length];
		requests.push({ path: req.url, headers: req.headers, body: JSON.parse(text) });
		if (typeof turn !== "string") {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify(turn ?? { error: { message: "Unexpected extra request" } }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(turn);
	});
	t.after(() => {
		server.close();
		server.closeAllConnections();
		rmSync(cwd, { recursive: true, force: true });
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const fixture = { baseUrl: `http://127.0.0.1:${server.address().port}/proxy`, apiKey: "fixture-key" };
	// Named providers get the API, model and input limits from the pinned catalog.
	if (provider === "fixture") {
		fixture.api = api;
		fixture.models = [{ contextWindow: 32000, maxTokens: 4096, ...model }];
	}
	writeFileSync(join(cwd, "models.json"), JSON.stringify({ providers: { [provider]: fixture } }));
	writeFileSync(join(cwd, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
	for (const [name, contents] of Object.entries(files)) writeFileSync(join(cwd, name), contents);
	const flags = ["--mode", "json", "--no-context-files", "--no-extensions", "--no-session", ...args,
		"--provider", provider, "--model", model.id, "test prompt"];
	const worker = spawn(runtime === "node" ? process.execPath : binaries.native, runtime === "node" ? [binaries.node, ...flags] : flags, {
		cwd, timeout: 15000,
		env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: cwd, USERPROFILE: cwd, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: "1",
			PI_SCRIPTC_NODE: join(cwd, "no-node"), NO_COLOR: "1" },
	});
	let stdout = "", stderr = "";
	worker.stdout.setEncoding("utf8").on("data", (s) => { stdout += s; });
	worker.stderr.setEncoding("utf8").on("data", (s) => { stderr += s; });
	worker.stdin.end();
	const [code, signal] = await once(worker, "close");
	assert.equal(signal, null, stderr || "worker terminated by " + signal);
	const records = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	const messages = records.filter((r) => r.type === "message_end" && r.message.role === "assistant").map((r) => r.message);
	assert.ok(messages.length, stderr || stdout.slice(-500));
	return { requests, messages, records, code, stderr };
}
