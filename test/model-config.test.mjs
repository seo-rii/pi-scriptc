// Compare the worker's models.json reader and generated checker with the pinned Pi source.
// Run node scripts/stage.mjs before node --test test/model-config.test.mjs.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Compile } from "typebox/compile";
import { esbuild } from "../scripts/build-ext-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let work;
let ModelConfig;
let UpstreamModelConfig;
let reference;
let Check;

before(async () => {
	work = mkdtempSync(join(tmpdir(), "pi-model-config-"));
	const outfile = join(work, "model-config.mjs");
	await esbuild.build({
		stdin: {
			resolveDir: root,
			contents: `
				export { ModelConfig } from "./.stage/pi/packages/coding-agent/src/core/model-config.ts";
				export { Check } from "./.stage/pi/packages/coding-agent/src/pi-scriptc/model-check.ts";
				export {
					ModelConfig as UpstreamModelConfig,
					ModelsConfigSchema,
				} from "./upstream/pi/packages/coding-agent/src/core/model-config.ts";
			`,
		},
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
	});
	const bundle = await import(pathToFileURL(outfile).href);
	({ ModelConfig, UpstreamModelConfig, Check } = bundle);
	reference = Compile(bundle.ModelsConfigSchema);
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

test("the staged checker agrees with TypeBox compilation on full and malformed catalogs", () => {
	const compare = (input) => assert.equal(Check(input), reference.Check(input), JSON.stringify(input));
	for (const input of [null, 10, "text", [], {}, { providers: {} }]) compare(input);
	const variants = [
		null, 0, 1, -1, "", "text", "한글", "chat", "image", "classifier", true, false, {}, [],
		["image"], ["text"], ["text", "image"], { test: "value" }, { imageInput: "invalid" },
	];
	const branches = [
		[{ id: "a" }, "modelOverrides", [
			"reasoning", "thinkingLevelMap", "promptCache", "contextWindow", "maxTokens",
			"samplingParams", "samplingParamsByThinkingLevel", "compat",
		]],
		[{ id: "a", type: "image" }, "imageModelOverrides", ["output"]],
		[{ id: "a", type: "classifier", contextWindow: 1 }, "classifierModelOverrides", ["contextWindow", "compat"]],
	];
	for (const value of variants) {
		for (const field of ["name", "baseUrl", "api", "headers", "compat", "oauth", "apiKey", "authHeader", "models"]) {
			compare({ providers: { local: { [field]: value } } });
		}
		compare({ providers: { local: { models: [value] } } });
		for (const [model, overrides, fields] of branches) {
			compare({ providers: { local: { [overrides]: value } } });
			const shared = ["name", "input", "inputLimits", "cost", "headers", ...fields];
			for (const field of ["type", "id", "api", "baseUrl", ...shared]) {
				compare({ providers: { local: { models: [{ ...model, [field]: value }] } } });
			}
			for (const field of shared) {
				compare({ providers: { local: { [overrides]: { a: { [field]: value } } } } });
			}
		}
	}
	const models = Array.from({ length: 500 }, (_, i) => ({
		id: `model-${i}`, input: ["text"], contextWindow: 8192, compat: { supportsDeveloperRole: false },
	}));
	const catalog = { providers: { local: { models } } };
	compare(catalog);
	assert.equal(Check(catalog), true);
	models.at(-1).contextWindow = 0;
	compare(catalog);
	assert.equal(Check(catalog), false);
});

test("chat, image and classifier entries can share an ID and have separate optional overrides", async () => {
	const path = join(work, "mixed.json");
	const models = [
		{ type: "chat", id: "shared", api: "openai-completions" },
		{ type: "image", id: "shared", api: "openrouter-chat-images", output: ["text", "image"] },
		{ type: "classifier", id: "shared", api: "typesafe-system-one", contextWindow: 4096 },
	];
	const overrides = {
		modelOverrides: { shared: { maxTokens: 128 } },
		imageModelOverrides: { shared: { output: ["image"] } },
		classifierModelOverrides: { shared: { compat: { imageInput: "images" } } },
	};
	for (const local of [{ models }, { models, ...overrides }]) {
		const input = { providers: { local } };
		assert.equal(reference.Check(input), true);
		assert.equal(Check(input), true);
		writeFileSync(path, JSON.stringify(input));
		const snapshot = await ModelConfig.load(path);
		assert.equal(snapshot.getError(), undefined);
		assert.deepEqual(snapshot.getProvider("local"), local);
	}
});

test("models.json diagnoses each entry against its chosen model type", async () => {
	const path = join(work, "invalid-types.json");
	const local = {
		models: [
			{ id: "chat", maxTokens: 0 },
			{ type: "image", id: "picture", output: ["text"] },
			{ type: "classifier", id: "decision" },
			{ type: "video" },
			{ type: null },
			null,
		],
		imageModelOverrides: { picture: { output: [] } },
		classifierModelOverrides: { decision: { contextWindow: 0 } },
	};
	const input = { providers: { local } };
	assert.equal(reference.Check(input), false);
	assert.equal(Check(input), false);
	writeFileSync(path, JSON.stringify(input));
	const snapshot = await ModelConfig.load(path);
	assert.deepEqual(snapshot.getProviderIds(), []);
	const diagnostic = snapshot.getError();
	assert.equal(diagnostic, (await UpstreamModelConfig.load(path)).getError());
	assert.match(diagnostic, /providers\.local\.models\.0\.maxTokens:/);
	assert.match(diagnostic, /providers\.local\.models\.1\.output:/);
	assert.match(diagnostic, /providers\.local\.models\.2\.contextWindow:/);
	for (const index of [3, 4]) {
		assert.ok(diagnostic.includes(`providers.local.models.${index}.type: must be "chat", "image" or "classifier"`));
	}
	assert.match(diagnostic, /providers\.local\.models\.5: must be object/);
	assert.match(diagnostic, /providers\.local\.imageModelOverrides\.picture\.output:/);
	assert.match(diagnostic, /providers\.local\.classifierModelOverrides\.decision\.contextWindow:/);
	assert.doesNotMatch(diagnostic, /anyOf|constant|\.id:/);
});

test("a missing models.json yields an empty snapshot without a diagnostic", async () => {
	const config = await ModelConfig.load(join(work, "missing.json"));
	assert.deepEqual(config.getProviderIds(), []);
	assert.equal(config.getError(), undefined);
});

test("JSONC providers stay deeply frozen and independent across reloads", async () => {
	const path = join(work, "valid.json");
	writeFileSync(path, `\uFEFF{
		// Local endpoint
		"providers": {
			"local": {
				"baseUrl": "http://localhost/v1",
				"models": [{
					"id": "first",
					"input": ["text", "image"],
					"samplingParams": { "nested": [{ "value": 1 }] },
				}],
				"modelOverrides": { "second": { "maxTokens": 128 } }
			},
		}
	}`);
	const first = await ModelConfig.load(path);
	assert.equal(first.getError(), undefined);
	assert.deepEqual(first.getProviderIds(), ["local"]);
	const provider = first.getProvider("local");
	assert.equal(provider.baseUrl, "http://localhost/v1");
	assert.equal(provider.modelOverrides.second.maxTokens, 128);
	assert.ok(Object.isFrozen(provider));
	assert.ok(Object.isFrozen(provider.models));
	assert.throws(() => {
		provider.models[0].samplingParams.nested[0].value = 2;
	}, TypeError);

	writeFileSync(path, '{"providers":{"local":{"models":[{"id":"second"}]}}}');
	const second = await ModelConfig.load(path);
	assert.equal(second.getProvider("local").models[0].id, "second");
	assert.equal(first.getProvider("local").models[0].id, "first");
});

test("the native copy-on-read path keeps all three override maps private", async (t) => {
	const previous = process.env.PI_SCRIPTC_NATIVE;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_SCRIPTC_NATIVE;
		else process.env.PI_SCRIPTC_NATIVE = previous;
	});
	process.env.PI_SCRIPTC_NATIVE = "1";
	const path = join(work, "copy-on-read.json");
	const local = {
		modelOverrides: { shared: { samplingParams: { nested: [{ value: 1 }] } } },
		imageModelOverrides: { shared: { output: ["image"] } },
		classifierModelOverrides: { shared: { contextWindow: 512, compat: { imageInput: "assets" } } },
	};
	writeFileSync(path, JSON.stringify({ providers: { local } }));
	const snapshot = await ModelConfig.load(path);
	assert.equal(snapshot.getError(), undefined);
	assert.equal(snapshot.getProvider("missing"), undefined);
	const first = snapshot.getProvider("local");
	assert.deepEqual(first, local);
	first.modelOverrides.shared.samplingParams.nested[0].value = 2;
	first.imageModelOverrides.shared.output.push("text");
	first.classifierModelOverrides.shared.compat.imageInput = "images";
	assert.deepEqual(snapshot.getProvider("local"), local);
});

test("a schema failure reports required and nested field paths and rejects the whole file", async () => {
	const path = join(work, "invalid.json");
	const input = {
		providers: {
			valid: { models: [{ id: "ok" }] },
			bad: {
				compat: { supportsDeveloperRole: "no" },
				modelOverrides: { custom: { maxTokens: -1, compat: { supportsStore: "no" } } },
				models: [
					{ name: "missing id" },
					{ id: "broken", contextWindow: 0, compat: { supportsStore: "yes" } },
				],
			},
		},
	};
	writeFileSync(path, JSON.stringify(input));
	const config = await ModelConfig.load(path);
	assert.deepEqual(config.getProviderIds(), []);
	const diagnostic = config.getError();
	assert.match(diagnostic, /^Invalid models\.json schema:/);
	assert.match(diagnostic, /providers\.bad\.compat\.supportsDeveloperRole:/);
	assert.match(diagnostic, /providers\.bad\.modelOverrides\.custom\.maxTokens:/);
	assert.match(diagnostic, /providers\.bad\.modelOverrides\.custom\.compat\.supportsStore:/);
	assert.match(diagnostic, /providers\.bad\.models\.0\.id:/);
	assert.match(diagnostic, /providers\.bad\.models\.1\.contextWindow:/);
	assert.match(diagnostic, /providers\.bad\.models\.1\.compat\.supportsStore:/);
	assert.ok(diagnostic.endsWith("File: " + path));
});

test("malformed JSON stays a parse error", async () => {
	const path = join(work, "incomplete.json");
	writeFileSync(path, '{"providers":');
	const config = await ModelConfig.load(path);
	assert.deepEqual(config.getProviderIds(), []);
	assert.match(config.getError(), /^Failed to parse models\.json:/);
});
