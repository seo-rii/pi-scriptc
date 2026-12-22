// The part of @anthropic-ai/sdk 0.129.0's beta Messages types used by Pi.
// Keep request records and event discriminants while omitting unrelated SDK resources.
export interface BetaCacheControlEphemeral {
	type: "ephemeral";
	ttl?: "5m" | "1h";
}

export interface BetaTool {
	name: string;
	description?: string;
	input_schema: { type: "object"; properties?: unknown; required?: string[]; [key: string]: unknown };
	defer_loading?: boolean;
	eager_input_streaming?: boolean;
	strict?: boolean;
	cache_control?: BetaCacheControlEphemeral;
}

interface TextBlock {
	type: "text";
	text: string;
	cache_control?: BetaCacheControlEphemeral;
}

interface ImageBlock {
	type: "image";
	source: { type: "base64"; media_type: string; data: string };
	cache_control?: BetaCacheControlEphemeral;
}

export type BetaContentBlockParam =
	| TextBlock
	| ImageBlock
	| { type: "thinking"; thinking: string; signature: string }
	| { type: "redacted_thinking"; data: string }
	| { type: "tool_use"; id: string; name: string; input: unknown }
	| {
			type: "tool_result";
			tool_use_id: string;
			content: string | (TextBlock | ImageBlock)[];
			is_error: boolean;
			cache_control?: BetaCacheControlEphemeral;
	  }
	| {
			type: "tool_addition";
			tool: { type: "tool_definition"; definition: BetaTool };
			cache_control?: BetaCacheControlEphemeral;
	  }
	| { type: "tool_removal"; tool: { type: "tool_reference"; name: string }; cache_control?: BetaCacheControlEphemeral };

export interface BetaMessageParam {
	role: "system" | "user" | "assistant";
	content: string | BetaContentBlockParam[];
	output_config?: { effort: string };
}

export interface MessageCreateParamsStreaming {
	[key: string]: unknown;
	model: string;
	messages: BetaMessageParam[];
	max_tokens: number;
	stream: true;
	betas?: string[];
	system?: TextBlock[];
	temperature?: number;
	tools?: BetaTool[];
	tool_choice?: { type: "auto" | "any" | "none" | "tool"; name?: string };
	thinking?: {
		type: "disabled" | "adaptive" | "enabled";
		display?: "summarized" | "omitted";
		budget_tokens?: number;
		block_binding?: { prefix_mismatch_behavior: string };
	};
	output_config?: { effort: string };
	metadata?: { user_id: string };
	fallbacks?: { model: string }[];
	user_profile_id?: string;
	workspace_id?: string;
	// Pi adds this field beyond the pinned SDK. Give it an explicit slot so
	// scriptc preserves it through the client call and the request body spread.
	thread?: { type: "create" } | { type: "continue"; previous_message_id: string };
}

export interface BetaInputTransformation {
	type: string;
	path: string;
	reason: string;
}

export interface BetaRefusalStopDetails {
	explanation?: string | null;
}

export type BetaStopReason = "end_turn" | "max_tokens" | "tool_use" | "refusal" | "pause_turn" | "stop_sequence";

interface Usage {
	input_tokens?: number | null;
	output_tokens?: number | null;
	cache_creation_input_tokens?: number | null;
	cache_read_input_tokens?: number | null;
	cache_creation?: { ephemeral_1h_input_tokens?: number } | null;
	output_tokens_details?: { thinking_tokens?: number } | null;
}

type Block =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string; signature: string }
	| { type: "redacted_thinking"; data: string }
	| { type: "tool_use"; id: string; name: string; input: unknown }
	| { type: "fallback" }
	// Server-side block kinds that the provider callback receives and Pi skips.
	| {
			type:
				| "server_tool_use"
				| "web_search_tool_result"
				| "web_fetch_tool_result"
				| "advisor_tool_result"
				| "code_execution_tool_result"
				| "bash_code_execution_tool_result"
				| "text_editor_code_execution_tool_result"
				| "tool_search_tool_result"
				| "mcp_tool_use"
				| "mcp_tool_result"
				| "container_upload"
				| "compaction"
				| "mcp_tool_listing";
	  };

type Delta =
	| { type: "text_delta"; text: string }
	| { type: "thinking_delta"; thinking: string }
	| { type: "signature_delta"; signature: string }
	| { type: "input_json_delta"; partial_json: string }
	| { type: "citations_delta" | "compaction_delta" };

export type BetaRawMessageStreamEvent =
	| {
			type: "message_start";
			message: { id: string; model: string; usage: Usage; input_transformations?: BetaInputTransformation[] | null };
	  }
	| { type: "content_block_start"; index: number; content_block: Block }
	| { type: "content_block_delta"; index: number; delta: Delta }
	| { type: "content_block_stop"; index: number }
	| {
			type: "message_delta";
			delta: { stop_reason?: string | null; stop_details?: BetaRefusalStopDetails | null };
			usage?: Usage;
			input_transformations?: BetaInputTransformation[] | null;
	  }
	| { type: "message_stop" };
