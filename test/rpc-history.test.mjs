// Bundle the same staged provider, session projection and SDK that the worker uses.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { esbuild, keepPiAiSideEffects } from "../scripts/build-ext-host.mjs";

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "pi-history-"));
const env = { PI_PACKAGE_DIR: join(root, ".stage/pi/packages/coding-agent"), PI_CODING_AGENT_DIR: work, PI_OFFLINE: "1" };
const original = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
let pi;

before(async () => {
	const outfile = join(work, "rpc.mjs");
	await esbuild.build({
		stdin: {
			resolveDir: root,
			contents: [
				'export { stream, convertMessages } from "pi-src/ai/src/api/openai-completions.ts";',
				'export { sanitizeSurrogates } from "pi-src/ai/src/utils/sanitize-unicode.ts";',
				'export { getCurrentSystemMessage } from "pi-src/ai/src/utils/transcript.ts";',
				'export { AgentSession } from "pi-src/coding-agent/src/core/agent-session.ts";',
				'export { SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";',
				'export * from "pi-src/coding-agent/src/core/agent-session-services.ts";',
			].join("\n"),
		},
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
		plugins: [keepPiAiSideEffects],
	});
	Object.assign(process.env, env);
	pi = await import(pathToFileURL(outfile).href);
});

after(() => {
	for (const [key, value] of original) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(work, { recursive: true, force: true });
});

const model = {
	provider: "fixture", id: "fixture-model", api: "openai-completions", baseUrl: "http://fixture.invalid/v1",
	input: ["text"], contextWindow: 1000, maxTokens: 40, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const user = (content) => ({ role: "user", content, timestamp: 1 });
const tool = (name, description = name) => ({ name, description, parameters: { type: "object", properties: {} } });

test("malformed surrogate halves are removed while complete pairs and combining sequences survive", () => {
	const valid = "한글 한 👩‍💻 🙈";
	assert.equal(pi.sanitizeSurrogates(valid), valid);
	assert.equal(pi.sanitizeSurrogates("\udc00" + valid + "\ud800\ud83d\ude00\udc00\ud800"), valid + "😀");
});

test("provider and standalone conversion agree across tool removal, replacement and late additions", async () => {
	const context = { messages: [
		{ role: "system", timestamp: 1, content: "start", toolsAdded: [tool("a"), tool("b")], sections: { x: "X" } },
		user("질문"),
		{ role: "system", timestamp: 2, content: "patch", toolsRemoved: [{ name: "a" }], sections: { x: null, y: "Y" } },
		{ role: "system", timestamp: 3, content: "", toolsAdded: [tool("a", "new")] },
		user("follow up"),
		{ role: "system", timestamp: 4, content: "tail", toolsAdded: [tool("c")] },
		user("😀"),
	] };
	const original = structuredClone(context);
	const head = pi.getCurrentSystemMessage(context.messages);
	assert.deepEqual(head.sections, { y: "Y" });
	assert.deepEqual(head.toolsAdded, [tool("b"), tool("a", "new"), tool("c")]);
	for (const mid of [false, true]) {
		const compat = { supportsMidConvoSystemMessages: mid, supportsMidConvoToolAdditions: true, supportsStrictMode: false };
		const selected = { ...model, compat };
		const messages = pi.convertMessages(selected, context, compat);
		let body;
		const stream = pi.stream(selected, context, {
			apiKey: "fixture",
			maxRetries: 0,
			fetch: async (_url, init) => {
				body = JSON.parse(init.body);
				return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
			},
		});
		const reply = await stream.result();
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.deepEqual(body.messages, JSON.parse(JSON.stringify(messages)));
		const names = (tools) => tools.map((entry) => entry.function.name);
		// A redefinition is folded into the head even when pure additions can stay in the history.
		assert.deepEqual(names(body.tools), mid ? ["b", "a"] : ["b", "a", "c"]);
		assert.equal(body.tools[1].function.description, "new");
		assert.deepEqual(names(body.messages.flatMap((m) => m.tools ?? [])), mid ? ["c"] : []);
		assert.deepEqual(context, original);
	}
});

test("the read-only worker copies the projected history only for extensions that can edit it", async () => {
	const provider = { baseUrl: model.baseUrl, api: model.api, apiKey: "fixture", models: [{ id: model.id }] };
	writeFileSync(join(work, "models.json"), JSON.stringify({ providers: { fixture: provider } }));
	const edit = {
		name: "edit",
		factory: (api) => api.on("context", (event) => { event.messages[0].content[0].text = "updated"; }),
	};
	const on = (event, handler = () => {}) => ({ name: event, factory: (api) => api.on(event, handler) });
	const streaming = {
		name: "streaming",
		factory: (api) => api.registerProvider("own", { ...provider, streamSimple: () => { throw new Error("unused"); } }),
	};
	const listed = { name: "listed", factory: (api) => api.registerProvider("own", provider) };
	for (const [readOnlyWorkerContext, extensions, reused] of [
		[false, [], false], [true, [], true], [true, [edit], false],
		[true, [on("before_agent_start"), on("tool_call"), listed], true], [false, [on("tool_call")], false],
		[true, [on("context_with_system")], false], [true, [on("before_provider_request")], false], [true, [streaming], false],
	]) {
		const label = `${readOnlyWorkerContext} ${extensions.map((extension) => extension.name)}`;
		const enabled = extensions.includes(edit);
		const services = await pi.createAgentSessionServices({
			cwd: work,
			agentDir: work,
			resourceLoaderOptions: {
				noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
				extensionFactories: extensions,
			},
		});
		const { session } = await pi.createAgentSessionFromServices({
			services, sessionManager: pi.SessionManager.inMemory(work), model, readOnlyWorkerContext,
		});
		try {
			const input = [user([{ type: "text", text: "original" }])];
			const projected = await session.agent.transformContext(input);
			assert.equal(projected === input, reused, label);
			assert.equal(projected[0].content[0].text, enabled ? "updated" : "original");
			assert.equal(input[0].content[0].text, "original");
		} finally {
			session.dispose();
		}
	}
});

test("compaction preserves edited history, zero usage, the exact threshold and silent overflow", async () => {
	for (const [tokens, edit, expected] of [
		[900, false, undefined], [901, false, "threshold"], [1001, false, "overflow"],
		[1, true, "threshold"], [0, false, "threshold"],
	]) {
		const sessionManager = pi.SessionManager.inMemory(work);
		const prompt = sessionManager.appendMessage(user(tokens === 0 ? "x".repeat(5000) : "short"));
		const assistant = {
			role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 2,
			api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
			usage: { input: tokens, totalTokens: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		sessionManager.appendMessage(assistant);
		if (edit) sessionManager.appendContextEdit(prompt, { content: "x".repeat(5000) });
		const state = { model, messages: sessionManager.buildSessionProjection().messages };
		const actions = [];
		const session = Object.assign(Object.create(pi.AgentSession.prototype), {
			sessionManager, agent: { state }, _entryIdsByMessage: new WeakMap(),
			settingsManager: { getCompactionSettings: () => ({ enabled: true, reserveTokens: 100 }) },
			_runAutoCompaction: async (reason, retry) => { actions.push([reason, retry]); return false; },
		});
		await session._checkCompaction(assistant);
		assert.deepEqual(actions, expected ? [[expected, false]] : [], JSON.stringify({ tokens, edit }));
	}
});
