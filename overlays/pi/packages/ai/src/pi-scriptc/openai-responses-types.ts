// OpenAI Responses fields read by Pi's streaming implementation. Keep the SDK's
// protocol names while avoiding the SDK-wide unions for unsupported operations.
export type ResponseStatus = "completed" | "failed" | "in_progress" | "cancelled" | "queued" | "incomplete";
type ServiceTier = "auto" | "default" | "flex" | "scale" | "priority" | "fast" | null;
type Effort = string;

export type Tool =
	| { type: "function"; name: string; description: string; parameters: Record<string, unknown>; strict?: boolean | null; defer_loading?: boolean }
	| { type: "custom"; name: string; description: string; format: { type: "grammar"; syntax: string; definition: string }; defer_loading?: boolean };

export interface ResponseInputText { type: "input_text"; text: string }
export interface ResponseInputImage { type: "input_image"; detail: "auto"; image_url: string }
export type ResponseInputContent = ResponseInputText | ResponseInputImage;
export type ResponseInputItem = Record<string, unknown>;
export type ResponseInput = ResponseInputItem[];
export type ResponseToolSearchOutputItemParam = ResponseInputItem;

export interface ResponseConfigurationUpdateItemParam {
	type: "configuration_update";
	reasoning: ResponseConfigurationUpdateItemParam.Reasoning;
}
export declare namespace ResponseConfigurationUpdateItemParam {
	interface Reasoning { effort: Effort }
}

export interface ResponseCreateParamsStreaming {
	[key: string]: unknown;
	model: string;
	input: ResponseInput;
	stream: true;
	store: boolean;
	prompt_cache_key?: string;
	prompt_cache_retention?: string;
	prompt_cache_options?: { mode?: "explicit"; ttl?: "30m" };
	max_output_tokens?: number;
	temperature?: number;
	service_tier?: ServiceTier;
	tool_choice?: "auto" | "none" | "required" | { type: "function"; name: string };
	tools?: Tool[];
	reasoning?: { effort: Effort; summary?: string };
	include?: string[];
}

export type ResponseReasoningItem = {
	type: "reasoning";
	id: string;
	encrypted_content?: string | null;
	summary?: Array<{ text: string }>;
	content?: Array<{ text: string }>;
};
export type ResponseOutputMessage = {
	type: "message";
	id: string;
	role: "assistant";
	phase?: "commentary" | "final_answer" | null;
	status?: string;
	content: Array<{ type: "output_text"; text: string; annotations?: unknown[] } | { type: "refusal"; refusal: string }>;
};
export type ResponseOutputItem =
	| ResponseReasoningItem
	| ResponseOutputMessage
	| { type: "function_call"; id: string; call_id: string; name: string; namespace?: string; arguments: string }
	| { type: "custom_tool_call"; id: string; call_id: string; name: string; namespace?: string; input: string };

export interface Response {
	id: string;
	output?: ResponseOutputItem[];
	status?: ResponseStatus;
	service_tier?: ServiceTier;
	error?: { code: string; message: string } | null;
	incomplete_details?: { reason: string } | null;
	input_transformations?: Array<{ type: string; action: string; id: string; reason: string }>;
	usage?: {
		input_tokens: number;
		output_tokens: number;
		total_tokens: number;
		input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
		output_tokens_details?: { reasoning_tokens?: number };
	} | null;
}

export type ResponseStreamEvent =
	| { type: "response.created"; response: Response }
	| { type: "response.completed" | "response.incomplete"; response: Response }
	| { type: "response.failed"; response: Response }
	| { type: "response.output_item.added" | "response.output_item.done"; output_index: number; item: ResponseOutputItem }
	| { type: "response.reasoning_summary_part.done"; output_index: number }
	| { type: "response.output_text.delta" | "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" | "response.refusal.delta" | "response.function_call_arguments.delta" | "response.custom_tool_call_input.delta"; output_index: number; delta: string }
	| { type: "response.function_call_arguments.done"; output_index: number; arguments: string }
	| { type: "response.custom_tool_call_input.done"; output_index: number; input: string }
	| { type: "error"; message: string; code?: string | null };
