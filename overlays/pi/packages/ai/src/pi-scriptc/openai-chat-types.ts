// pi-scriptc adapter: the chat-completions request/response types of the `openai` SDK (openai@7.59.0,
// resources/chat/completions), restated as plain records that scriptc can lower. tsconfig maps
// "openai/resources/chat/completions.js" here. Field names and literal values follow the SDK; members Pi's
// provider never reads or writes are left out. Types only: nothing here exists at run time.

export interface ChatCompletionContentPartText {
	text: string;
	type: "text";
	prompt_cache_breakpoint?: { mode: "explicit"; ttl?: "30m" | "12h" };
	// Not in the SDK: Anthropic-style cache markers that Pi adds for OpenRouter/Anthropic-compatible servers.
	cache_control?: CacheControlMarker;
}

/** Anthropic-style prompt cache marker (Pi's OpenAICompatCacheControl). */
export interface CacheControlMarker {
	type: "ephemeral";
	ttl?: string;
}

export interface ChatCompletionContentPartRefusal {
	refusal: string;
	type: "refusal";
}

export interface ChatCompletionContentPartImage {
	image_url: { url: string; detail?: "auto" | "low" | "high" | "original" };
	type: "image_url";
	prompt_cache_breakpoint?: { mode: "explicit"; ttl?: "30m" | "12h" };
}

export type ChatCompletionContentPart = ChatCompletionContentPartText | ChatCompletionContentPartImage;

export interface ChatCompletionMessageFunctionToolCall {
	id: string;
	function: { arguments: string; name: string };
	type: "function";
}

export interface ChatCompletionMessageCustomToolCall {
	id: string;
	custom: { input: string; name: string };
	type: "custom";
}

export type ChatCompletionMessageToolCall = ChatCompletionMessageFunctionToolCall | ChatCompletionMessageCustomToolCall;

export interface ChatCompletionSystemMessageParam {
	content: string | ChatCompletionContentPartText[];
	role: "system";
	name?: string;
}

export interface ChatCompletionDeveloperMessageParam {
	content: string | ChatCompletionContentPartText[];
	role: "developer";
	name?: string;
}

export interface ChatCompletionUserMessageParam {
	content: string | ChatCompletionContentPart[];
	role: "user";
	name?: string;
}

export interface ChatCompletionAssistantMessageParam {
	role: "assistant";
	content?: string | ChatCompletionContentPartText[] | null;
	name?: string;
	refusal?: string | null;
	tool_calls?: ChatCompletionMessageToolCall[];
}

export interface ChatCompletionToolMessageParam {
	content: string | ChatCompletionContentPartText[];
	role: "tool";
	tool_call_id: string;
	// Not in the SDK: some OpenAI-compatible servers require the tool name on tool results (compat.requiresToolResultName).
	name?: string;
}

export type ChatCompletionMessageParam =
	| ChatCompletionDeveloperMessageParam
	| ChatCompletionSystemMessageParam
	| ChatCompletionUserMessageParam
	| ChatCompletionAssistantMessageParam
	| ChatCompletionToolMessageParam;

export interface FunctionDefinition {
	name: string;
	description?: string;
	parameters?: { [key: string]: unknown };
	strict?: boolean | null;
}

export interface ChatCompletionFunctionTool {
	function: FunctionDefinition;
	type: "function";
	cache_control?: CacheControlMarker;
}

export interface ChatCompletionCustomTool {
	custom: {
		name: string;
		description?: string;
		format?: { type: "text" } | { type: "grammar"; grammar: { definition: string; syntax: "lark" | "regex" } };
	};
	type: "custom";
	cache_control?: CacheControlMarker;
}

export type ChatCompletionTool = ChatCompletionFunctionTool | ChatCompletionCustomTool;

export interface ChatCompletionNamedToolChoice {
	function: { name: string };
	type: "function";
}

export interface ChatCompletionNamedToolChoiceCustom {
	custom: { name: string };
	type: "custom";
}

export type ChatCompletionToolChoiceOption =
	| "none"
	| "auto"
	| "required"
	| ChatCompletionNamedToolChoice
	| ChatCompletionNamedToolChoiceCustom;

export interface ChatCompletionStreamOptions {
	include_obfuscation?: boolean;
	include_usage?: boolean;
}

export interface ChatCompletionCreateParamsStreaming {
	messages: ChatCompletionMessageParam[];
	model: string;
	stream: true;
	max_completion_tokens?: number | null;
	max_tokens?: number | null;
	parallel_tool_calls?: boolean;
	prompt_cache_key?: string | null;
	prompt_cache_retention?: "in_memory" | "24h" | null;
	reasoning_effort?: string | null;
	store?: boolean | null;
	stream_options?: ChatCompletionStreamOptions | null;
	temperature?: number | null;
	top_p?: number | null;
	tool_choice?: ChatCompletionToolChoiceOption;
	tools?: ChatCompletionTool[];
	verbosity?: "low" | "medium" | "high" | null;
	// Provider-specific request fields (thinking, chat_template_kwargs, sampling parameters, routing...) that Pi
	// writes by name. The SDK's type does not declare them; on the wire they are ordinary JSON members.
	[key: string]: unknown;
}

export interface CompletionUsage {
	completion_tokens: number;
	prompt_tokens: number;
	total_tokens: number;
	completion_tokens_details?: {
		accepted_prediction_tokens?: number;
		audio_tokens?: number;
		reasoning_tokens?: number;
		rejected_prediction_tokens?: number;
	};
	prompt_tokens_details?: { audio_tokens?: number; cached_tokens?: number };
}

export interface ChatCompletionChunkToolCallDelta {
	index: number;
	id?: string;
	custom?: { input?: string; name?: string };
	function?: { arguments?: string; name?: string };
	type?: "function" | "custom";
}

export interface ChatCompletionChunkDelta {
	content?: string | null;
	refusal?: string | null;
	role?: "developer" | "system" | "user" | "assistant" | "tool";
	tool_calls?: ChatCompletionChunkToolCallDelta[];
}

export interface ChatCompletionChunkChoice {
	delta: ChatCompletionChunkDelta;
	index: number;
	finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | "function_call" | null;
	// Not in the SDK: Moonshot and some other servers report usage on the choice instead of the chunk.
	usage?: CompletionUsage | null;
}

export interface ChatCompletionChunk {
	id: string;
	choices: ChatCompletionChunkChoice[];
	created: number;
	model: string;
	object: "chat.completion.chunk";
	system_fingerprint?: string;
	usage?: CompletionUsage | null;
}

// The SDK nests these under the ChatCompletionChunk namespace (`ChatCompletionChunk.Choice["finish_reason"]`).
// biome-ignore lint/style/noNamespace: mirrors the SDK's declaration merging, types only.
export declare namespace ChatCompletionChunk {
	type Choice = ChatCompletionChunkChoice;
	namespace Choice {
		type Delta = ChatCompletionChunkDelta;
		namespace Delta {
			type ToolCall = ChatCompletionChunkToolCallDelta;
		}
	}
}
