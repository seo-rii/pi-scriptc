// Statically register the pinned Pi stream implementations. Upstream uses
// computed dynamic imports, which a native build cannot resolve (patch 0015).
import * as anthropic from "../api/anthropic-messages.ts";
import * as chat from "../api/openai-completions.ts";
import * as responses from "../api/openai-responses.ts";
import type { Api, ProviderStreams } from "../types.ts";

export const BUILTIN_APIS: [Api, ProviderStreams][] = [
	["openai-completions", { stream: chat.stream, streamSimple: chat.streamSimple }],
	["openai-responses", { stream: responses.stream, streamSimple: responses.streamSimple }],
	["anthropic-messages", { stream: anthropic.stream, streamSimple: anthropic.streamSimple }],
];
