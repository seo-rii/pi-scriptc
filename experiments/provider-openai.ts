// T08: Pi's original openai-completions provider streaming from a local OpenAI-compatible server.
//   provider-openai <baseUrl>
// Prints one normalized line per AssistantMessageEvent plus the final message, for Node/native diffing.
import { streamSimple } from "pi-src/ai/src/api/openai-completions.ts";
import { type Model, normalizeContext, type TranscriptContext } from "@earendil-works/pi-ai";

const baseUrl = process.argv[2] ?? "http://127.0.0.1:8080/v1";

const model = {
	id: "fixture-model",
	name: "Fixture model",
	api: "openai-completions",
	provider: "openai-compatible-fixture",
	baseUrl,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 1024,
} as Model<"openai-completions">;

function normalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => normalize(item));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const v = (value as Record<string, unknown>)[key];
			if (v === undefined) continue;
			out[key] = key === "timestamp" || key === "durationMs" ? "<num>" : normalize(v);
		}
		return out;
	}
	return value;
}

// Exercises the provider-specific request members (patch 0007): Anthropic cache markers, tool result names, zai
// tool streaming, vLLM priority, deepseek thinking, max_tokens, a thinking budget field and sampling params.
const wireModel = {
	...model,
	id: "fixture-wire-model",
	reasoning: true,
	compat: {
		cacheControlFormat: "anthropic",
		requiresToolResultName: true,
		zaiToolStream: true,
		vllmPriority: 3,
		thinkingFormat: "deepseek",
		maxTokensField: "max_tokens",
		supportsThinkingTokenBudget: true,
		supportsReasoningEffort: true,
	},
} as Model<"openai-completions">;

async function turn(
	label: string,
	context: TranscriptContext,
	target: Model<"openai-completions"> = model,
	extra: { reasoning?: "medium"; samplingParams?: Record<string, unknown> } = {},
): Promise<void> {
	console.log(JSON.stringify({ turn: label }));
	const stream = streamSimple(target, context, {
		apiKey: "fixture-key",
		sessionId: "fixture-session",
		reasoning: extra.reasoning,
		samplingParams: extra.samplingParams,
	});
	for await (const event of stream) {
		if (event.type === "done") {
			console.log(JSON.stringify({ type: event.type, reason: event.reason, message: normalize(event.message) }));
		} else if (event.type === "error") {
			console.log(
				JSON.stringify({
					type: event.type,
					reason: event.reason,
					stopReason: event.error.stopReason,
					errorMessage: event.error.errorMessage,
				}),
			);
		} else if (event.type === "toolcall_end") {
			console.log(JSON.stringify({ type: event.type, toolCall: normalize(event.toolCall) }));
		} else if ("delta" in event) {
			console.log(JSON.stringify({ type: event.type, delta: event.delta }));
		} else {
			console.log(JSON.stringify({ type: event.type }));
		}
	}
}

async function main(): Promise<void> {
	const tools = [
		{
			name: "add",
			description: "Add two numbers",
			parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
		},
	];
	const context: TranscriptContext = normalizeContext({
		systemPrompt: "You are a test.",
		messages: [{ role: "user", content: "say hi", timestamp: 1700000000000 }],
		tools,
	});
	await turn("text", context);
	await turn("tool-call", context);
	await turn("split-utf8", context);
	await turn("http-500", context);
	await turn("dropped-stream", context);
	const toolContext: TranscriptContext = normalizeContext({
		systemPrompt: "You are a test.",
		messages: [
			{ role: "user", content: "add 2 and 40", timestamp: 1700000000000 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "add", arguments: { a: 2, b: 40 } }],
				api: "openai-completions",
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1700000000001,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "add",
				content: [{ type: "text", text: "42" }],
				isError: false,
				timestamp: 1700000000002,
			},
		],
		tools,
	});
	await turn("wire-extras", toolContext, wireModel, { reasoning: "medium", samplingParams: { top_k: 20, min_p: 0.05 } });

	// What the server received, so request bodies are compared too (key order is not significant on the wire).
	const response = await fetch(`${baseUrl.replace(/\/v1$/, "")}/__requests`);
	const requests = (await response.json()) as { method: string; url: string; auth: string | null; body: unknown }[];
	for (const request of requests) {
		console.log(JSON.stringify({ request: request.url, auth: request.auth, body: normalize(request.body) }));
	}
}

void main();
