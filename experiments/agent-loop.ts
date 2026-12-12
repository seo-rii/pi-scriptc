// T07: the original Pi agent loop driven by a deterministic fake StreamFn and small deterministic tools.
// Prints one normalized JSON line per AgentEvent, so Node and the scriptc executable can be diffed.
// Non-semantic fields (timestamp, durationMs) are replaced; the event order is never sorted.
import { runAgentLoop } from "pi-src/agent/src/agent-loop.ts";
import type {
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolResult,
	StreamFn,
} from "pi-src/agent/src/types.ts";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type TextContent,
	type ToolCall,
} from "@earendil-works/pi-ai";

const FIXED_TS = 1700000000000;

function usage() {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

const model: Model<string> = {
	id: "fake-1",
	name: "Fake 1",
	api: "fake-api",
	provider: "fake",
	baseUrl: "http://127.0.0.1:0",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
} as Model<string>;

type Step = { text?: string[]; toolCalls?: ToolCall[]; stop?: "stop" | "toolUse" | "error" | "aborted" };

function emptyAssistant(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: usage(),
		stopReason: "stop",
		timestamp: FIXED_TS,
	};
}

function tick(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeStreamFn(steps: Step[]): StreamFn {
	let call = 0;
	return (_model, _context, options) => {
		const step = steps[call] ?? { text: ["(no more scripted steps)"] };
		call++;
		const stream: AssistantMessageEventStream = createAssistantMessageEventStream();
		void (async () => {
			const partial = emptyAssistant();
			stream.push({ type: "start", partial });
			await tick();
			let index = 0;
			if (step.text) {
				const block: TextContent = { type: "text", text: "" };
				partial.content.push(block);
				stream.push({ type: "text_start", contentIndex: index, partial });
				for (const chunk of step.text) {
					await tick();
					if (options?.signal?.aborted) {
						partial.stopReason = "aborted";
						partial.errorMessage = "Request was aborted";
						stream.push({ type: "error", reason: "aborted", error: partial });
						return;
					}
					block.text += chunk;
					stream.push({ type: "text_delta", contentIndex: index, delta: chunk, partial });
				}
				stream.push({ type: "text_end", contentIndex: index, content: block.text, partial });
				index++;
			}
			for (const toolCall of step.toolCalls ?? []) {
				partial.content.push(toolCall);
				stream.push({ type: "toolcall_start", contentIndex: index, partial });
				stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(toolCall.arguments), partial });
				stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial });
				index++;
				await tick();
			}
			const stop = step.stop ?? (step.toolCalls && step.toolCalls.length > 0 ? "toolUse" : "stop");
			partial.stopReason = stop;
			if (stop === "error" || stop === "aborted") {
				partial.errorMessage = stop === "error" ? "scripted provider error" : "Request was aborted";
				stream.push({ type: "error", reason: stop, error: partial });
			} else {
				stream.push({ type: "done", reason: stop, message: partial });
			}
		})();
		return stream;
	};
}

const addSchema = {
	type: "object",
	properties: { a: { type: "number" }, b: { type: "number" } },
	required: ["a", "b"],
	additionalProperties: false,
};

function textResult(text: string): AgentToolResult<undefined> {
	return { content: [{ type: "text", text }], details: undefined };
}

function makeTools(log: string[]): AgentTool<any>[] {
	const add: AgentTool<any> = {
		name: "add",
		label: "Add",
		description: "Add two integers",
		parameters: addSchema,
		execute: async (toolCallId: string, params: any) => {
			log.push(`add:start:${toolCallId}`);
			await tick();
			const sum = (params.a as number) + (params.b as number);
			log.push(`add:end:${toolCallId}`);
			return textResult(String(sum));
		},
	};
	const slowAdd: AgentTool<any> = {
		name: "slow_add",
		label: "Slow add",
		description: "Add two integers, slowly",
		parameters: addSchema,
		execute: async (toolCallId: string, params: any) => {
			log.push(`slow_add:start:${toolCallId}`);
			for (let i = 0; i < 5; i++) await tick();
			log.push(`slow_add:end:${toolCallId}`);
			return textResult(String((params.a as number) + (params.b as number)));
		},
	};
	const fail: AgentTool<any> = {
		name: "fail",
		label: "Fail",
		description: "Always throws",
		parameters: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
		execute: async (_toolCallId: string, params: any) => {
			throw new Error(`tool failed: ${params.reason as string}`);
		},
	};
	const wait: AgentTool<any> = {
		name: "wait",
		label: "Wait",
		description: "Waits until aborted",
		parameters: { type: "object", properties: {} },
		execute: async (toolCallId: string, _params: any, signal?: AbortSignal) => {
			log.push(`wait:start:${toolCallId}`);
			await new Promise<void>((resolve, reject) => {
				if (signal === undefined) {
					resolve();
					return;
				}
				if (signal.aborted) {
					reject(new Error("aborted before start"));
					return;
				}
				signal.addEventListener("abort", () => {
					log.push(`wait:abort:${toolCallId}`);
					reject(new Error("wait aborted"));
				});
			});
			return textResult("never");
		},
	};
	return [add, slowAdd, fail, wait];
}

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id, name, arguments: args as ToolCall["arguments"] };
}

interface Scenario {
	name: string;
	prompt: string;
	steps: Step[];
	toolExecution?: "sequential" | "parallel";
	abortOn?: string;
}

const scenarios: Scenario[] = [
	{ name: "text-only", prompt: "hello", steps: [{ text: ["Hel", "lo ", "한글 ", "😀"] }] },
	{
		name: "tool-roundtrip-coercion",
		prompt: "add 1 and 2",
		steps: [{ text: ["calling"], toolCalls: [call("c1", "add", { a: 1, b: "2" })] }, { text: ["sum is 3"] }],
	},
	{
		name: "parallel-completion-order",
		prompt: "two adds",
		steps: [
			{ toolCalls: [call("p1", "slow_add", { a: 1, b: 1 }), call("p2", "add", { a: 2, b: 2 })] },
			{ text: ["done"] },
		],
	},
	{
		name: "sequential-mode",
		prompt: "two adds sequentially",
		toolExecution: "sequential",
		steps: [
			{ toolCalls: [call("s1", "slow_add", { a: 1, b: 1 }), call("s2", "add", { a: 2, b: 2 })] },
			{ text: ["done"] },
		],
	},
	{
		name: "invalid-arguments",
		prompt: "bad args",
		steps: [{ toolCalls: [call("v1", "add", { a: "x" })] }, { text: ["recovered"] }],
	},
	{
		name: "unknown-tool",
		prompt: "unknown tool",
		steps: [{ toolCalls: [call("u1", "nope", {})] }, { text: ["recovered"] }],
	},
	{
		name: "tool-throws",
		prompt: "fail",
		steps: [{ toolCalls: [call("f1", "fail", { reason: "boom" })] }, { text: ["recovered"] }],
	},
	{ name: "provider-error", prompt: "error", steps: [{ text: ["partial"], stop: "error" }] },
	{
		name: "abort-during-tool",
		prompt: "wait",
		abortOn: "wait:start",
		steps: [{ toolCalls: [call("w1", "wait", {}), call("w2", "add", { a: 1, b: 1 })] }, { text: ["after abort"] }],
	},
];

function normalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => normalize(item));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		const keys = Object.keys(value as Record<string, unknown>).sort();
		for (const key of keys) {
			const v = (value as Record<string, unknown>)[key];
			if (v === undefined) continue;
			if (key === "timestamp" || key === "durationMs") {
				out[key] = typeof v === "number" ? "<num>" : v;
			} else {
				out[key] = normalize(v);
			}
		}
		return out;
	}
	return value;
}

function summarize(event: AgentEvent): unknown {
	// message_update carries the whole partial message on every delta; keep the delta event only.
	if (event.type === "message_update") {
		const e = event.assistantMessageEvent;
		const delta = "delta" in e ? e.delta : undefined;
		return { type: event.type, sub: e.type, delta };
	}
	return event;
}

async function runScenario(scenario: Scenario): Promise<void> {
	const toolLog: string[] = [];
	const controller = new AbortController();
	const tools = makeTools(toolLog);
	const config: AgentLoopConfig = {
		model,
		convertToLlm: (messages: AgentMessage[]) => messages as Message[],
		toolExecution: scenario.toolExecution,
	};
	const prompt: AgentMessage = { role: "user", content: scenario.prompt, timestamp: FIXED_TS };
	const lines: string[] = [];
	const streamFn = makeStreamFn(scenario.steps);
	let result: AgentMessage[] = [];
	try {
		result = await runAgentLoop(
			[prompt],
			{ messages: [], tools },
			config,
			(event: AgentEvent) => {
				lines.push(JSON.stringify(normalize(summarize(event))));
				if (scenario.abortOn && toolLog.some((entry) => entry.startsWith(scenario.abortOn as string))) {
					if (!controller.signal.aborted) controller.abort();
				}
			},
			controller.signal,
			streamFn,
		);
	} catch (error) {
		lines.push(JSON.stringify({ thrown: error instanceof Error ? error.message : String(error) }));
	}
	// Let listeners settle so a tool that runs after abort would show up in the log.
	for (let i = 0; i < 10; i++) await tick();
	console.log(JSON.stringify({ scenario: scenario.name }));
	for (const line of lines) console.log(line);
	console.log(JSON.stringify({ toolLog }));
	console.log(JSON.stringify({ final: normalize(result) }));
}

async function main(): Promise<void> {
	const only = process.argv[2];
	for (const scenario of scenarios) {
		if (only && scenario.name !== only) continue;
		await runScenario(scenario);
	}
}

void main();
