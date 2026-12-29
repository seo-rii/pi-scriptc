// The workloads of compare.mjs. Each runs the same plugins on the same scripted model answers in every setup.
import assert from "node:assert/strict";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkPluginResult, pluginComparison, pluginFiles, pluginScenario } from "../plugins.mjs";
import { root } from "../../test/conformance/harness.mjs";

const example = (name) => join(root, "upstream/pi/packages/coding-agent/examples/extensions", name + ".ts");

/** Plugins that no profile was trained with, in the order that `many-N` takes them. The first four are also built in. */
export const sources = {
	...pluginFiles,
	"permission-gate": example("permission-gate"),
	pirate: example("pirate"),
	hello: example("hello"),
	todo: example("todo"),
	"inline-bash": example("inline-bash"),
	"input-transform": example("input-transform"),
};
const builtIn = ["word-count", "protected-paths", "permission-gate", "pirate"];
const baseTools = ["read", "bash", "edit", "write"];
const pluginTools = { "word-count": "word_count", hello: "hello", todo: "todo" };

/**
 * How a plugin reaches Pi.
 *   stock        Pi's own CLI on Node, which loads the TypeScript in its process
 *   before       the worker before this change, with the extension host on Node
 *   dynamic      this worker, with the extension host on Node
 *   js-plugin    this worker with `plugin build --node`: bundled JavaScript that starts the Node host when it is needed
 *   static       compiled into this worker with `bundle`
 *   native-full  `plugin build --eager --full-context`: a native process from the start, with every context field
 *   native       `plugin build`: a native process that starts when it is needed, with the fields its source reads
 *   native-each  as native, with one directory and process per plugin
 *   none         this worker without plugins
 *   before-native, before-none  opt-in counterparts on the before worker, using the very same plugin directory or none
 */
export const setups = ["stock", "before", "dynamic", "js-plugin", "static", "native-full", "native", "none"];
export const setupNames = [...setups, "native-each", "before-native", "before-none"];

export function setupMode(setup) {
	return setup.replace(/^before-/, "");
}

const words = (count) => pluginScenario("rpc", "static").prompts[count % 6];

function wordCount(name, { count, rpc, plugins, models, base = "tool" }) {
	const prompts = Array.from({ length: count }, (_, i) => {
		const { text, details, result } = words(i);
		return { id: "wc-" + (i + 1), prompt: "count these words " + (i + 1), text, details, result, answer: "Done " + (i + 1) };
	});
	const turns = prompts.flatMap(({ id, text, answer }) => [
		...(base === "hook" ? [] : [{ toolCalls: [{ id, name: "word_count", arguments: { text } }] }]),
		{ text: [answer] },
	]);
	const scenario = { name, base, prompts, turns, plugins };
	if (rpc) {
		// The timeout is for the whole session, including the sampler handshake on both requests per prompt.
		if (count >= 150) scenario.timeoutMs = count * 1200;
		scenario.rpc = prompts.map(({ id, prompt }) => ({ send: { id, type: "prompt", message: prompt }, until: (r) => r.type === "agent_settled" }));
	}
	if (models) {
		scenario.providerConfig = {
			models: Array.from({ length: models }, (_, i) => ({
				id: i === 0 ? "fixture-model" : `fixture-model-${i}`, contextWindow: 32000, maxTokens: 1024,
			})),
		};
	}
	return scenario;
}

const flags = ["--no-session", "--no-extensions", "--no-mcp", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-themes",
	"--system-prompt", "Benchmark fixture."];

const cases = {
	// Registered and never needed: the model answers without the tool, and the plugin has no handler.
	unused: () => ({ ...wordCount("unused", { count: 1, base: "hook", plugins: ["hello"] }), setups: setups.filter((s) => s !== "static") }),
	hook: () => wordCount("hook", { count: 1, base: "hook", plugins: ["word-count"] }),
	tool: () => wordCount("tool", { count: 1, plugins: ["word-count"] }),
	// protected-paths blocks a write. Without it the write would succeed, so there is no run without plugins.
	"two-plugins": () => ({ ...pluginScenario("two-plugins", "static"), base: "two-plugins", setups: setups.filter((s) => s !== "none") }),
	// Without Jiti's and Node's compile caches, as in the first run after an installation.
	"first-use": () => ({ ...wordCount("first-use", { count: 1, plugins: ["word-count"] }), fresh: true }),
	// And without the page cache: executables, Node and scripts come from the disk.
	"cold-disk": () => ({ ...wordCount("cold-disk", { count: 1, plugins: ["word-count"] }), fresh: true, cold: true }),
	rpc: () => wordCount("rpc", { count: 20, rpc: true, plugins: ["word-count"] }),
	"rpc-long": () => wordCount("rpc-long", { count: 150, rpc: true, plugins: ["word-count"] }),
	"rpc-500": () => wordCount("rpc-500", { count: 500, rpc: true, plugins: ["word-count"] }),
	"rpc-500-models": () => wordCount("rpc-500-models", { count: 20, rpc: true, plugins: ["word-count"], models: 500 }),
	...Object.fromEntries(["regular", "fullscreen"].map((mode) => ["tui-" + mode, () => ({
		...wordCount("tui-" + mode, { count: 1, plugins: ["word-count"] }), tui: mode,
	})])),
	...Object.fromEntries([2, 4, 8].map((n) => ["many-" + n, () => {
		const plugins = Object.keys(sources).slice(0, n);
		const names = ["stock", "dynamic", "static", "native", "native-each", "none"];
		return {
			...wordCount("many-" + n, { count: 1, plugins }), many: true,
			setups: names.filter((s) => s !== "static" || plugins.every((name) => builtIn.includes(name))),
		};
	}])),
};
export const caseNames = Object.keys(cases);
export const defaultCaseNames = caseNames.filter((name) => name !== "rpc-500");

export function makeScenario(name, selected) {
	assert.ok(caseNames.includes(name), "Unknown scenario " + name);
	const scenario = { setups, settings: { retry: { enabled: false } }, ...cases[name]() };
	if (selected) {
		for (const setup of selected) {
			assert.ok(setupNames.includes(setup), "Unknown setup " + setup);
			assert.ok(scenario.setups.includes(setupMode(setup)), `Setup ${setup} is unavailable for ${name}`);
		}
		scenario.setups = [...new Set(selected)];
	}
	scenario.args = [
		...(scenario.tui ? ["--tui-mode", scenario.tui] : ["--mode", scenario.rpc ? "rpc" : "json"]), ...flags,
	];
	if (scenario.tui) {
		const [{ prompt, answer }] = scenario.prompts;
		scenario.steps = (args) => [{ args, terminal: [["clear/exit", prompt + "\r"], [answer, "\x04"]] }];
	} else if (!scenario.rpc) {
		scenario.message = scenario.prompts[0].prompt;
	}
	return scenario;
}

/** Processes that must serve the plugins at some time of the run. */
export function expectedHosts(scenario, setup) {
	setup = setupMode(setup);
	if (["stock", "static", "none"].includes(setup)) return 0;
	const lazy = ["js-plugin", "native", "native-each"].includes(setup);
	// hello and todo only register tools and commands, except that todo restores its list on session_start.
	const started = scenario.plugins.filter((plugin) => !lazy || plugin !== "hello");
	return setup === "native-each" ? started.length : Math.min(1, started.length);
}

/** Each prompt makes two model requests. The second includes the tool's reply (or the control's error). */
export function afterToolMemory(scenario, requestsKiB) {
	const count = scenario.rpc?.length ?? 0;
	if (count < 150) return undefined;
	assert.equal(requestsKiB.length, 2 * count, "Expected one checkpoint per model request");
	const prompts = [1, 20, 150, 250, 500].filter((prompt) => prompt <= count);
	return Object.fromEntries(prompts.map((prompt) => [prompt, requestsKiB[2 * prompt - 1]]));
}

/** Avoid normalizing a million repeated messages in a 500-prompt session. Only replace an exact prefix. */
export function comparison(scenario, result) {
	if (!scenario.rpc) return pluginComparison(result, scenario);
	const requests = result.requests.map((request, i) => {
		const previous = result.requests[i - 1]?.body.messages;
		const { messages } = request.body;
		if (!previous || !isDeepStrictEqual(previous, messages.slice(0, previous.length))) return request;
		return { ...request, body: { ...request.body, messages: { append: messages.slice(previous.length) } } };
	});
	return pluginComparison({ ...result, requests }, scenario);
}

export function check(scenario, setup, result) {
	setup = setupMode(setup);
	const plugins = setup === "none" ? [] : scenario.plugins;
	const tools = [...baseTools, ...plugins.flatMap((plugin) => pluginTools[plugin] ?? [])];
	const { runs: [run], requests } = result;
	assert.equal(run.exitCode, 0, run.stderr);
	assert.equal(requests.length, scenario.turns.length, "wrong model request count");
	for (const { body } of requests) assert.deepEqual(body.tools.map((tool) => tool.function.name), tools);
	if (scenario.tui) {
		assert.match(run.stdout, /Done 1/);
		assert.deepEqual(requests.at(-1).body.messages.at(-1), {
			role: "tool", tool_call_id: "wc-1", content: plugins.length ? scenario.prompts[0].result : "Tool word_count not found",
		});
		return;
	}
	if (setup === "none" && scenario.base !== "hook") {
		// The model still asks for the plugin's tool, so that every setup makes the same requests.
		assert.equal(run.rpcMs.length, scenario.rpc?.length ?? 0);
		const errors = run.records.filter((r) => r.type === "tool_execution_end");
		assert.deepEqual(errors.map((r) => [r.toolCallId, r.isError]), scenario.prompts.map(({ id }) => [id, true]));
		for (const [i, { id }] of scenario.prompts.entries()) {
			assert.deepEqual(requests[2 * i + 1].body.messages.at(-1), {
				role: "tool", tool_call_id: id, content: "Tool word_count not found",
			});
		}
		return;
	}
	const ownTools = (body) => ({ ...body, tools: body.tools.filter((tool) => [...baseTools, "word_count"].includes(tool.function.name)) });
	checkPluginResult(
		{ ...scenario, name: scenario.base, plugins: plugins.includes("word-count") ? plugins : [] },
		{ ...result, requests: requests.map((request) => ({ ...request, body: ownTools(request.body) })) },
	);
}
