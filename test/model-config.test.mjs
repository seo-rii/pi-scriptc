// Exercise Pi's staged models.json reader against the worker's TypeBox implementation.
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
let ModelsConfigSchema;
let Check;

before(async () => {
	work = mkdtempSync(join(tmpdir(), "pi-model-config-"));
	const outfile = join(work, "model-config.mjs");
	await esbuild.build({
		stdin: {
			resolveDir: join(root, ".stage/pi/packages/coding-agent/src"),
			contents: `
				export { ModelConfig } from "./core/model-config.ts";
				export { ModelsConfigSchema } from "./core/model-config-schema.ts";
				export { Check } from "./pi-scriptc/model-check.ts";
			`,
		},
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
	});
	({ ModelConfig, ModelsConfigSchema, Check } = await import(pathToFileURL(outfile).href));
});

after(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

test("the staged checker agrees with TypeBox compilation on full and malformed catalogs", () => {
	const reference = Compile(ModelsConfigSchema);
	const compare = (input) => assert.equal(Check(input), reference.Check(input));
	for (const input of [null, 10, "text", [], {}, { providers: {} }]) compare(input);
	const variants = [null, 0, 1, -1, "", "text", "한글", true, false, {}, [], ["image"], { test: "value" }];
	for (const value of variants) {
		for (const field of ["baseUrl", "headers", "compat", "oauth", "apiKey", "models", "modelOverrides"]) {
			compare({ providers: { local: { [field]: value } } });
		}
		for (const field of [
			"id", "name", "api", "reasoning", "thinkingLevelMap", "input", "inputLimits", "cost", "promptCache",
			"contextWindow", "maxTokens", "samplingParams", "samplingParamsByThinkingLevel", "headers", "compat",
		]) {
			compare({ providers: { local: { models: [{ id: "a", [field]: value }] } } });
		}
	}
	const models = Array.from({ length: 500 }, (_, i) => ({
		id: `model-${i}`, input: ["text"], contextWindow: 8192, compat: { supportsDeveloperRole: false },
	}));
	const catalog = { providers: { local: { models } } };
	assert.equal(Check(catalog), true);
	models.at(-1).contextWindow = 0;
	assert.equal(Check(catalog), false);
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
