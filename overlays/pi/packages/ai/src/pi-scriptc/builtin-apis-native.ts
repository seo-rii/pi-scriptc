/**
 * pi-scriptc native profile: stands in for api/builtin-apis.ts (patch 0015).
 *
 * The profile compiles in one API, OpenAI-compatible chat completions, and registers it directly: the upstream list
 * loads each implementation lazily through a runtime-computed dynamic import, which a native build cannot bound,
 * and every other API (Anthropic, Google, Bedrock, Codex WebSocket, ...) is outside the profile.
 */
import { stream, streamSimple } from "../api/openai-completions.ts";
import type { Api, ProviderStreams } from "../types.ts";

export const BUILTIN_APIS: [Api, ProviderStreams][] = [["openai-completions", { stream, streamSimple }]];
