/**
 * Interfaces that stand in for four classes of Pi in the extension types of a separately compiled plugin
 * (core/extensions/plugin-types.ts, generated from Pi's types.ts by scripts/plugin-types.mjs).
 *
 * A plugin gets its session, models and theme from the native plugin host (src/plugin-host), which has none of these
 * class instances: the session lives in the worker process. An object literal can never be an instance of a compiled
 * class, so the declared types here are interfaces with just the members the host provides. Using another member is a
 * type error when the plugin is compiled. src/ext-host/plugin-api.check.ts checks that Pi's classes satisfy them.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, CacheRetention, Context, Model } from "@earendil-works/pi-ai";
import type { ThemeBg, ThemeColor } from "../modes/interactive/theme/theme-tokens.ts";
import type { SessionEntry, SessionHeader, SessionTreeNode } from "../core/session-manager.ts";

export type { ThemeBg, ThemeColor };

/** Pi's Theme without its color tables. The host has no terminal, so every style leaves the text unchanged. */
export interface Theme {
	readonly name?: string;
	fg(color: ThemeColor, text: string): string;
	bg(color: ThemeBg, text: string): string;
	bold(text: string): string;
	italic(text: string): string;
	underline(text: string): string;
	inverse(text: string): string;
	strikethrough(text: string): string;
}

export type RequestAuth =
	| { ok: true; apiKey?: string; headers?: Record<string, string | null>; baseUrl?: string; env?: Record<string, string> }
	| { ok: false; error: string };

/** The request options that reach the worker: plain values and the abort signal. */
export interface CompleteOptions {
	signal?: AbortSignal;
	maxTokens?: number;
	temperature?: number;
	apiKey?: string;
	headers?: Record<string, string>;
	reasoning?: ThinkingLevel;
	/** The reasoning option of OpenAI's own request types. */
	reasoningEffort?: string;
	cacheRetention?: CacheRetention;
	sessionId?: string;
	metadata?: Record<string, unknown>;
}

export interface ModelRegistry {
	getError(): string | undefined;
	getAll(): Model<Api>[];
	getAvailable(): Model<Api>[];
	find(provider: string, modelId: string): Model<Api> | undefined;
	hasConfiguredAuth(model: Model<Api>): boolean;
	getApiKeyAndHeaders(model: Model<Api>): Promise<RequestAuth>;
	getApiKeyForProvider(provider: string): Promise<string | undefined>;
	complete(model: Model<Api>, context: Context, options?: CompleteOptions): Promise<AssistantMessage>;
}

export interface ReadonlySessionManager {
	getCwd(): string;
	getSessionDir(): string;
	getSessionId(): string;
	getSessionFile(): string | undefined;
	getLeafId(): string | null;
	getLeafEntry(): SessionEntry | undefined;
	getEntry(id: string): SessionEntry | undefined;
	getLabel(id: string): string | undefined;
	getBranch(fromId?: string): SessionEntry[];
	buildContextEntries(): SessionEntry[];
	getHeader(): SessionHeader | null;
	getEntries(): SessionEntry[];
	getTree(): SessionTreeNode[];
	getSessionName(): string | undefined;
}

/** What newSession's `setup` callback gets. It would run in the worker, and the plugin host rejects it. */
export type SessionManager = unknown;
