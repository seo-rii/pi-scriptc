/**
 * The host side of the extension protocol `pi-ext-host/1` (see docs/plugins.md), shared by its two hosts:
 *
 *   src/ext-host/host.ts        Node. Loads any extension path with Pi's original loader (jiti).
 *   src/plugin-host/runtime.ts  scriptc. Runs the extension factories compiled into the same executable.
 *
 * This module owns the transport, the mirrored context, the reverse actions and the request handlers. A host supplies
 * a {@link HostPlatform} that turns a path into a {@link LoadedExtension}. Only protocol lines go to stdout: the
 * platform redirects everything else to stderr before any extension code runs.
 *
 * scriptc compiles this file for every plugin, so it keeps to the native subset (docs/scriptc-findings.md) and names
 * as few of Pi's types as it can: each one adds its whole declaration graph to the compilation.
 */

import type {
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionUIContext,
	ExtensionWidgetOptions,
} from "pi-src/coding-agent/src/core/extensions/types.ts";
import {
	type ActionParams,
	type BusDeliverParams,
	type BusDeliverResult,
	type CommandParams,
	type CompletionsParams,
	type CtxSnapshot,
	EXT_HOST_PROTOCOL,
	type ExtensionDescriptor,
	errorToWire,
	type HandlerParams,
	type HandlerResult,
	isRecord,
	type ImportParams,
	type ImportResult,
	type McpServerDescriptor,
	type ProviderRegistrationDescriptor,
	type SessionSnapshot,
	type ThemeSnapshot,
	type SourceInfoJson,
	type ToolDescriptor,
	type ToolParams,
	type WireError,
} from "pi-src/coding-agent/src/pi-scriptc/ext-host-protocol.ts";
import {
	normalizeCompletions,
	normalizeHandlerValue,
	normalizeToolResult,
} from "pi-src/coding-agent/src/pi-scriptc/ext-wire.ts";

// ============================================================================
// The host's side of the split
// ============================================================================

export type HandlerOutcome = { value: unknown; event?: unknown };

/** One event handler of an extension. The id is stable for as long as the handler stays registered. */
export interface HostHandler {
	id: number;
	event: string;
	/** Runs the handler on a JSON event. The outcome carries the event when the handler changed it. */
	run(event: unknown, signal: AbortSignal | undefined, ctx: ExtensionContext): Promise<HandlerOutcome>;
}

/** An extension whose factory has run. Descriptors are read again after every request, so they reflect late changes. */
export interface LoadedExtension {
	path: string;
	resolvedPath: string;
	sourceInfo: SourceInfoJson;
	providers: ProviderRegistrationDescriptor[];
	mcpServers: McpServerDescriptor[];
	handlers(): HostHandler[];
	tools(): ToolDescriptor[];
	commands(): ExtensionDescriptor["commands"];
	flags(): ExtensionDescriptor["flags"];
	unsupported(): string[];
	setFlag(name: string, value: boolean | string): void;
	/** Undefined when the extension has no such tool or command. */
	runTool(call: ToolCall): Promise<unknown> | undefined;
	runCommand(name: string, args: string, ctx: ExtensionCommandContext): Promise<void> | undefined;
	completeCommand(name: string, prefix: string): Promise<unknown> | undefined;
}

export interface ToolCall {
	name: string;
	toolCallId: string;
	params: unknown;
	signal: AbortSignal | undefined;
	onUpdate: (partial: unknown) => void;
	ctx: ExtensionToolContext;
}

/** `extension` when the factory ran. `noFactory` when the module exports none. Loading errors are thrown. */
export interface LoadOutcome {
	extension?: LoadedExtension;
	noFactory?: boolean;
}

export interface HostPlatform {
	/** Runs once per import. `ext` is the index actions, notifications and contexts of this extension carry. */
	load(params: ImportParams, ext: number): Promise<LoadOutcome>;
	/** ctx.ui.theme. `snapshot` keeps its identity until the worker's theme changes. */
	theme(snapshot: ThemeSnapshot | undefined): ExtensionUIContext["theme"];
	/** A live read-only view of {@link session}: an extension may hold it across calls. */
	sessionManager: ExtensionContext["sessionManager"];
	/** The mirror changed: anything derived from it is stale. */
	sessionChanged(): void;
}

let platform: HostPlatform | undefined;

function hostPlatform(): HostPlatform {
	if (!platform) throw new Error("The extension host has not started");
	return platform;
}

// ============================================================================
// stdout discipline
// ============================================================================

const protocolOut = process.stdout;
const rawStdoutWrite = protocolOut.write.bind(protocolOut) as (chunk: string, callback?: () => void) => boolean;
// Everything else that writes to stdout (console.log, process.stdout.write of extensions) goes to stderr.
protocolOut.write = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean => {
	const done = (typeof encoding === "function" ? encoding : callback) as (() => void) | undefined;
	if (typeof chunk === "string" && typeof encoding === "string") {
		return process.stderr.write(chunk, encoding as BufferEncoding, done);
	}
	return done ? process.stderr.write(chunk, done) : process.stderr.write(chunk);
}) as typeof protocolOut.write;

export function log(message: string): void {
	process.stderr.write(`[pi-ext-host] ${message}\n`);
}

let closed = false;

export function send(message: Record<string, unknown>): void {
	if (closed) return;
	let line: string;
	try {
		line = JSON.stringify(message);
	} catch (error) {
		const id = typeof message.id === "string" ? message.id : undefined;
		if (id === undefined) {
			log(`dropped unserializable notification: ${String(error)}`);
			return;
		}
		line = JSON.stringify({ id, error: { message: `Result is not JSON-serializable: ${String(error)}` } });
	}
	rawStdoutWrite(`${line}\n`);
}

function respond(id: string, result: unknown): void {
	send({ id, result: result === undefined ? null : result });
}

function respondError(id: string, error: unknown): void {
	send({ id, error: errorToWire(error) });
}

export function notify(kind: string, fields: Record<string, unknown>): void {
	send({ notify: kind, ...fields });
}

/** JSON copy of a value: functions and symbols dropped, AbortSignals and other class instances reduced to data. */
export function toJson(value: unknown): unknown {
	if (value === undefined) return null;
	const text = JSON.stringify(value, (_key, v: unknown) => {
		if (typeof AbortSignal !== "undefined" && v instanceof AbortSignal) return undefined;
		if (typeof v === "bigint") return v.toString();
		return v;
	});
	return text === undefined ? null : (JSON.parse(text) as unknown);
}

export function jsonText(value: unknown): string {
	try {
		return (
			JSON.stringify(value, (_key, v: unknown) =>
				typeof AbortSignal !== "undefined" && v instanceof AbortSignal ? undefined : v,
			) ?? ""
		);
	} catch {
		return "";
	}
}


// ============================================================================
// Reverse calls (host -> native actions)
// ============================================================================

let nextHostRequest = 1;
const pendingActions = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

export function callAction(
	name: string,
	args: unknown[],
	ext: number,
	call?: string,
	signal?: AbortSignal,
): Promise<unknown> {
	const id = `h${nextHostRequest++}`;
	// Trailing undefined arguments are left out, not sent: JSON turns an undefined array element into null, and the
	// native side checks an optional parameter (`opts?: {...}`) against its declared type, where null is not allowed.
	let count = args.length;
	while (count > 0 && args[count - 1] === undefined) count--;
	const params: ActionParams = { name, args: args.slice(0, count).map((arg) => toJson(arg)), ext };
	if (call !== undefined) params.call = call;
	return new Promise((resolve, reject) => {
		if (closed) {
			reject(new Error("Extension host is shutting down"));
			return;
		}
		if (signal) {
			// An AbortSignal cannot cross; its abort does, and the native side aborts the dialog or request.
			const onAbort = () => notify("action_cancel", { id });
			const settle = <T>(fn: (value: T) => void) => (value: T) => {
				signal.removeEventListener("abort", onAbort);
				fn(value);
			};
			pendingActions.set(id, { resolve: settle(resolve), reject: settle(reject) });
			send({ id, method: "action", params });
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			return;
		}
		pendingActions.set(id, { resolve, reject });
		send({ id, method: "action", params });
	});
}

/** Fire-and-forget action for Pi API methods that return void. Failures are logged, as Pi would surface them. */
export function fireAction(name: string, args: unknown[], ext: number, call?: string): void {
	callAction(name, args, ext, call).catch((error: unknown) => {
		log(`action ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
	});
}

function settleAction(id: string, result: unknown, error: WireError | undefined): void {
	const pending = pendingActions.get(id);
	if (!pending) return;
	pendingActions.delete(id);
	if (error) {
		const err = new Error(error.message);
		if (error.stack) err.stack = error.stack;
		pending.reject(err);
	} else {
		pending.resolve(result === null ? undefined : result);
	}
}

const unsupportedWarned = new Set<string>();

export function unsupported(what: string): void {
	if (unsupportedWarned.has(what)) return;
	unsupportedWarned.add(what);
	log(`${what} is not supported in the dynamic extension host`);
}


// ============================================================================
// Context state (merged CtxSnapshot) and session mirror
// ============================================================================

export interface HostState {
	cwd: string;
	mode: string;
	hasUI: boolean;
	model: unknown;
	scopedModels: unknown[];
	thinkingLevel: string | undefined;
	isIdle: boolean;
	isProjectTrusted: boolean;
	theme: ThemeSnapshot | undefined;
	hasPendingMessages: boolean;
	contextUsage: unknown;
	systemPrompt: string;
	sessionName: string | undefined;
	activeTools: string[];
	allTools: unknown[];
	commands: unknown[];
	settings: unknown;
	/** The native model catalog (ModelRegistry.getAll()) and the provider/id keys of getAvailable(). */
	models: unknown[];
	availableModels: Set<string>;
}

export const state: HostState = {
	cwd: process.cwd(),
	mode: "print",
	hasUI: false,
	model: undefined,
	scopedModels: [],
	thinkingLevel: undefined,
	isIdle: true,
	isProjectTrusted: true,
	theme: undefined,
	hasPendingMessages: false,
	contextUsage: undefined,
	systemPrompt: "",
	sessionName: undefined,
	activeTools: [],
	allTools: [],
	commands: [],
	settings: {},
	models: [],
	availableModels: new Set(),
};

/** The session as the worker sent it: header and entries are JSON. */
export interface SessionMirror {
	id: string;
	file: string | undefined;
	dir: string | undefined;
	cwd: string | undefined;
	leafId: string | null;
	header: unknown;
	entries: unknown[];
}

export const session: SessionMirror = {
	id: "",
	file: undefined,
	dir: undefined,
	cwd: undefined,
	leafId: null,
	header: undefined,
	entries: [],
};

function applySession(snapshot: SessionSnapshot): void {
	if (snapshot.from === 0 && (snapshot.header !== undefined || snapshot.id !== session.id)) {
		session.header = snapshot.header;
		session.entries = [];
	}
	if (snapshot.from > session.entries.length) {
		log(`session mirror out of sync (have ${session.entries.length} entries, got delta from ${snapshot.from})`);
	} else if (snapshot.from < session.entries.length) {
		session.entries.length = snapshot.from;
	}
	for (const entry of snapshot.entries) session.entries.push(entry);
	session.id = snapshot.id;
	session.file = snapshot.file;
	session.dir = snapshot.dir;
	session.cwd = snapshot.cwd;
	session.leafId = snapshot.leafId;
	hostPlatform().sessionChanged();
}

function applySnapshot(snapshot: CtxSnapshot | undefined, ext: number): void {
	if (!snapshot) return;
	if (snapshot.cwd !== undefined) state.cwd = snapshot.cwd;
	if (snapshot.mode !== undefined) state.mode = snapshot.mode;
	if (snapshot.hasUI !== undefined) state.hasUI = snapshot.hasUI;
	if (snapshot.model !== undefined) state.model = snapshot.model === null ? undefined : snapshot.model;
	if (snapshot.scopedModels !== undefined) state.scopedModels = snapshot.scopedModels;
	if (snapshot.thinkingLevel !== undefined) state.thinkingLevel = snapshot.thinkingLevel;
	if (snapshot.isIdle !== undefined) state.isIdle = snapshot.isIdle;
	if (snapshot.isProjectTrusted !== undefined) state.isProjectTrusted = snapshot.isProjectTrusted;
	if (snapshot.theme !== undefined) state.theme = snapshot.theme;
	if (snapshot.hasPendingMessages !== undefined) state.hasPendingMessages = snapshot.hasPendingMessages;
	if (snapshot.contextUsage !== undefined)
		state.contextUsage = snapshot.contextUsage === null ? undefined : snapshot.contextUsage;
	if (snapshot.systemPrompt !== undefined) state.systemPrompt = snapshot.systemPrompt;
	if (snapshot.sessionName !== undefined) state.sessionName = snapshot.sessionName || undefined;
	if (snapshot.activeTools !== undefined) state.activeTools = snapshot.activeTools;
	if (snapshot.allTools !== undefined) state.allTools = snapshot.allTools;
	if (snapshot.commands !== undefined) state.commands = snapshot.commands;
	if (snapshot.settings !== undefined) state.settings = snapshot.settings;
	if (snapshot.models !== undefined) state.models = snapshot.models;
	if (snapshot.availableModels !== undefined) state.availableModels = new Set(snapshot.availableModels);
	const extension = hostExtensions[ext]?.extension;
	if (snapshot.flags !== undefined && extension) {
		for (const name of Object.keys(snapshot.flags)) {
			const value = snapshot.flags[name];
			if (value !== undefined) extension.setFlag(name, value);
		}
	}
	if (snapshot.session !== undefined) applySession(snapshot.session);
}

// ============================================================================
// Contexts handed to handlers, tools and commands
// ============================================================================

function optionsSignal(options: unknown): AbortSignal | undefined {
	return isRecord(options) && options.signal instanceof AbortSignal ? options.signal : undefined;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function stripDialogOptions(options: unknown): unknown {
	if (!isRecord(options)) return undefined;
	const { signal: _signal, ...rest } = options;
	return rest;
}

function makeUI(ext: number, call: string | undefined): ExtensionUIContext {
	return {
		select: async (title, options, opts) =>
			optionalString(
				await callAction("ctx.ui.select", [title, options, stripDialogOptions(opts)], ext, call, optionsSignal(opts)),
			),
		confirm: async (title, message, opts) =>
			(await callAction("ctx.ui.confirm", [title, message, stripDialogOptions(opts)], ext, call, optionsSignal(opts))) === true,
		input: async (title, placeholder, opts) =>
			optionalString(
				await callAction("ctx.ui.input", [title, placeholder, stripDialogOptions(opts)], ext, call, optionsSignal(opts)),
			),
		editor: async (title, prefill) => optionalString(await callAction("ctx.ui.editor", [title, prefill], ext, call)),
		notify: (message, type) => fireAction("ctx.ui.notify", [message, type], ext, call),
		onTerminalInput: () => {
			unsupported("ctx.ui.onTerminalInput");
			return () => {};
		},
		setStatus: (key, text) => fireAction("ctx.ui.setStatus", [key, text], ext, call),
		setWorkingMessage: (message) => fireAction("ctx.ui.setWorkingMessage", [message], ext, call),
		setWorkingVisible: (visible) => fireAction("ctx.ui.setWorkingVisible", [visible], ext, call),
		setWorkingIndicator: (options) => fireAction("ctx.ui.setWorkingIndicator", [options], ext, call),
		setHiddenThinkingLabel: (label) => fireAction("ctx.ui.setHiddenThinkingLabel", [label], ext, call),
		setWidget: (key: string, content: unknown, options?: ExtensionWidgetOptions) => {
			if (typeof content === "function") {
				unsupported("ctx.ui.setWidget with a component factory");
				return;
			}
			fireAction("ctx.ui.setWidget", [key, content, options], ext, call);
		},
		setFooter: (factory) => {
			if (factory !== undefined) unsupported("ctx.ui.setFooter");
		},
		setHeader: (factory) => {
			if (factory !== undefined) unsupported("ctx.ui.setHeader");
		},
		setTitle: (title) => fireAction("ctx.ui.setTitle", [title], ext, call),
		custom: async <T>() => {
			unsupported("ctx.ui.custom");
			// As in Pi's print and RPC modes. A native caller whose T does not admit undefined gets an error.
			return undefined as T;
		},
		pasteToEditor: (text) => fireAction("ctx.ui.pasteToEditor", [text], ext, call),
		setEditorText: (text) => fireAction("ctx.ui.setEditorText", [text], ext, call),
		getEditorText: () => "",
		addAutocompleteProvider: () => unsupported("ctx.ui.addAutocompleteProvider"),
		setEditorComponent: (factory) => {
			if (factory !== undefined) unsupported("ctx.ui.setEditorComponent");
		},
		getEditorComponent: () => undefined,
		get theme() {
			return hostPlatform().theme(read(ext, "theme").theme);
		},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "Themes cannot be changed from the dynamic extension host" }),
		getToolsExpanded: () => false,
		setToolsExpanded: (expanded) => fireAction("ctx.ui.setToolsExpanded", [expanded], ext, call),
	};
}

function modelKey(model: unknown): string | undefined {
	return isRecord(model) && typeof model.provider === "string" && typeof model.id === "string"
		? `${model.provider}/${model.id}`
		: undefined;
}

/**
 * Messages passed to modelRegistry.complete() in the shape Pi's Context declares. Providers read only role and
 * content, so in-process a hand-built message without timestamp (or an assistant message without api/usage/...)
 * works; the native side checks the Context type, so the members Pi requires get the values Pi would give them.
 */
function completeContextForWire(model: unknown, context: unknown): unknown {
	const json = toJson(context);
	if (!isRecord(json) || !Array.isArray(json.messages)) return json;
	const now = Date.now();
	const api = isRecord(model) && typeof model.api === "string" ? model.api : "";
	const provider = isRecord(model) && typeof model.provider === "string" ? model.provider : "";
	const modelId = isRecord(model) && typeof model.id === "string" ? model.id : "";
	json.messages = json.messages.map((message: unknown) => {
		if (!isRecord(message)) return message;
		const out: Record<string, unknown> = { ...message };
		if (typeof out.timestamp !== "number") out.timestamp = now;
		if (out.role === "assistant") {
			if (typeof out.content === "string") out.content = [{ type: "text", text: out.content }];
			if (typeof out.api !== "string") out.api = api;
			if (typeof out.provider !== "string") out.provider = provider;
			if (typeof out.model !== "string") out.model = modelId;
			if (!isRecord(out.usage)) {
				out.usage = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				};
			}
			if (typeof out.stopReason !== "string") out.stopReason = "stop";
		} else if (out.role === "toolResult") {
			if (typeof out.isError !== "boolean") out.isError = false;
		}
		return out;
	});
	return json;
}

function makeModelRegistry(ext: number, call: string | undefined): ExtensionContext["modelRegistry"] {
	const sameModel = (provider: string, id: string, model: unknown) =>
		isRecord(model) && model.provider === provider && model.id === id;
	const registry = {
		find: (provider: string, id: string) => {
			for (const model of read(ext, "models").models) if (sameModel(provider, id, model)) return model;
			if (sameModel(provider, id, read(ext, "model").model)) return state.model;
			for (const scoped of read(ext, "scopedModels").scopedModels) {
				if (isRecord(scoped) && sameModel(provider, id, scoped.model)) return scoped.model;
			}
			return undefined;
		},
		getAll: () => read(ext, "models").models.slice(),
		getAvailable: () => read(ext, "models").models.filter((model) => state.availableModels.has(modelKey(model) ?? "")),
		hasConfiguredAuth: (model: unknown) => read(ext, "models").availableModels.has(modelKey(model) ?? ""),
		getError: () => undefined,
		complete: (model: unknown, context: unknown, options?: unknown) =>
			callAction(
				"modelRegistry.complete",
				[model, completeContextForWire(model, context), stripDialogOptions(options)],
				ext,
				call,
				optionsSignal(options),
			),
		getApiKeyAndHeaders: (model: unknown) => callAction("modelRegistry.getApiKeyAndHeaders", [model], ext, call),
		getApiKeyForProvider: (provider: string) => callAction("modelRegistry.getApiKeyForProvider", [provider], ext, call),
	};
	return registry as unknown as ExtensionContext["modelRegistry"];
}

export function makeContext(ext: number, call: string | undefined, signal: AbortSignal | undefined): ExtensionContext {
	const ui = makeUI(ext, call);
	const modelRegistry = makeModelRegistry(ext, call);
	return {
		ui,
		get mode() {
			return read(ext, "mode").mode as ExtensionContext["mode"];
		},
		get hasUI() {
			return read(ext, "hasUI").hasUI;
		},
		get cwd() {
			return read(ext, "cwd").cwd;
		},
		get sessionManager() {
			read(ext, "session");
			return hostPlatform().sessionManager;
		},
		modelRegistry,
		get model() {
			return read(ext, "model").model as ExtensionContext["model"];
		},
		get scopedModels() {
			return read(ext, "scopedModels").scopedModels as ExtensionContext["scopedModels"];
		},
		get thinkingLevel() {
			return read(ext, "thinkingLevel").thinkingLevel as ExtensionContext["thinkingLevel"];
		},
		isIdle: () => read(ext, "isIdle").isIdle,
		isProjectTrusted: () => read(ext, "isProjectTrusted").isProjectTrusted,
		signal,
		abort: () => fireAction("ctx.abort", [], ext, call),
		hasPendingMessages: () => read(ext, "hasPendingMessages").hasPendingMessages,
		shutdown: () => fireAction("ctx.shutdown", [], ext, call),
		getContextUsage: () => read(ext, "contextUsage").contextUsage as ReturnType<ExtensionContext["getContextUsage"]>,
		compact: (options?: { customInstructions?: string; onComplete?: unknown; onError?: unknown }) => {
			if (options?.onComplete || options?.onError) unsupported("ctx.compact callbacks");
			fireAction("ctx.compact", [options ? { customInstructions: options.customInstructions } : undefined], ext, call);
		},
		getSystemPrompt: () => read(ext, "systemPrompt").systemPrompt,
	};
}

// The members of ExtensionContext again, not a spread: a spread would freeze the live ones (model, cwd, mode). They are
// not added to the object makeContext returned either, because a compiled record cannot grow members.
function makeToolContext(ext: number, call: string, signal: AbortSignal | undefined): ExtensionToolContext {
	const base = makeContext(ext, call, signal);
	return {
		ui: base.ui,
		get mode() {
			return base.mode;
		},
		get hasUI() {
			return base.hasUI;
		},
		get cwd() {
			return base.cwd;
		},
		get sessionManager() {
			return base.sessionManager;
		},
		modelRegistry: base.modelRegistry,
		get model() {
			return base.model;
		},
		get scopedModels() {
			return base.scopedModels;
		},
		get thinkingLevel() {
			return base.thinkingLevel;
		},
		isIdle: base.isIdle,
		isProjectTrusted: base.isProjectTrusted,
		signal: base.signal,
		abort: base.abort,
		hasPendingMessages: base.hasPendingMessages,
		shutdown: base.shutdown,
		getContextUsage: base.getContextUsage,
		compact: base.compact,
		getSystemPrompt: base.getSystemPrompt,
		tools: [],
		executeTool: async (name, args, options) => {
			if (options?.onUpdate) unsupported("ctx.executeTool onUpdate");
			return (await callAction("ctx.executeTool", [name, args], ext, call)) as Awaited<
				ReturnType<ExtensionToolContext["executeTool"]>
			>;
		},
	};
}

function rejectCallbacks(what: string, options: unknown): unknown {
	if (!isRecord(options)) return options;
	for (const value of Object.values(options)) {
		if (typeof value === "function") {
			throw new Error(`${what} with callbacks (setup/withSession) is not supported in the dynamic extension host`);
		}
	}
	return options;
}

async function sessionAction(name: string, args: unknown[], ext: number, call: string): Promise<{ cancelled: boolean }> {
	const result = await callAction(name, args, ext, call);
	return { cancelled: isRecord(result) && result.cancelled === true };
}

function makeCommandContext(ext: number, call: string): ExtensionCommandContext {
	const base = makeContext(ext, call, undefined);
	return {
		ui: base.ui,
		get mode() {
			return base.mode;
		},
		get hasUI() {
			return base.hasUI;
		},
		get cwd() {
			return base.cwd;
		},
		get sessionManager() {
			return base.sessionManager;
		},
		modelRegistry: base.modelRegistry,
		get model() {
			return base.model;
		},
		get scopedModels() {
			return base.scopedModels;
		},
		get thinkingLevel() {
			return base.thinkingLevel;
		},
		isIdle: base.isIdle,
		isProjectTrusted: base.isProjectTrusted,
		signal: base.signal,
		abort: base.abort,
		hasPendingMessages: base.hasPendingMessages,
		shutdown: base.shutdown,
		getContextUsage: base.getContextUsage,
		compact: base.compact,
		getSystemPrompt: base.getSystemPrompt,
		getSystemPromptOptions: () => ({ cwd: base.cwd }),
		waitForIdle: async () => {
			await callAction("ctx.waitForIdle", [], ext, call);
		},
		newSession: async (options) => sessionAction("ctx.newSession", [rejectCallbacks("ctx.newSession", options)], ext, call),
		fork: async (entryId, options) => sessionAction("ctx.fork", [entryId, rejectCallbacks("ctx.fork", options)], ext, call),
		navigateTree: async (targetId, options) => sessionAction("ctx.navigateTree", [targetId, options], ext, call),
		switchSession: async (sessionPath, options) =>
			sessionAction("ctx.switchSession", [sessionPath, rejectCallbacks("ctx.switchSession", options)], ext, call),
		reload: async () => {
			await callAction("ctx.reload", [], ext, call);
		},
	};
}

// ============================================================================
// Imported extensions
// ============================================================================

type BusListener = (data: unknown) => unknown;

export interface BusError {
	extensionPath: string;
	event: string;
	error: string;
	stack?: string;
}

interface HostExtension {
	index: number;
	/** The CtxSnapshot fields its calls carry. Undefined: all. */
	context: string[] | undefined;
	/** Undefined while loading, and for an import that failed. */
	extension: LoadedExtension | undefined;
	listeners: Map<string, BusListener[]>;
	/** Errors pi.events listeners reported (reportBusError) while a bus_deliver runs. */
	collecting: BusError[] | undefined;
	lastDescriptorText: string;
}

const hostExtensions: HostExtension[] = [];

function getExtension(index: number): LoadedExtension {
	const extension = hostExtensions[index]?.extension;
	if (!extension) throw new Error(`Unknown extension index ${index}`);
	return extension;
}

/**
 * The mirrored context, for a read of `field` by one extension. A read that the extension's manifest does not list
 * throws: its calls do not carry the field, so the value here may be missing or stale.
 */
export function read(ext: number, field: keyof CtxSnapshot): typeof state {
	const context = hostExtensions[ext]?.context;
	if (context && !context.includes(field)) {
		throw new Error(`This plugin was built to run without "${field}" of the extension context. Build it with --full-context.`);
	}
	return state;
}

/** The part of Pi's EventBus an extension sees as `pi.events`. */
export interface HostEventBus {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

/**
 * The extension's `pi.events`. Emissions go to the native side, which emits them on the native event bus with the
 * extension's native `pi`; listeners subscribe here and on the native bus, which delivers back with `bus_deliver`.
 * So host and native extensions share one bus, the native one, and every listener sees each emission once.
 */
export function makeExtensionBus(ext: number): HostEventBus {
	return {
		emit(channel, data) {
			// No data member for undefined: JSON would carry null, and listeners (default parameters, `=== undefined`)
			// must see undefined, as in-process.
			notify("bus_emit", data === undefined ? { ext, channel } : { ext, channel, data: toJson(data) });
		},
		on(channel, handler) {
			const entry = hostExtensions[ext];
			if (!entry) return () => {};
			let list = entry.listeners.get(channel);
			if (!list) {
				list = [];
				entry.listeners.set(channel, list);
				notify("bus_subscribe", { ext, channel });
			}
			const listener: BusListener = handler;
			list.push(listener);
			return () => {
				const current = entry.listeners.get(channel);
				if (!current) return;
				const at = current.indexOf(listener);
				if (at >= 0) current.splice(at, 1);
			};
		},
	};
}

/** Where a pi.events listener's error goes: to the emitter while an emission is delivered, else to the log. */
export function reportBusError(ext: number, error: BusError): void {
	const collecting = hostExtensions[ext]?.collecting;
	if (collecting) collecting.push(error);
	else log(`${error.extensionPath} (${error.event}): ${error.error}`);
}

async function deliverBus(params: BusDeliverParams): Promise<BusDeliverResult> {
	const entry = hostExtensions[params.ext];
	if (!entry) return { errors: [] };
	const errors: BusError[] = [];
	const previous = entry.collecting;
	entry.collecting = errors;
	try {
		for (const listener of (entry.listeners.get(params.channel) ?? []).slice()) {
			// The platform wraps listeners so that throwing ones report through reportBusError.
			await listener(params.data);
		}
	} finally {
		entry.collecting = previous;
	}
	return { errors };
}

// ============================================================================
// Descriptors
// ============================================================================

let nextHandler = 1;

export function newHandlerId(): number {
	return nextHandler++;
}

function describeExtension(index: number, extension: LoadedExtension): ExtensionDescriptor {
	const handlers: ExtensionDescriptor["handlers"] = [];
	for (const handler of extension.handlers()) {
		const group = handlers.find((item) => item.event === handler.event);
		if (group) group.ids.push(handler.id);
		else handlers.push({ event: handler.event, ids: [handler.id] });
	}
	const descriptor: ExtensionDescriptor = {
		ext: index,
		path: extension.path,
		resolvedPath: extension.resolvedPath,
		sourceInfo: extension.sourceInfo,
		handlers,
		tools: extension.tools(),
		commands: extension.commands(),
		flags: extension.flags(),
		providers: extension.providers,
		mcpServers: extension.mcpServers,
		unsupported: extension.unsupported(),
	};
	return descriptor;
}

/** Tell the native side about extensions whose registrations changed after load (pi.on/registerTool at runtime). */
export function syncDescriptors(): void {
	const changed: ExtensionDescriptor[] = [];
	for (const entry of hostExtensions) {
		if (!entry.extension) continue;
		const descriptor = describeExtension(entry.index, entry.extension);
		const text = JSON.stringify(descriptor);
		if (entry.lastDescriptorText !== text) {
			entry.lastDescriptorText = text;
			changed.push(descriptor);
		}
	}
	if (changed.length > 0) notify("extensions_changed", { extensions: changed });
}

// ============================================================================
// Request handlers
// ============================================================================

const inflight = new Map<string, AbortController[]>();

function controllerFor(id: string, init: { aborted: boolean } | undefined): AbortController | undefined {
	if (!init) return undefined;
	const controller = new AbortController();
	const list = inflight.get(id) ?? [];
	list.push(controller);
	inflight.set(id, list);
	if (init.aborted) controller.abort();
	return controller;
}

async function doImport(params: ImportParams): Promise<ImportResult> {
	if (params.protocol !== EXT_HOST_PROTOCOL) {
		throw new Error(`Protocol mismatch: native speaks ${params.protocol}, host speaks ${EXT_HOST_PROTOCOL}`);
	}
	state.cwd = params.cwd;
	const index = hostExtensions.length;
	const entry: HostExtension = {
		index,
		context: params.context,
		extension: undefined,
		listeners: new Map(),
		collecting: undefined,
		lastDescriptorText: "",
	};
	hostExtensions.push(entry);
	let outcome: LoadOutcome;
	try {
		outcome = await hostPlatform().load(params, index);
	} catch (error) {
		entry.listeners.clear();
		return { kind: "error", ext: index, message: error instanceof Error ? error.message : String(error) };
	}
	const extension = outcome.extension;
	if (!extension) {
		entry.listeners.clear();
		return { kind: "no-factory", ext: index };
	}
	entry.extension = extension;
	const descriptor = describeExtension(index, extension);
	entry.lastDescriptorText = JSON.stringify(descriptor);
	syncDescriptors();
	return { kind: "ok", ext: index, extension: descriptor };
}

async function runHandler(id: string, params: HandlerParams): Promise<HandlerResult> {
	applySnapshot(params.ctx, params.ext);
	const extension = hostExtensions[params.ext]?.extension;
	const handler = extension?.handlers().find((item) => item.id === params.handler);
	if (!handler) {
		throw new Error(`Handler ${params.handler} of extension ${params.ext} is no longer registered`);
	}
	const signal = controllerFor(id, params.signal)?.signal;
	const eventSignal = controllerFor(id, params.eventSignal)?.signal;
	const outcome = await handler.run(params.payload, eventSignal, makeContext(params.ext, id, signal));
	const result: HandlerResult = { value: normalizeHandlerValue(params.event, toJson(outcome.value)) };
	if (outcome.event !== undefined) result.event = outcome.event;
	return result;
}

async function runTool(id: string, params: ToolParams): Promise<unknown> {
	applySnapshot(params.ctx, params.ext);
	const signal = controllerFor(id, params.signal)?.signal;
	const result = getExtension(params.ext).runTool({
		name: params.name,
		toolCallId: params.toolCallId,
		params: params.params,
		signal,
		onUpdate: (partial) => notify("tool_update", { id, partial: normalizeToolResult(toJson(partial)) }),
		ctx: makeToolContext(params.ext, id, signal),
	});
	if (!result) throw new Error(`Tool ${params.name} is not registered by extension ${params.ext}`);
	return normalizeToolResult(toJson(await result));
}

async function runCommand(id: string, params: CommandParams): Promise<null> {
	applySnapshot(params.ctx, params.ext);
	const result = getExtension(params.ext).runCommand(params.name, params.args, makeCommandContext(params.ext, id));
	if (!result) throw new Error(`Command ${params.name} is not registered by extension ${params.ext}`);
	await result;
	return null;
}

async function runCompletions(params: CompletionsParams): Promise<unknown> {
	const result = getExtension(params.ext).completeCommand(params.name, params.prefix);
	if (!result) throw new Error(`Command ${params.name} is not registered by extension ${params.ext}`);
	return normalizeCompletions(toJson(await result));
}

async function dispatchRequest(id: string, method: string, params: unknown): Promise<unknown> {
	switch (method) {
		case "import":
			return doImport(params as ImportParams);
		case "handler":
			return runHandler(id, params as HandlerParams);
		case "tool":
			return runTool(id, params as ToolParams);
		case "command":
			return runCommand(id, params as CommandParams);
		case "completions":
			return runCompletions(params as CompletionsParams);
		case "bus_deliver":
			return deliverBus(params as BusDeliverParams);
		case "ping":
			return { protocol: EXT_HOST_PROTOCOL, pid: process.pid };
		default:
			throw new Error(`Unknown method: ${method}`);
	}
}

function handleRequest(id: string, method: string, params: unknown): void {
	if (method === "shutdown") {
		respond(id, null);
		shutdown(0);
		return;
	}
	dispatchRequest(id, method, params).then(
		(result) => {
			if (method !== "import") syncDescriptors();
			inflight.delete(id);
			respond(id, result);
		},
		(error: unknown) => {
			syncDescriptors();
			inflight.delete(id);
			respondError(id, error);
		},
	);
}

function handleNotify(message: Record<string, unknown>): void {
	switch (message.notify) {
		case "cancel": {
			const id = typeof message.id === "string" ? message.id : "";
			for (const controller of inflight.get(id) ?? []) controller.abort();
			return;
		}
		default:
			log(`ignored notification ${String(message.notify)}`);
	}
}

function handleLine(line: string): void {
	if (line.trim() === "") return;
	let message: unknown;
	try {
		message = JSON.parse(line);
	} catch {
		log(`ignored non-JSON input line: ${line.slice(0, 200)}`);
		return;
	}
	if (!isRecord(message)) return;
	if (typeof message.notify === "string") {
		handleNotify(message);
		return;
	}
	if (typeof message.id !== "string") return;
	if (typeof message.method === "string") {
		handleRequest(message.id, message.method, message.params);
		return;
	}
	const error = isRecord(message.error) ? (message.error as unknown as WireError) : undefined;
	settleAction(message.id, message.result, error);
}

// ============================================================================
// Lifecycle
// ============================================================================

function shutdown(code: number): void {
	if (closed) return;
	for (const controllers of inflight.values()) for (const controller of controllers) controller.abort();
	inflight.clear();
	for (const pending of pendingActions.values()) pending.reject(new Error("Extension host is shutting down"));
	pendingActions.clear();
	closed = true;
	process.stdin.off("data", onInput);
	process.stdin.off("end", onInputEnd);
	process.stdin.pause();
	// Extensions may hold timers, watchers or child processes open; the host exits once stdout is flushed.
	rawStdoutWrite("", () => process.exit(code));
	setTimeout(() => process.exit(code), 200).unref();
}

let inputBuffer = "";

function onInput(chunk: string): void {
	inputBuffer += chunk;
	let newline = inputBuffer.indexOf("\n");
	while (newline >= 0) {
		const line = inputBuffer.slice(0, newline);
		inputBuffer = inputBuffer.slice(newline + 1);
		handleLine(line);
		newline = inputBuffer.indexOf("\n");
	}
}

function onInputEnd(): void {
	shutdown(0);
}

/** Serve the protocol on stdin and stdout until EOF or `shutdown`. */
export function startHost(host: HostPlatform): void {
	platform = host;
	// The native side went away: nothing can be reported any more.
	protocolOut.on("error", () => process.exit(0));
	process.on("uncaughtException", (error: Error) => log(`uncaught exception: ${error.stack ?? error.message}`));
	process.on("unhandledRejection", (reason: unknown) =>
		log(`unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`),
	);
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", onInput);
	process.stdin.on("end", onInputEnd);
}
