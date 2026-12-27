// Exercise the worker's staged API-key providers without contacting a provider.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { esbuild, keepPiAiSideEffects } from "../scripts/build-ext-host.mjs";
import { validateGeneratedModelData } from "../upstream/pi/packages/ai/scripts/model-data.ts";
import { binaries, root } from "./conformance/harness.mjs";

const work = mkdtempSync(join(tmpdir(), "pi-catalog-"));
const catalog = (name) => JSON.parse(readFileSync(join(root, "vendor/pi-model-data", name + ".json"), "utf8"));
const anthropic = Object.values(catalog("anthropic")["anthropic-messages"]);
const openaiCatalog = catalog("openai");
const openai = Object.values(openaiCatalog["openai-responses"]);
const openaiClassifiers = Object.values(openaiCatalog["openai-decisions"]);
const env = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "OPENAI_API_KEY"];
const original = new Map(env.map((key) => [key, process.env[key]]));
let pi;

before(async () => {
	for (const key of env) delete process.env[key];
	const outfile = join(work, "providers.mjs");
	await esbuild.build({
		entryPoints: [join(root, ".stage/pi/packages/ai/src/pi-scriptc/providers-all-native.ts")],
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
		plugins: [keepPiAiSideEffects],
	});
	pi = await import(pathToFileURL(outfile).href);
});

after(() => {
	for (const [key, value] of original) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(work, { recursive: true, force: true });
});

test("the staged provider files match the pinned Pi catalog and manifest", () => {
	validateGeneratedModelData(join(root, ".stage/pi/packages/ai"));
});

test("the native catalog exposes pinned chat models, including pricing and thinking levels", () => {
	assert.deepEqual(pi.getBuiltinProviders(), ["anthropic", "openai"]);
	assert.equal(pi.getBuiltinModelDataGeneratedAt(), Date.parse(catalog(".manifest").generatedAt));
	for (const [provider, models] of [["anthropic", anthropic], ["openai", openai]]) {
		assert.deepEqual(pi.getBuiltinModels(provider), models);
		for (const model of models) assert.deepEqual(pi.getBuiltinModel(provider, model.id), model);
	}
});

test("the OpenAI catalog keeps classifier metadata separate from its chat models", () => {
	assert.deepEqual(pi.getBuiltinClassifierModels("openai"), openaiClassifiers);
	assert.deepEqual(pi.getAllBuiltinModels("openai"), [...openai, ...openaiClassifiers]);
	for (const model of openaiClassifiers) assert.deepEqual(pi.getBuiltinClassifierModel("openai", model.id), model);
	assert.deepEqual(pi.getBuiltinClassifierModels("anthropic"), []);
});

test("only selected or configured providers participate in a headless run", () => {
	function selected(provider, model, inline = false, stored = []) {
		pi.configureNativeCatalog(pi.nativeCatalogProvider(provider, model), inline, stored);
		return pi.builtinProviders().map((p) => p.id);
	}
	assert.deepEqual(selected(), []);
	assert.deepEqual(selected("custom", "gpt-4o", true), []);
	assert.deepEqual(selected("OpenAI", "gpt-4o"), ["openai"]);
	assert.deepEqual(selected(undefined, "Anthropic/claude-sonnet-4-6:high"), ["anthropic"]);
	assert.deepEqual(selected(undefined, "gpt-4o", true), ["anthropic", "openai"]);
	assert.deepEqual(selected(undefined, undefined, false, ["openai", "local"]), ["openai"]);
	for (const key of env) {
		process.env[key] = "fixture";
		assert.deepEqual(selected(), [key.startsWith("ANTHROPIC") ? "anthropic" : "openai"]);
		delete process.env[key];
	}
	assert.deepEqual(selected("fixture", "local"), []);
});

test("Anthropic preserves Pi's credential precedence and sends bearer tokens as headers", async () => {
	pi.configureNativeCatalog("anthropic", false, []);
	const auth = pi.builtinProviders()[0].auth.apiKey;
	const values = { ANTHROPIC_AUTH_TOKEN: "token", ANTHROPIC_OAUTH_TOKEN: "oauth", ANTHROPIC_API_KEY: "key" };
	const resolve = async (credential) => (await auth.resolve({
		ctx: { env: async (key) => values[key] }, signal: new AbortController().signal, credential,
	}))?.auth;
	assert.deepEqual(await resolve({ type: "api_key", key: "stored" }), { apiKey: "stored" });
	assert.deepEqual(await resolve(), { headers: { Authorization: "Bearer token" } });
	delete values.ANTHROPIC_AUTH_TOKEN;
	assert.deepEqual(await resolve(), { apiKey: "oauth" });
	delete values.ANTHROPIC_OAUTH_TOKEN;
	assert.deepEqual(await resolve(), { apiKey: "key" });
	delete values.ANTHROPIC_API_KEY;
	assert.equal(await resolve(), undefined);
});

for (const runtime of ["node", "native"]) {
	const required = runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1";
	const skip = !required && !existsSync(binaries[runtime]);
	const baseUrl = "http://127.0.0.1:9/v1";

	function inspect(args, { auth, providers, keys, switchTo } = {}) {
		const cwd = mkdtempSync(join(work, runtime + "-"));
		if (auth) writeFileSync(join(cwd, "auth.json"), JSON.stringify(auth));
		if (providers) writeFileSync(join(cwd, "models.json"), JSON.stringify({ providers }));
		const command = runtime === "native" ? binaries.native : process.execPath;
		const prefix = runtime === "native" ? [] : [binaries.node];
		const commands = [{ id: "state", type: "get_state" }, { id: "list", type: "get_available_models" }];
		if (switchTo) commands.push({ id: "switch", type: "set_model", ...switchTo });
		const result = spawnSync(command, [
			...prefix, "--mode", "rpc", "--no-session", "--no-tools", "--no-extensions", ...args,
		], {
			cwd, encoding: "utf8", timeout: 15_000,
			input: commands.map((command) => JSON.stringify(command) + "\n").join(""),
			env: {
				HOME: cwd, USERPROFILE: cwd, SystemRoot: process.env.SystemRoot, PI_OFFLINE: "1",
				PI_CODING_AGENT_DIR: cwd, PI_SCRIPTC_NODE: join(cwd, "missing-node"), ...keys,
			},
		});
		assert.ifError(result.error);
		assert.equal(result.signal, null);
		assert.equal(result.status, 0, result.stderr.slice(-600));
		const replies = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
		const switched = replies.find((r) => r.id === "switch");
		if (switchTo) assert.equal(switched?.success, true, switched?.error);
		return {
			model: replies.find((r) => r.id === "state").data.model,
			models: replies.find((r) => r.id === "list").data.models,
			switched: switched?.data,
			warnings: result.stderr,
		};
	}

	test(`${runtime} resolves API-key models and models.json overrides through RPC without a CLI host`, { skip }, () => {
		const inline = inspect(["--model", "gpt-4o", "--api-key", "fixture"]);
		assert.deepEqual(inline.model, openai.find((model) => model.id === "gpt-4o"));
		assert.deepEqual(inline.models, openai);
		const stored = inspect(["--model", "claude-sonnet-4-6"], {
			auth: { anthropic: { type: "api_key", key: "fixture" } },
		});
		assert.deepEqual(stored.models, anthropic);
		assert.equal(stored.model.id, "claude-sonnet-4-6");
		const both = inspect(["--model", "anthropic/claude-sonnet-4-6"], {
			keys: { ANTHROPIC_AUTH_TOKEN: "fixture", OPENAI_API_KEY: "fixture" },
		});
		assert.deepEqual(both.models, [...anthropic, ...openai]);
		const custom = inspect(["--provider", "openai", "--model", "gpt-4o"], {
			providers: { openai: {
				baseUrl, api: "openai-completions", apiKey: "fixture", models: [{ id: "gpt-4o", name: "Local" }],
			} },
		});
		assert.equal(custom.model.name, "Local");
		assert.equal(custom.model.api, "openai-completions");
		assert.equal(custom.model.baseUrl, baseUrl);
		const override = inspect(["--model", "gpt-4o"], {
			providers: { openai: {
				baseUrl, apiKey: "fixture", modelOverrides: { "gpt-4o": { name: "Renamed" } },
			} },
		});
		assert.equal(override.model.name, "Renamed");
		assert.equal(override.model.api, "openai-responses");
		assert.equal(override.model.baseUrl, baseUrl);

		// A qualified startup model must not hide other providers configured only in models.json.
		const switched = inspect(["--model", "anthropic/claude-sonnet-4-6"], {
			providers: {
				anthropic: { baseUrl, apiKey: "fixture" },
				openai: { baseUrl, apiKey: "fixture", modelOverrides: { "gpt-4o": { name: "RPC target" } } },
			},
			switchTo: { provider: "openai", modelId: "gpt-4o" },
		});
		assert.equal(switched.model.provider, "anthropic");
		assert.equal(switched.switched.name, "RPC target");
		assert.equal(switched.switched.api, "openai-responses");
		assert.deepEqual(switched.models.find((m) => m.provider === "openai" && m.id === "gpt-4o"), switched.switched);
		const local = inspect(["--provider", "local", "--model", "test"], {
			providers: { local: { baseUrl, apiKey: "fixture", api: "openai-completions", models: [{ id: "test" }] } },
		});
		assert.deepEqual(local.models, [local.model]);
	});

	for (const [description, extra] of [
		["an image definition", { models: [{ id: "image", type: "image", api: "test-images" }] }],
		["an empty image override map", { imageModelOverrides: {} }],
		["image overrides", { imageModelOverrides: { shared: { name: "Image" } } }],
		["an empty classifier override map", { classifierModelOverrides: {} }],
		["classifier overrides", { classifierModelOverrides: { shared: { name: "Decision" } } }],
	]) {
		test(`${runtime} keeps the chat model available with ${description}`, { skip }, () => {
			const result = inspect(["--provider", "local", "--model", "shared"], {
				providers: { local: {
					baseUrl, apiKey: "fixture", api: "openai-completions", ...extra,
					models: [{ id: "shared", name: "Chat" }, ...(extra.models ?? [])],
				} },
			});
			assert.doesNotMatch(result.warnings, /models\.json error/);
			assert.equal(result.model.name, "Chat");
			assert.deepEqual(result.models, [result.model]);
		});
	}

	test(`${runtime} lists the chat model when three model types share an ID`, { skip }, () => {
		// RPC lists only chat models. Adjacent non-chat entries with the same ID must not replace one.
		const mixed = inspect(["--provider", "local", "--model", "shared"], {
			providers: { local: {
				baseUrl, apiKey: "fixture", api: "openai-completions",
				compat: { imageInput: "assets", sendImageOptInHeader: true },
				imageModelOverrides: { shared: { name: "Image" } },
				classifierModelOverrides: { shared: { name: "Decision" } },
				models: [
					{ id: "shared", name: "Chat" },
					{ id: "shared", type: "image", api: "test-images" },
					{
						id: "shared", type: "classifier", api: "typesafe-system-one", contextWindow: 2048,
						compat: { sendImageOptInHeader: false },
					},
				],
			} },
		});
		assert.doesNotMatch(mixed.warnings, /models\.json error/);
		assert.equal(mixed.model.name, "Chat");
		assert.deepEqual(mixed.models, [mixed.model]);
	});

	test(`${runtime} inherits the OpenAI classifier API without losing same-ID chat overrides`, { skip }, () => {
		const id = "gpt-6-luna";
		const result = inspect(["--model", "openai/" + id, "--api-key", "fixture"], {
			providers: { openai: {
				baseUrl, apiKey: "fixture",
				models: [{ id, type: "classifier", name: "Local classifier", contextWindow: 2048 }],
				modelOverrides: { [id]: { name: "Local chat" } },
			} },
		});
		assert.equal(result.warnings.trim(), "");
		const expected = openai.map((model) => ({
			...model, baseUrl, name: model.id === id ? "Local chat" : model.name,
		}));
		assert.deepEqual(result.model, expected.find((model) => model.id === id));
		assert.deepEqual(result.models, expected);
	});

	test(`${runtime} rejects mismatched built-in API types and falls back to the original chat catalog`, { skip }, () => {
		const provider = (model) => ({ baseUrl, apiKey: "fixture", models: [model] });
		const result = inspect(["--model", "openai/gpt-4o", "--api-key", "fixture"], {
			providers: {
				decisions: provider({ id: "decision", api: "typesafe-system-one" }),
				studio: provider({ id: "picture", type: "image", api: "typesafe-system-one" }),
				media: provider({ id: "render", api: "openrouter-images" }),
				judge: provider({ id: "judge", type: "classifier", api: "google-generative-ai", contextWindow: 512 }),
			},
		});
		assert.match(result.warnings, /model decision: "typesafe-system-one" is a classifier API/);
		assert.match(result.warnings, /model picture: "typesafe-system-one" is a classifier API/);
		assert.match(result.warnings, /"openrouter-images" is an image API/);
		assert.match(result.warnings, /"google-generative-ai" is a chat API/);
		assert.deepEqual(result.model, openai.find((model) => model.id === "gpt-4o"));
		assert.deepEqual(result.models, openai);
	});

	test(`${runtime} accepts custom API names for all three model types`, { skip }, () => {
		const result = inspect(["--model", "local/chat"], {
			providers: { local: {
				baseUrl, apiKey: "fixture",
				models: [
					{ id: "chat", api: "custom-chat" },
					{ id: "image", type: "image", api: "custom-images" },
					{ id: "classifier", type: "classifier", api: "custom-decisions", contextWindow: 512 },
				],
			} },
		});
		assert.equal(result.warnings.trim(), "");
		assert.equal(result.model.api, "custom-chat");
		assert.deepEqual(result.models, [result.model]);
	});

	test(`${runtime} reports invalid non-chat entries and keeps the built-in catalog usable`, { skip }, () => {
		const invalid = inspect(["--model", "gpt-4o", "--api-key", "fixture"], {
			providers: { local: {
				models: [
					{ type: "image", id: "picture", output: ["text"] },
					{ type: "classifier", id: "decision" },
				],
				imageModelOverrides: { picture: { output: ["text"] } },
				classifierModelOverrides: { decision: { contextWindow: 0 } },
			} },
		});
		assert.match(invalid.warnings, /providers\.local\.models\.0\.output:/);
		assert.match(invalid.warnings, /providers\.local\.models\.1\.contextWindow:/);
		assert.match(invalid.warnings, /providers\.local\.imageModelOverrides\.picture\.output:/);
		assert.match(invalid.warnings, /providers\.local\.classifierModelOverrides\.decision\.contextWindow:/);
		assert.deepEqual(invalid.model, openai.find((model) => model.id === "gpt-4o"));
	});
}
