/**
 * Wire types of the dynamic extension host protocol (`pi-ext-host/1`), shared by the Node-side host
 * (src/ext-host/host.ts) and the native-side sidecar client (pi-scriptc/ext-sidecar.ts, which stands in for jiti
 * in the native build).
 *
 * Transport: one JSON object per LF-terminated line on the host's stdin (native -> host) and stdout
 * (host -> native). See docs/plugins.md for the message flow.
 *
 * This module is compiled by scriptc into the native executable, so it stays in the restricted style:
 * plain interfaces, `unknown` plus narrowing, no reflection.
 */

export const EXT_HOST_PROTOCOL = "pi-ext-host/1";

// ============================================================================
// Envelopes
// ============================================================================

/** A request. Ids are unique per sender: `n<k>` from the native process, `h<k>` from the host. */
export interface WireRequest {
	id: string;
	method: string;
	params?: unknown;
}

export interface WireError {
	message: string;
	stack?: string;
}

/** The answer to a request: exactly one of `result` and `error` is set. */
export interface WireResponse {
	id: string;
	result?: unknown;
	error?: WireError;
}

/** A one-way message. `id` names the request it belongs to, when it belongs to one. */
export interface WireNotify {
	notify: string;
	id?: string;
	[key: string]: unknown;
}

export type WireMessage = WireRequest | WireResponse | WireNotify;

// ============================================================================
// Descriptors (host -> native, JSON-safe parts of an Extension)
// ============================================================================

export interface SourceInfoJson {
	path: string;
	source: string;
	scope: string;
	origin: string;
	baseDir?: string;
	changelogPath?: string;
}

export interface HandlerGroupDescriptor {
	event: string;
	/** Host-side handler ids, in registration order. */
	ids: number[];
}

export interface ToolDescriptor {
	name: string;
	label: string;
	description: string;
	parameters: unknown;
	promptSnippet?: string;
	promptGuidelines?: string[];
	executionMode?: string;
	exposure?: string;
	namespace?: unknown;
	annotations?: unknown;
	defaultActive?: boolean;
	outputSchema?: unknown;
	renderShell?: string;
	constrainedSampling?: unknown;
}

export interface CommandDescriptor {
	name: string;
	description?: string;
	hasCompletions: boolean;
}

export interface FlagDescriptor {
	name: string;
	description?: string;
	type: string;
	default?: boolean | string;
}

export interface ProviderRegistrationDescriptor {
	name: string;
	/** ProviderConfig without its function-valued fields. */
	config: unknown;
}

export interface McpServerDescriptor {
	name: string;
	config: unknown;
}

export interface ExtensionDescriptor {
	/** Host-side extension index; requests name the extension with it. */
	ext: number;
	path: string;
	resolvedPath: string;
	sourceInfo: SourceInfoJson;
	handlers: HandlerGroupDescriptor[];
	tools: ToolDescriptor[];
	commands: CommandDescriptor[];
	flags: FlagDescriptor[];
	/** Registrations made while loading that the native runtime must apply (providers, MCP servers). */
	providers: ProviderRegistrationDescriptor[];
	mcpServers: McpServerDescriptor[];
	/** Registrations that do not cross the process boundary (renderers, shortcuts, ...), for diagnostics. */
	unsupported: string[];
}

// ============================================================================
// Context snapshot (native -> host, with every handler/tool/command call)
// ============================================================================

/**
 * Incremental session mirror. `from` is the index of the first entry in `entries`; `from === 0` with a
 * `header` resets the host's copy (new session, switch, fork). The host rebuilds a read-only
 * SessionManager from header + entries and moves its leaf to `leafId`.
 */
export interface SessionSnapshot {
	id: string;
	file?: string;
	dir?: string;
	cwd?: string;
	leafId: string | null;
	header?: unknown;
	from: number;
	entries: unknown[];
}

/**
 * The synchronous context values a handler may read. Every field except `session` is optional: the
 * native side sends a field only when it changed since it last sent it, and the host merges.
 */
export interface CtxSnapshot {
	cwd?: string;
	mode?: string;
	hasUI?: boolean;
	model?: unknown;
	scopedModels?: unknown[];
	thinkingLevel?: string;
	isIdle?: boolean;
	isProjectTrusted?: boolean;
	hasPendingMessages?: boolean;
	contextUsage?: unknown;
	systemPrompt?: string;
	sessionName?: string;
	activeTools?: string[];
	allTools?: unknown[];
	commands?: unknown[];
	settings?: unknown;
	/** ModelRegistry.getAll(), sent when the catalog changes (see SidecarConnection.modelCatalog). */
	models?: unknown[];
	/** provider/id of each model in ModelRegistry.getAvailable() (models with configured auth). */
	availableModels?: string[];
	flags?: Record<string, boolean | string>;
	session?: SessionSnapshot;
	/** ctx.ui.theme, sent when it changes (see SidecarConnection.themeSnapshot). */
	theme?: ThemeSnapshot;
}

export interface ThemeSnapshot {
	name?: string;
	/**
	 * What the theme makes of `\0` for each of its tokens and for bold, italic, underline, inverse and strikethrough.
	 * Only for a native host: the Node host loads the theme by name.
	 */
	styles?: Record<string, string>;
}

// ============================================================================
// Request params
// ============================================================================

/** Load one extension module in the host and run its factory there (what `jiti.import()` + factory is in-process). */
export interface ImportParams {
	protocol: string;
	/** The loader's cwd for this extension (pi.exec's default cwd). */
	cwd: string;
	/** Absolute, canonical path, as Pi's loader passes it to jiti. */
	path: string;
	/** Initial flag values. */
	flags: Record<string, boolean | string>;
	/**
	 * The CtxSnapshot fields the extension reads, from its manifest. Its calls carry no others, so the host refuses to
	 * read them. Absent: all.
	 */
	context?: string[];
}

/**
 * `ok`: the factory ran; `extension` describes what it registered. `no-factory`: the module has no default-exported
 * function (Pi's loader reports that itself). `error`: importing or running the factory threw `message`.
 * `ext` is the host index the attempt used; notifications sent during the attempt (bus_subscribe, bus_emit) carry it.
 */
export interface ImportResult {
	kind: string;
	ext: number;
	extension?: ExtensionDescriptor;
	message?: string;
}

export interface HandlerParams {
	ext: number;
	handler: number;
	event: string;
	payload: unknown;
	ctx: CtxSnapshot;
	/** The handler's ctx.signal exists (and whether it is already aborted). Abort later with `cancel`. */
	signal?: { aborted: boolean };
	/** The event carries an AbortSignal in `event.signal` (session_before_compact, session_before_tree). */
	eventSignal?: { aborted: boolean };
}

export interface HandlerResult {
	/** The handler's return value (JSON copy), or null for undefined. */
	value: unknown;
	/** Present when the handler mutated the event in place (e.g. `event.input` in tool_call). */
	event?: unknown;
}

export interface ToolParams {
	ext: number;
	name: string;
	toolCallId: string;
	params: unknown;
	ctx: CtxSnapshot;
	signal?: { aborted: boolean };
}

export interface CommandParams {
	ext: number;
	name: string;
	args: string;
	ctx: CtxSnapshot;
}

export interface CompletionsParams {
	ext: number;
	name: string;
	prefix: string;
}

/**
 * Reverse call (host -> native). `ext` is the host extension whose `pi` issued it (pi.* actions run on the native
 * `pi` of that extension); `call` is the native request id whose ctx issued it, for ctx.* actions.
 */
export interface ActionParams {
	name: string;
	args: unknown[];
	ext: number;
	call?: string;
}

/** Deliver a native pi.events emission to one host extension's listeners (native -> host request). */
export interface BusDeliverParams {
	ext: number;
	channel: string;
	data: unknown;
}

/** Errors that host-side listeners reported while a bus_deliver ran. */
export interface BusDeliverResult {
	errors: Array<{ extensionPath: string; event: string; error: string; stack?: string }>;
}

// ============================================================================
// Helpers shared by both sides
// ============================================================================

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorToWire(error: unknown): WireError {
	if (error instanceof Error) {
		const wire: WireError = { message: error.message };
		if (typeof error.stack === "string") wire.stack = error.stack;
		return wire;
	}
	return { message: String(error) };
}

export function readString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" ? value : undefined;
}

export function readArray(record: Record<string, unknown>, key: string): unknown[] {
	const value = record[key];
	return Array.isArray(value) ? value : [];
}
