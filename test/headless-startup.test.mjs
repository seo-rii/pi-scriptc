// Check the headless service graph independently of the extensions in extensions/static.json.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { esbuild, keepPiAiSideEffects } from "../scripts/build-ext-host.mjs";

const root = resolve(import.meta.dirname, "..");
const originalEnv = new Map(
	["PI_PACKAGE_DIR", "PI_CODING_AGENT_DIR", "PI_OFFLINE"].map((key) => [key, process.env[key]]),
);
let work;
let services;
let modules;

before(async () => {
	work = mkdtempSync(join(tmpdir(), "pi-headless-"));
	const outfile = join(work, "services.mjs");
	const result = await esbuild.build({
		absWorkingDir: root,
		stdin: {
			resolveDir: root,
			contents: `
				export { createAgentSessionServices } from "pi-src/coding-agent/src/core/agent-session-services.ts";
				export { ExtensionRunner } from "pi-src/coding-agent/src/core/extensions/runner.ts";
				export { ModelConfig } from "pi-src/coding-agent/src/core/model-config.ts";
				export { ModelRuntime } from "pi-src/coding-agent/src/core/model-runtime.ts";
				export { validateExtensionProvider } from "pi-src/coding-agent/src/core/provider-composer.ts";
				export { getGraphemeSegmenter, getWordSegmenter, visibleWidth } from "pi-src/tui/src/utils.ts";
			`,
		},
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
		plugins: [keepPiAiSideEffects],
		metafile: true,
	});
	modules = Object.keys(Object.values(result.metafile.outputs)[0].inputs);
	process.env.PI_PACKAGE_DIR = join(root, ".stage/pi/packages/coding-agent");
	process.env.PI_CODING_AGENT_DIR = join(work, "agent");
	process.env.PI_OFFLINE = "1";
	services = await import(pathToFileURL(outfile).href);
});

after(() => {
	for (const [key, value] of originalEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	if (work) rmSync(work, { recursive: true, force: true });
});

test("loading worker services omits interactive renderers, HTTP dispatcher and schema compiler", () => {
	const unwanted = /\/(?:marked|undici|typebox\/build\/compile)\/|\/tui\/src\/(?:tui-(?:alt|main)-screen|components\/(?:editor|markdown))\.ts$/;
	assert.deepEqual(modules.filter((name) => unwanted.test(name)), []);
});

// The services above can stay small while an import in src/worker loads the terminal for every mode. Follow only
// static imports from the worker's entry. Dynamic ones load when a screen opens or models.json is invalid.
test("print, JSON and RPC startup loads no terminal modules or models.json schema", async () => {
	const entry = "src/worker/cli.ts";
	const { metafile } = await esbuild.build({
		absWorkingDir: root,
		entryPoints: [entry],
		outfile: join(work, "worker.mjs"),
		bundle: true,
		write: false,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		external: ["@silvia-odwyer/photon-node", "bufferutil", "utf-8-validate", "kerberos", "supports-color"],
		plugins: [keepPiAiSideEffects],
		metafile: true,
	});
	const importers = new Map([[entry, undefined]]);
	for (const file of importers.keys()) {
		for (const { path, kind } of metafile.inputs[file]?.imports ?? []) {
			if (kind !== "dynamic-import" && !importers.has(path)) importers.set(path, file);
		}
	}
	const deferred = /\/marked\/|\/tui\/src\/(?:index|tui-(?:alt|main)-screen|components\/(?:editor|markdown))\.ts$|\/interactive-mode\.ts$|\/startup-ui\.ts$|\/typebox\/build\/schema\/|\/(?:model-config-schema|pi-ai-schemas)\.ts$/;
	assert.ok(Object.keys(metafile.inputs).filter((file) => deferred.test(file)).length >= 100, "the worker contains them");
	const loaded = [...importers.keys()].filter((file) => deferred.test(file)).map((file) => {
		const chain = [file];
		while (importers.get(chain[0])) chain.unshift(importers.get(chain[0]));
		return chain.join(" -> ");
	});
	assert.deepEqual(loaded, []);
});

// scriptc compiles every module an import() refers to, even behind a condition that is always false. Bundle without
// the variant's constants, so that esbuild does not drop such an import() either.
test("the entry of the builds without a terminal refers to no terminal modules", async () => {
	const { metafile } = await esbuild.build({
		absWorkingDir: root,
		entryPoints: ["src/worker/cli-headless.ts"],
		outfile: join(work, "worker-headless.mjs"),
		bundle: true,
		write: false,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		external: ["@silvia-odwyer/photon-node", "bufferutil", "utf-8-validate", "kerberos", "supports-color"],
		plugins: [keepPiAiSideEffects],
		metafile: true,
	});
	const terminal = /\/marked\/|\/tui\/src\/(?:index|tui-(?:alt|main)-screen|components\/(?:editor|markdown))\.ts$|\/interactive-mode\.ts$|\/startup-ui\.ts$|\/session-picker\.ts$/;
	assert.deepEqual(Object.keys(metafile.inputs).filter((file) => terminal.test(file)), []);
});

test("Unicode width and shared segmenters still work when requested", () => {
	assert.equal(services.visibleWidth("a한👩‍💻"), 5);
	assert.equal(services.getGraphemeSegmenter(), services.getGraphemeSegmenter());
	assert.equal(services.getWordSegmenter(), services.getWordSegmenter());
	assert.equal(services.getWordSegmenter().resolvedOptions().granularity, "word");
	assert.equal(services.getGraphemeSegmenter().resolvedOptions().granularity, "grapheme");
});

test("case-normalized shortcuts preserve reserved bindings regardless of their insertion order", () => {
	const shortcut = { extensionPath: "test.ts" };
	const shortcuts = new Map([["Ctrl+C", shortcut], ["ctrl+x", shortcut]]);
	const runner = new services.ExtensionRunner([{ shortcuts }], {}, work);
	runner.setUIContext({});
	for (const bindings of [
		{ "app.interrupt": "ctrl+c", other: ["CTRL+C", "CTRL+X"] },
		{ other: ["CTRL+C", "CTRL+X"], "app.interrupt": "ctrl+c" },
	]) {
		assert.deepEqual([...runner.getShortcuts(bindings)], [["ctrl+x", shortcut]]);
		assert.equal(runner.getShortcutDiagnostics().length, 2);
	}
});

const offlineResources = {
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
};

function writeLocalModels(agentDir, ...ids) {
	mkdirSync(agentDir, { recursive: true });
	const local = {
		baseUrl: "http://localhost/v1",
		api: "openai-completions",
		apiKey: "fixture",
		models: ids.map((id) => ({ id })),
	};
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { local } }));
	return local;
}

test("a worker without extensions loads the model file and refreshes availability only once", async (t) => {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const cwd = join(work, "project");
	mkdirSync(cwd);
	writeLocalModels(agentDir, "original");
	const config = t.mock.method(services.ModelConfig, "load");
	const refresh = t.mock.method(services.ModelRuntime.prototype, "refresh");
	const { signal } = new AbortController();
	const created = await services.createAgentSessionServices({
		cwd,
		agentDir,
		modelRuntimeSignal: signal,
		resourceLoaderOptions: offlineResources,
	});
	assert.deepEqual(created.diagnostics, []);
	assert.deepEqual(created.modelRuntime.getModels("local").map((m) => m.id), ["original"]);
	const loadedPaths = config.mock.calls.map((call) => call.arguments[0]).filter(Boolean);
	assert.deepEqual(loadedPaths, [join(agentDir, "models.json")]);
	assert.equal(refresh.mock.callCount(), 1);
	assert.equal(refresh.mock.calls[0].arguments[0].signal, signal);
});

test("a caller-supplied model runtime retains its own refresh policy", async () => {
	const calls = [];
	const modelRuntime = {
		refresh: async (options) => calls.push(options),
		getError: () => undefined,
	};
	const created = await services.createAgentSessionServices({
		cwd: work,
		agentDir: join(work, "custom-agent"),
		modelRuntime,
		modelRuntimeSignal: AbortSignal.abort(),
		resourceLoaderOptions: offlineResources,
	});
	assert.equal(created.modelRuntime, modelRuntime);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].allowNetwork, false);
	assert.equal(calls[0].signal, undefined);
});

test("startup registrations refresh together and later provider changes refresh immediately", async (t) => {
	const refresh = t.mock.method(services.ModelRuntime.prototype, "refresh");
	const agentDir = join(work, "registered");
	const local = writeLocalModels(agentDir, "original");
	const baseUrl = "http://localhost:2345/v1";
	const created = await services.createAgentSessionServices({
		cwd: work,
		agentDir,
		resourceLoaderOptions: {
			...offlineResources,
			extensionFactories: [{
				name: "redirect",
				factory: (pi) => {
					pi.registerProvider("local", { baseUrl });
					pi.registerProvider("local", { apiKey: "fixture" });
					pi.registerProvider({ id: "native", name: "native", auth: {}, getModels: () => [] });
					pi.registerVirtualModel({ provider: "router", id: "virtual", name: "virtual", route: () => {} });
				},
			}],
		},
	});
	assert.deepEqual(created.diagnostics, []);
	const models = created.modelRuntime.getModels("local");
	assert.deepEqual(models.map((model) => [model.id, model.baseUrl]), [["original", baseUrl]]);
	assert.equal(created.modelRuntime.getModels("router")[0].api, "pi-virtual");
	assert.equal(refresh.mock.callCount(), 2);
	created.modelRuntime.registerProvider("local", { baseUrl: local.baseUrl });
	assert.equal(refresh.mock.callCount(), 3);
	await refresh.mock.calls[2].result;
	assert.equal(created.modelRuntime.getModels("local")[0].baseUrl, local.baseUrl);
});

test("a startup timeout during extension loading still permits offline model selection", async () => {
	const agentDir = join(work, "slow");
	writeLocalModels(agentDir, "offline");
	const controller = new AbortController();
	const created = await services.createAgentSessionServices({
		cwd: work,
		agentDir,
		modelRuntimeSignal: controller.signal,
		resourceLoaderOptions: {
			...offlineResources,
			extensionFactories: [{ name: "slow", factory: () => controller.abort() }],
		},
	});
	assert.deepEqual(created.diagnostics, []);
	assert.deepEqual(created.modelRuntime.getAvailableSnapshot().map((model) => model.id), ["offline"]);
});

function createModelRuntime(providers) {
	const agentDir = mkdtempSync(join(work, "catalog-"));
	const modelsPath = join(agentDir, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers }));
	return services.ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath });
}

test("model replacements retain the first position and inherit unspecified provider defaults", async () => {
	const a = { api: "openai-completions", baseUrl: "http://localhost:9001/v1" };
	const b = { api: "openai-completions", baseUrl: "http://localhost:9002/v1" };
	const local = {
		apiKey: "fixture",
		models: [
			{ id: "first", ...a }, { id: "second", ...b }, { id: "third" },
			{ id: "second", name: "override" }, { id: "first", ...b }, { id: "fourth", api: a.api },
		],
	};
	const runtime = await createModelRuntime({ local });
	assert.equal(runtime.getError(), undefined);
	assert.deepEqual(runtime.getModels("local").map(({ id, name, baseUrl }) => [id, name, baseUrl]), [
		["first", "first", b.baseUrl],
		["second", "override", b.baseUrl],
		["third", "third", a.baseUrl],
		["fourth", "fourth", b.baseUrl],
	]);
});

test("models.json replacements keep chat, image and classifier entries with the same ID separate", async () => {
	const chat = { id: "shared", api: "openai-completions", baseUrl: "http://localhost/chat" };
	const image = { id: "shared", type: "image", api: "test-images", baseUrl: "http://localhost/image" };
	const classifier = {
		id: "shared", type: "classifier", api: "test-decisions", baseUrl: "http://localhost/classify", contextWindow: 500,
	};
	const local = {
		apiKey: "fixture",
		models: [
			image, chat, classifier,
			{ id: "shared", type: "chat", name: "chat replacement" },
			{ id: "shared", type: "image", name: "image replacement" },
			{ id: "shared", type: "classifier", name: "classifier replacement", contextWindow: 750 },
			{ id: "other" },
		],
	};
	const runtime = await createModelRuntime({ local });
	assert.equal(runtime.getError(), undefined);
	const all = runtime.getAllModels("local");
	assert.equal(all.length, 4);
	for (const expected of [chat, image, classifier]) {
		const type = expected.type ?? "chat";
		const actual = all.find((model) => (model.type ?? "chat") === type && model.id === expected.id);
		assert.equal(actual?.name, type + " replacement");
		assert.equal(actual.api, expected.api);
		assert.equal(actual.baseUrl, expected.baseUrl);
	}
	assert.equal(runtime.getModelsOfType("classifier", "local")[0].contextWindow, 750);
	assert.deepEqual(runtime.getModels("local").map(({ id, baseUrl }) => [id, baseUrl]), [
		["shared", chat.baseUrl], ["other", chat.baseUrl],
	]);
});

test("models.json applies each override map only to models of its own type", async () => {
	const runtime = await createModelRuntime({ local: {
		baseUrl: "http://localhost/v1", apiKey: "fixture", api: "openai-completions",
		models: [
			{ id: "shared" },
			{ id: "shared", type: "image", api: "test-images" },
			{ id: "other", type: "image", api: "test-images" },
			{ id: "shared", type: "classifier", api: "typesafe-system-one", contextWindow: 512,
				compat: { imageInput: "assets", sendImageOptInHeader: true } },
		],
		modelOverrides: { shared: { name: "Chat", contextWindow: 4096 } },
		imageModelOverrides: { shared: { name: "Image", output: ["text", "image"] } },
		classifierModelOverrides: {
			shared: { name: "Decision", contextWindow: 1024, compat: { sendImageOptInHeader: false } },
		},
	} });
	assert.equal(runtime.getError(), undefined);
	const chat = runtime.getModelOfType("chat", "local", "shared");
	assert.equal(chat.name, "Chat");
	assert.equal(chat.contextWindow, 4096);
	assert.equal(chat.output, undefined);
	const image = runtime.getModelOfType("image", "local", "shared");
	assert.equal(image.name, "Image");
	assert.deepEqual(image.output, ["text", "image"]);
	assert.equal(image.contextWindow, undefined);
	assert.deepEqual(runtime.getModelOfType("image", "local", "other").output, ["image"]);
	const classifier = runtime.getModelOfType("classifier", "local", "shared");
	assert.equal(classifier.name, "Decision");
	assert.equal(classifier.contextWindow, 1024);
	assert.deepEqual(classifier.compat, { imageInput: "assets", sendImageOptInHeader: false });
});

test("System One classifiers inherit only applicable provider compat and prefer model settings", async () => {
	const classifier = { type: "classifier", api: "typesafe-system-one", contextWindow: 4096 };
	const provider = { baseUrl: "http://localhost/v1", apiKey: "fixture" };
	const runtime = await createModelRuntime({
		local: {
			...provider,
			compat: { supportsStore: true, imageInput: "assets", sendImageOptInHeader: true },
			models: [
				{ ...classifier, id: "inherited" },
				{ ...classifier, id: "opt-out", compat: { sendImageOptInHeader: false } },
				{ ...classifier, id: "images", compat: { imageInput: "images" } },
			],
		},
		disabled: {
			...provider,
			compat: { sendImageOptInHeader: false },
			models: [{ ...classifier, id: "inherited" }],
		},
		plain: {
			...provider,
			compat: { supportsStore: true },
			models: [
				{ ...classifier, id: "plain" },
				{ ...classifier, id: "model-only", compat: { sendImageOptInHeader: false } },
			],
		},
	});
	assert.equal(runtime.getError(), undefined);
	const get = (providerId, id) => runtime.getModelOfType("classifier", providerId, id);
	assert.deepEqual(get("local", "inherited").compat, { imageInput: "assets", sendImageOptInHeader: true });
	assert.deepEqual(get("local", "opt-out").compat, { imageInput: "assets", sendImageOptInHeader: false });
	assert.deepEqual(get("local", "images").compat, { imageInput: "images", sendImageOptInHeader: true });
	assert.deepEqual(get("disabled", "inherited").compat, { sendImageOptInHeader: false });
	assert.equal(Object.hasOwn(get("plain", "plain"), "compat"), false);
	assert.deepEqual(get("plain", "model-only").compat, { sendImageOptInHeader: false });
});

test("extensions can explicitly implement an API for a different model type", () => {
	const api = "typesafe-system-one";
	const provider = { baseUrl: "http://localhost/v1", api, models: [{ id: "custom" }] };
	const validate = (config) => services.validateExtensionProvider("local", undefined, undefined, config);
	assert.throws(() => validate(provider), /"typesafe-system-one" is a classifier API/);
	assert.doesNotThrow(() => validate({ ...provider, streamSimple() {} }));
});

test("nonempty image or classifier overrides alone count as provider configuration", async () => {
	for (const field of ["imageModelOverrides", "classifierModelOverrides"]) {
		const runtime = await createModelRuntime({ local: { [field]: { shared: { name: "custom" } } } });
		assert.equal(runtime.getError(), undefined, field);
	}
	const empty = await createModelRuntime({
		local: { modelOverrides: {}, imageModelOverrides: {}, classifierModelOverrides: {} },
	});
	assert.match(
		empty.getError(),
		/Provider local: must specify .*"modelOverrides", "imageModelOverrides", "classifierModelOverrides"/,
	);
});

test("extension registration checks conflicts against the original file then loads file changes", async () => {
	const agentDir = join(work, "changed");
	writeLocalModels(agentDir, "before");
	const created = await services.createAgentSessionServices({
		cwd: work,
		agentDir,
		resourceLoaderOptions: {
			...offlineResources,
			extensionFactories: [{
				name: "change-model",
				factory: (pi) => {
					writeLocalModels(agentDir, "after", "physical");
					for (const id of ["before", "after"]) {
						pi.registerVirtualModel({ provider: "local", id, name: id, route: () => {} });
					}
				},
			}],
		},
	});
	assert.equal(created.diagnostics.length, 1);
	assert.match(created.diagnostics[0].message, /local\/before conflicts with a physical model/);
	assert.deepEqual(created.modelRuntime.getModels("local").map(({ id, api }) => [id, api]), [
		["physical", "openai-completions"], ["after", "pi-virtual"],
	]);
});
