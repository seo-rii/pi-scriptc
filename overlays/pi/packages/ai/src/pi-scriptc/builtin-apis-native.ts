// Statically register the pinned Pi stream implementations. Upstream uses
// computed dynamic imports, which a native build cannot resolve (patch 0015).
import * as anthropic from "../api/anthropic-messages.ts";
import * as chat from "../api/openai-completions.ts";
import * as responses from "../api/openai-responses.ts";
import type { KnownApi, KnownClassifierApi, KnownImageApi, ModelType, ProviderStreams } from "../types.ts";

type NativeApi = "openai-completions" | "openai-responses" | "anthropic-messages";

export const BUILTIN_APIS: [NativeApi, ProviderStreams][] = [
	["openai-completions", { stream: chat.stream, streamSimple: chat.streamSimple }],
	["openai-responses", { stream: responses.stream, streamSimple: responses.streamSimple }],
	["anthropic-messages", { stream: anthropic.stream, streamSimple: anthropic.streamSimple }],
];

// Pi checks a model's type against registered APIs. Retain that information
// for validation without importing the SDKs that implement these APIs.
const omitted = {
	"openai-codex-responses": "chat",
	"azure-openai-responses": "chat",
	"google-generative-ai": "chat",
	"google-vertex": "chat",
	"google-interactions": "chat",
	"mistral-conversations": "chat",
	"bedrock-converse-stream": "chat",
	"pi-messages": "chat",
	"openrouter-chat-images": "image",
	"openrouter-images": "image",
	"pi-image": "image",
	"typesafe-system-one": "classifier",
	"cloudflare-workers-ai-system-one": "classifier",
	"llama-cpp-classify": "classifier",
	"openai-decisions": "classifier",
	"pi-decision": "classifier",
} satisfies Record<Exclude<KnownApi, NativeApi>, "chat"> &
	Record<KnownImageApi, "image"> &
	Record<KnownClassifierApi, "classifier">;

export function omittedApiType(api: string): ModelType | undefined {
	return Object.hasOwn(omitted, api) ? omitted[api as keyof typeof omitted] : undefined;
}
