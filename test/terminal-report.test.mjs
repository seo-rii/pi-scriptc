// Verify the native multipart encoder against a real parser. All payloads are
// synthetic. Only a mocked fetch receives them.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { esbuild, keepPiAiSideEffects } from "../scripts/build-ext-host.mjs";

test("terminal report upload preserves filenames, MIME types and UTF-8 text", async (t) => {
	const root = resolve(import.meta.dirname, "..");
	const work = mkdtempSync(join(tmpdir(), "pi-report-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const outfile = join(work, "upload.mjs");
	await esbuild.build({
		absWorkingDir: root,
		entryPoints: [".stage/pi/packages/coding-agent/src/core/bug-report-upload.ts"],
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
		plugins: [keepPiAiSideEffects],
	});
	const responses = [];
	t.mock.method(globalThis, "fetch", async (url, options) => {
		const request = new Request(url, options);
		responses.push({ request, parts: await request.formData() });
		return Response.json({ ok: true, bug_report: { id: "test-report" } });
	});
	const { uploadBugReport } = await import(pathToFileURL(outfile).href);
	const basic = { metadata: { test: "π" }, diagnostics: { message: "hello" } };
	const gatewayUrl = "https://example.invalid";
	const result = await uploadBugReport(basic, { gatewayUrl });
	assert.equal(result.id, "test-report");
	assert.equal(responses[0].request.url, gatewayUrl + "/v1/bug-reports");
	assert.equal(responses[0].request.method, "POST");
	assert.equal(responses[0].request.headers.get("Authorization"), null);
	assert.deepEqual([...responses[0].parts.keys()], ["report.json", "diagnostics.json"]);
	const sessionJsonl = '{"content":"한글 😀"}' + "\n";
	await uploadBugReport({ ...basic, sessionJsonl, summary: "# Test" }, { gatewayUrl, token: "fake" });
	const { request, parts } = responses[1];
	assert.equal(request.headers.get("Authorization"), "Bearer fake");
	for (const [name, type, content] of [
		["report.json", "application/json", JSON.stringify(basic.metadata, null, 2) + "\n"],
		["diagnostics.json", "application/json", JSON.stringify(basic.diagnostics, null, 2) + "\n"],
		["session.jsonl", "application/x-ndjson", sessionJsonl],
		["summary.md", "text/markdown", "# Test\n"],
	]) {
		const part = parts.get(name);
		assert.equal(part.name, name);
		assert.equal(part.type, type);
		assert.equal(await part.text(), content);
	}
});
