/**
 * Test extension for the dynamic extension host (test/ext-host.test.mjs). It exercises the parts of the
 * ExtensionAPI that cross the process boundary; the test runs it both in-process and in the host and
 * compares what the original ExtensionRunner sees.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Plain JSON Schema (what TypeBox builds), so the fixture needs no typebox import to type-check from test/.
type ToolParameters = Parameters<ExtensionAPI["registerTool"]>[0]["parameters"];
function objectSchema(properties: Record<string, unknown>, required: string[] = []): ToolParameters {
	return { type: "object", properties, required } as unknown as ToolParameters;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done);
	});
}

export default function probe(pi: ExtensionAPI) {
	// Must not reach the protocol stream.
	console.log("probe: console.log during load");
	process.stdout.write("probe: process.stdout.write during load\n");

	pi.registerFlag("probe-flag", { description: "Probe flag", type: "boolean", default: false });

	pi.registerTool({
		name: "slow_count",
		label: "Slow count",
		description: "Counts to n, one step per interval, streaming progress. Stops when aborted.",
		parameters: objectSchema({ n: { type: "number" }, ms: { type: "number" } }, ["n"]),
		async execute(_toolCallId, rawParams, signal, onUpdate) {
			const params = rawParams as { n: number; ms?: number };
			for (let i = 1; i <= params.n; i++) {
				if (signal?.aborted) {
					return { content: [{ type: "text", text: `aborted at ${i - 1}` }], details: { count: i - 1, aborted: true } };
				}
				onUpdate?.({ content: [{ type: "text", text: `count ${i}` }], details: { count: i } });
				await sleep(params.ms ?? 100, signal);
			}
			return { content: [{ type: "text", text: `counted to ${params.n}` }], details: { count: params.n } };
		},
	});

	pi.registerTool({
		name: "fail_tool",
		label: "Fail",
		description: "Always throws.",
		parameters: objectSchema({}),
		async execute() {
			throw new Error("fail_tool failed on purpose");
		},
	});

	pi.registerTool({
		name: "probe_state",
		label: "Probe state",
		description: "Reports what the extension can read synchronously.",
		parameters: objectSchema({}),
		executionMode: "sequential",
		promptSnippet: "Report probe state",
		async execute(toolCallId, _params, _signal, _onUpdate, ctx) {
			console.log(`probe: probe_state ${toolCallId}`);
			const pwd = process.platform === "win32" ? await pi.exec("cmd", ["/c", "cd"]) : await pi.exec("pwd", []);
			const state = {
				flag: pi.getFlag("probe-flag"),
				execCwd: pwd.stdout.trim(),
				styled: ctx.ui.theme.fg("accent", ctx.ui.theme.bold("styled")),
				cwd: ctx.cwd,
				hasUI: ctx.hasUI,
				mode: ctx.mode,
				isIdle: ctx.isIdle(),
				model: ctx.model?.id,
				systemPrompt: ctx.getSystemPrompt(),
				activeTools: pi.getActiveTools(),
				sessionName: pi.getSessionName(),
				thinkingLevel: pi.getThinkingLevel(),
				entryCount: ctx.sessionManager.getEntries().length,
				branchTypes: ctx.sessionManager.getBranch().map((entry) => entry.type),
				leafType: ctx.sessionManager.getLeafEntry()?.type,
			};
			return { content: [{ type: "text", text: JSON.stringify(state) }], details: state };
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "patchme") {
			// In-place argument patching, as documented for tool_call.
			event.input.patched = true;
			(event.input.list as unknown[]).push("added");
			delete event.input.remove;
			return undefined;
		}
		if (event.toolName === "danger") {
			ctx.ui.notify(`blocking ${event.toolCallId}`, "warning");
			return { block: true, reason: "danger is blocked by probe" };
		}
		return undefined;
	});

	pi.on("session_before_compact", async (event) => {
		const { read, edited } = event.preparation.fileOps;
		return { cancel: read.has("read.txt") && edited.size === 0 };
	});

	pi.on("project_trust", async (event, ctx) => {
		if (ctx.hasUI) ctx.ui.notify(`trust ${event.cwd === ctx.cwd ? "this" : "another"} directory?`, "info");
		return { trusted: "undecided" };
	});

	pi.on("tool_result", async (event) => {
		if (event.toolName !== "hello") return undefined;
		const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		return { content: [{ type: "text", text: `${text} (checked by probe)` }], details: { checked: true } };
	});

	pi.on("session_start", async (event, ctx) => {
		console.log("probe: session_start");
		ctx.ui.notify(`probe ready (${event.reason})`, "info");
		// Registered after load: the runner must see it.
		pi.registerTool({
			name: "late_tool",
			label: "Late",
			description: "Registered during session_start.",
			parameters: objectSchema({ x: { type: "string" } }, ["x"]),
			async execute(_id, params) {
				return { content: [{ type: "text", text: `late ${(params as { x: string }).x}` }], details: {} };
			},
		});
		pi.on("agent_start", async () => {
			pi.appendEntry("probe-late-handler", { ran: true });
		});
	});

	pi.on("agent_end", async (event) => {
		pi.sendMessage(
			{ customType: "probe", content: `agent ended after ${event.messages.length} messages`, display: true },
			{ deliverAs: "nextTurn" },
		);
		pi.appendEntry("probe-state", { ended: true });
		pi.setSessionName("probe session");
	});

	pi.on("input", async (event) => {
		if (event.text.startsWith("!probe ")) return { action: "transform", text: event.text.slice(7).toUpperCase() };
		return { action: "continue" };
	});

	pi.on("context", async (event) => {
		// In-place edit of event.messages.
		event.messages.push({ role: "user", content: [{ type: "text", text: "probe context" }], timestamp: 0 });
		return undefined;
	});

	pi.on("before_provider_headers", async (event) => {
		event.headers["x-probe"] = "1";
	});

	pi.registerCommand("probe", {
		description: "Probe command",
		getArgumentCompletions: (prefix) => [{ value: `${prefix}-done`, label: "done" }],
		handler: async (args, ctx) => {
			const answer = await ctx.ui.input("Probe input", args);
			ctx.ui.notify(`probe command: ${args} -> ${answer}`, "info");
			ctx.ui.setStatus("probe", "running");
		},
	});

	pi.events.on("probe:ping", (data) => {
		pi.events.emit("probe:pong", { echoed: data });
	});
}
