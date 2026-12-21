/**
 * pi-ext-host: the Node-side dynamic extension host (protocol `pi-ext-host/1`, see docs/plugins.md).
 *
 * The native pi executable has no jiti: its `createJiti` (overlay pi-scriptc/ext-sidecar.ts) spawns
 * `node pi-ext-host.mjs` once and asks it to `import` each extension path. The host loads that path with
 * Pi's ORIGINAL `loadExtensions` (real jiti + virtual modules), one runtime per extension, keeps the loaded
 * `Extension`, and runs its handlers, tools and commands on request. The native factory mirrors the
 * registrations into the real `pi` of Pi's own loader; the extension's Pi API actions (pi.sendMessage,
 * ctx.ui.notify, ...) come back as reverse `action` requests that run on that `pi` or on the calling ctx.
 *
 * Only protocol lines go to stdout: console output and process.stdout writes of extensions are
 * redirected to stderr before any extension code runs.
 *
 * This file runs under Node only (it is never compiled by scriptc), so it may use the full language.
 */

import type { EventBus } from "pi-src/coding-agent/src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensions } from "pi-src/coding-agent/src/core/extensions/loader.ts";
import type {
	Extension,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionError,
	ExtensionRuntime,
	ExtensionToolContext,
	ExtensionUIContext,
	ProviderConfig,
	RegisteredCommand,
	ToolDefinition,
} from "pi-src/coding-agent/src/core/extensions/types.ts";
import type { ModelRegistry } from "pi-src/coding-agent/src/core/model-registry.ts";
import type { FileEntry, SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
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
	type ToolDescriptor,
	type ToolParams,
	type WireError,
} from "pi-src/coding-agent/src/pi-scriptc/ext-host-protocol.ts";
import {
	normalizeCompletions,
	normalizeHandlerValue,
	normalizeToolResult,
	stringOr,
} from "pi-src/coding-agent/src/pi-scriptc/ext-wire.ts";

// ============================================================================
// stdout discipline
// ============================================================================

const protocolOut = process.stdout;
const rawStdoutWrite = protocolOut.write.bind(protocolOut) as (chunk: string, callback?: () => void) => boolean;
// Everything else that writes to stdout (console.log, process.stdout.write of extensions) goes to stderr.
protocolOut.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) =>
	(process.stderr.write as (...args: unknown[]) => boolean)(chunk, encoding, callback)) as typeof protocolOut.write;

function log(message: string): void {
	process.stderr.write(`[pi-ext-host] ${message}\n`);
}

let closed = false;

function send(message: Record<string, unknown>): void {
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

function notify(kind: string, fields: Record<string, unknown>): void {
	send({ notify: kind, ...fields });
}

/** JSON copy of a value: functions and symbols dropped, AbortSignals and other class instances reduced to data. */
function toJson(value: unknown): unknown {
	if (value === undefined) return null;
	const text = JSON.stringify(value, (_key, v: unknown) => {
		if (typeof AbortSignal !== "undefined" && v instanceof AbortSignal) return undefined;
		if (typeof v === "bigint") return v.toString();
		return v;
	});
	return text === undefined ? null : (JSON.parse(text) as unknown);
}

function jsonText(value: unknown): string {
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

function callAction(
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
function fireAction(name: string, args: unknown[], ext: number, call?: string): void {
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

function unsupported(what: string): void {
	if (unsupportedWarned.has(what)) return;
	unsupportedWarned.add(what);
	log(`${what} is not supported in the dynamic extension host`);
}

// ============================================================================
// Context state (merged CtxSnapshot) and session mirror
// ============================================================================

interface HostState {
	cwd: string;
	mode: string;
	hasUI: boolean;
	model: unknown;
	scopedModels: unknown[];
	thinkingLevel: string | undefined;
	isIdle: boolean;
	isProjectTrusted: boolean;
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

const state: HostState = {
	cwd: process.cwd(),
	mode: "print",
	hasUI: false,
	model: undefined,
	scopedModels: [],
	thinkingLevel: undefined,
	isIdle: true,
	isProjectTrusted: true,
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

interface SessionMirror {
	id: string;
	file: string | undefined;
	dir: string | undefined;
	cwd: string | undefined;
	leafId: string | null;
	header: unknown;
	entries: unknown[];
	manager: SessionManager | undefined;
}

const session: SessionMirror = {
	id: "",
	file: undefined,
	dir: undefined,
	cwd: undefined,
	leafId: null,
	header: undefined,
	entries: [],
	manager: undefined,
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
	if (snapshot.entries.length > 0 || snapshot.from < session.entries.length) session.manager = undefined;
	for (const entry of snapshot.entries) session.entries.push(entry);
	if (snapshot.id !== session.id || snapshot.leafId !== session.leafId) session.manager = undefined;
	session.id = snapshot.id;
	session.file = snapshot.file;
	session.dir = snapshot.dir;
	session.cwd = snapshot.cwd;
	session.leafId = snapshot.leafId;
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
	const runtime = hostExtensions[ext]?.runtime;
	if (snapshot.flags !== undefined && runtime) {
		for (const [name, value] of Object.entries(snapshot.flags)) runtime.flagValues.set(name, value);
	}
	if (snapshot.session !== undefined) applySession(snapshot.session);
}

function mirrorManager(): SessionManager {
	if (session.manager) return session.manager;
	// Both session and theme access are synchronous. esbuild keeps these literal requires
	// in the host file, but only initializes the corresponding modules on first access.
	const { SessionManager } = require("pi-src/coding-agent/src/core/session-manager.ts") as
		typeof import("pi-src/coding-agent/src/core/session-manager.ts");
	const fileEntries = (session.header === undefined ? session.entries : [session.header, ...session.entries]) as FileEntry[];
	const manager = SessionManager.inMemory(session.cwd ?? state.cwd, undefined, fileEntries);
	if (session.leafId === null) {
		if (manager.getLeafId() !== null) manager.resetLeaf();
	} else if (manager.getLeafId() !== session.leafId && manager.getEntry(session.leafId)) {
		manager.branch(session.leafId);
	}
	session.manager = manager;
	return manager;
}

/** Read-only view of the native session (ReadonlySessionManager plus a few harmless extras). */
const sessionView = {
	getCwd: () => session.cwd ?? state.cwd,
	getSessionDir: () => session.dir ?? "",
	getSessionId: () => session.id || mirrorManager().getSessionId(),
	getSessionFile: () => session.file,
	getLeafId: () => mirrorManager().getLeafId(),
	getLeafEntry: () => mirrorManager().getLeafEntry(),
	getEntry: (id: string) => mirrorManager().getEntry(id),
	getChildren: (parentId: string) => mirrorManager().getChildren(parentId),
	getLabel: (id: string) => mirrorManager().getLabel(id),
	getBranch: (fromId?: string) => mirrorManager().getBranch(fromId),
	buildContextEntries: () => mirrorManager().buildContextEntries(),
	buildSessionProjection: () => mirrorManager().buildSessionProjection(),
	buildSessionContext: () => mirrorManager().buildSessionContext(),
	getHeader: () => mirrorManager().getHeader(),
	getEntries: () => mirrorManager().getEntries(),
	getEntryCount: () => mirrorManager().getEntryCount(),
	getTree: () => mirrorManager().getTree(),
	getSessionName: () => mirrorManager().getSessionName(),
};

// ============================================================================
// Contexts handed to handlers, tools and commands
// ============================================================================

function optionsSignal(options: unknown): AbortSignal | undefined {
	return isRecord(options) && options.signal instanceof AbortSignal ? options.signal : undefined;
}

function stripDialogOptions(options: unknown): unknown {
	if (!isRecord(options)) return undefined;
	const { signal: _signal, ...rest } = options;
	return rest;
}

function makeUI(ext: number, call: string | undefined): ExtensionUIContext {
	const ui = {
		select: (title: string, options: string[], opts?: unknown) =>
			callAction("ctx.ui.select", [title, options, stripDialogOptions(opts)], ext, call, optionsSignal(opts)),
		confirm: async (title: string, message: string, opts?: unknown) =>
			(await callAction("ctx.ui.confirm", [title, message, stripDialogOptions(opts)], ext, call, optionsSignal(opts))) === true,
		input: (title: string, placeholder?: string, opts?: unknown) =>
			callAction("ctx.ui.input", [title, placeholder, stripDialogOptions(opts)], ext, call, optionsSignal(opts)),
		editor: (title: string, prefill?: string) => callAction("ctx.ui.editor", [title, prefill], ext, call),
		notify: (message: string, type?: string) => fireAction("ctx.ui.notify", [message, type], ext, call),
		onTerminalInput: () => {
			unsupported("ctx.ui.onTerminalInput");
			return () => {};
		},
		setStatus: (key: string, text: string | undefined) => fireAction("ctx.ui.setStatus", [key, text], ext, call),
		setWorkingMessage: (message?: string) => fireAction("ctx.ui.setWorkingMessage", [message], ext, call),
		setWorkingVisible: (visible: boolean) => fireAction("ctx.ui.setWorkingVisible", [visible], ext, call),
		setWorkingIndicator: (options?: unknown) => fireAction("ctx.ui.setWorkingIndicator", [options], ext, call),
		setHiddenThinkingLabel: (label?: string) => fireAction("ctx.ui.setHiddenThinkingLabel", [label], ext, call),
		setWidget: (key: string, content: unknown, options?: unknown) => {
			if (typeof content === "function") {
				unsupported("ctx.ui.setWidget with a component factory");
				return;
			}
			fireAction("ctx.ui.setWidget", [key, content, options], ext, call);
		},
		setFooter: (factory: unknown) => {
			if (factory !== undefined) unsupported("ctx.ui.setFooter");
		},
		setHeader: (factory: unknown) => {
			if (factory !== undefined) unsupported("ctx.ui.setHeader");
		},
		setTitle: (title: string) => fireAction("ctx.ui.setTitle", [title], ext, call),
		custom: async () => {
			unsupported("ctx.ui.custom");
			return undefined;
		},
		pasteToEditor: (text: string) => fireAction("ctx.ui.pasteToEditor", [text], ext, call),
		setEditorText: (text: string) => fireAction("ctx.ui.setEditorText", [text], ext, call),
		getEditorText: () => "",
		addAutocompleteProvider: () => unsupported("ctx.ui.addAutocompleteProvider"),
		setEditorComponent: (factory: unknown) => {
			if (factory !== undefined) unsupported("ctx.ui.setEditorComponent");
		},
		getEditorComponent: () => undefined,
		get theme() {
			const { theme } = require("pi-src/coding-agent/src/modes/interactive/theme/theme.ts") as
				typeof import("pi-src/coding-agent/src/modes/interactive/theme/theme.ts");
			return theme;
		},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "Themes cannot be changed from the dynamic extension host" }),
		getToolsExpanded: () => false,
		setToolsExpanded: (expanded: boolean) => fireAction("ctx.ui.setToolsExpanded", [expanded], ext, call),
	};
	return ui as unknown as ExtensionUIContext;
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

function makeModelRegistry(ext: number, call: string | undefined): ModelRegistry {
	const sameModel = (provider: string, id: string, model: unknown) =>
		isRecord(model) && model.provider === provider && model.id === id;
	const registry = {
		find: (provider: string, id: string) => {
			for (const model of state.models) if (sameModel(provider, id, model)) return model;
			if (sameModel(provider, id, state.model)) return state.model;
			for (const scoped of state.scopedModels) {
				if (isRecord(scoped) && sameModel(provider, id, scoped.model)) return scoped.model;
			}
			return undefined;
		},
		getAll: () => state.models.slice(),
		getAvailable: () => state.models.filter((model) => state.availableModels.has(modelKey(model) ?? "")),
		hasConfiguredAuth: (model: unknown) => state.availableModels.has(modelKey(model) ?? ""),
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
	return registry as unknown as ModelRegistry;
}

function makeContext(ext: number, call: string | undefined, signal: AbortSignal | undefined): ExtensionContext {
	const ui = makeUI(ext, call);
	const modelRegistry = makeModelRegistry(ext, call);
	return {
		ui,
		get mode() {
			return state.mode as ExtensionContext["mode"];
		},
		get hasUI() {
			return state.hasUI;
		},
		get cwd() {
			return state.cwd;
		},
		sessionManager: sessionView as unknown as ExtensionContext["sessionManager"],
		modelRegistry,
		get model() {
			return state.model as ExtensionContext["model"];
		},
		get scopedModels() {
			return state.scopedModels as ExtensionContext["scopedModels"];
		},
		get thinkingLevel() {
			return state.thinkingLevel as ExtensionContext["thinkingLevel"];
		},
		isIdle: () => state.isIdle,
		isProjectTrusted: () => state.isProjectTrusted,
		signal,
		abort: () => fireAction("ctx.abort", [], ext, call),
		hasPendingMessages: () => state.hasPendingMessages,
		shutdown: () => fireAction("ctx.shutdown", [], ext, call),
		getContextUsage: () => state.contextUsage as ReturnType<ExtensionContext["getContextUsage"]>,
		compact: (options?: { customInstructions?: string; onComplete?: unknown; onError?: unknown }) => {
			if (options?.onComplete || options?.onError) unsupported("ctx.compact callbacks");
			fireAction("ctx.compact", [options ? { customInstructions: options.customInstructions } : undefined], ext, call);
		},
		getSystemPrompt: () => state.systemPrompt,
	};
}

function makeToolContext(ext: number, call: string, signal: AbortSignal | undefined): ExtensionToolContext {
	const ctx = makeContext(ext, call, signal) as ExtensionToolContext & { tools: readonly unknown[] };
	(ctx as { tools: readonly unknown[] }).tools = [];
	ctx.executeTool = async (name: string, args: unknown, options?: { onUpdate?: unknown }) => {
		if (options?.onUpdate) unsupported("ctx.executeTool onUpdate");
		return (await callAction("ctx.executeTool", [name, args], ext, call)) as Awaited<
			ReturnType<ExtensionToolContext["executeTool"]>
		>;
	};
	return ctx;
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

function makeCommandContext(ext: number, call: string): ExtensionCommandContext {
	const ctx = makeContext(ext, call, undefined) as ExtensionCommandContext;
	ctx.getSystemPromptOptions = () => ({ cwd: state.cwd });
	ctx.waitForIdle = async () => {
		await callAction("ctx.waitForIdle", [], ext, call);
	};
	ctx.newSession = async (options) =>
		(await callAction("ctx.newSession", [rejectCallbacks("ctx.newSession", options)], ext, call)) as {
			cancelled: boolean;
		};
	ctx.fork = async (entryId, options) =>
		(await callAction("ctx.fork", [entryId, rejectCallbacks("ctx.fork", options)], ext, call)) as { cancelled: boolean };
	ctx.navigateTree = async (targetId, options) =>
		(await callAction("ctx.navigateTree", [targetId, options], ext, call)) as { cancelled: boolean };
	ctx.switchSession = async (sessionPath, options) =>
		(await callAction("ctx.switchSession", [sessionPath, rejectCallbacks("ctx.switchSession", options)], ext, call)) as {
			cancelled: boolean;
		};
	ctx.reload = async () => {
		await callAction("ctx.reload", [], ext, call);
	};
	return ctx;
}

// ============================================================================
// Host extensions: one Pi runtime and one event bus per imported extension
// ============================================================================

type AnyHandler = (...args: unknown[]) => Promise<unknown>;
type BusListener = (data: unknown) => unknown;

interface HostExtension {
	index: number;
	path: string;
	/** Undefined while loading, and for an import that failed. */
	extension: Extension | undefined;
	runtime: ExtensionRuntime;
	listeners: Map<string, BusListener[]>;
	providers: ProviderRegistrationDescriptor[];
	mcpServers: McpServerDescriptor[];
	unsupported: string[];
	/** Errors pi.events listeners reported (runtime.reportError) while a bus_deliver runs. */
	collecting: ExtensionError[] | undefined;
	lastDescriptorText: string;
}

const hostExtensions: HostExtension[] = [];
const handlerIds = new WeakMap<AnyHandler, number>();
let handlersById = new Map<number, { ext: number; event: string; fn: AnyHandler }>();
let nextHandlerId = 1;

function getHostExtension(index: number): HostExtension {
	const entry = hostExtensions[index];
	if (!entry?.extension) throw new Error(`Unknown extension index ${index}`);
	return entry;
}

/**
 * The extension's `pi.events`. Emissions go to the native side, which emits them on the native event bus with the
 * extension's native `pi`; listeners subscribe here and on the native bus, which delivers back with `bus_deliver`.
 * So host and native extensions share one bus, the native one, and every listener sees each emission once.
 */
function makeExtensionBus(entry: HostExtension): EventBus {
	return {
		emit(channel, data) {
			// No data member for undefined: JSON would carry null, and listeners (default parameters, `=== undefined`)
			// must see undefined, as in-process.
			notify("bus_emit", data === undefined ? { ext: entry.index, channel } : { ext: entry.index, channel, data: toJson(data) });
		},
		on(channel, handler) {
			let list = entry.listeners.get(channel);
			if (!list) {
				list = [];
				entry.listeners.set(channel, list);
				notify("bus_subscribe", { ext: entry.index, channel });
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

async function deliverBus(params: BusDeliverParams): Promise<BusDeliverResult> {
	const entry = hostExtensions[params.ext];
	if (!entry) return { errors: [] };
	const errors: ExtensionError[] = [];
	const previous = entry.collecting;
	entry.collecting = errors;
	try {
		for (const listener of (entry.listeners.get(params.channel) ?? []).slice()) {
			// The loader wraps listeners so that throwing ones report through runtime.reportError.
			await listener(params.data);
		}
	} finally {
		entry.collecting = previous;
	}
	return { errors: errors.map((error) => toJson(error) as ExtensionError) };
}

// ============================================================================
// Runtime binding (what runner.bindCore() does in-process), per extension
// ============================================================================

/**
 * A provider config as JSON. Function-valued parts cannot cross: a top-level member that holds a function anywhere
 * (oauth with its login/refreshToken/getApiKey, streamSimple, images and classifiers implementations, ...) is left out
 * whole, because a function-less shell (`oauth: { name }`) is not a valid value of its declared type and the native
 * side would reject the whole provider. In `models`, only the function leaves are dropped. Returns the names left out.
 */
function providerConfigForWire(config: unknown): { json: unknown; dropped: string[] } {
	const dropped: string[] = [];
	if (!isRecord(config)) return { json: toJson(config), dropped };
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(config)) {
		const value = config[key];
		if (value === undefined) continue;
		if (key !== "models" && containsFunction(value)) {
			dropped.push(key);
			continue;
		}
		const { json, hadFunctions } = stripFunctions(value);
		if (hadFunctions) dropped.push(`${key} (functions)`);
		out[key] = json;
	}
	return { json: out, dropped };
}

function containsFunction(value: unknown, seen: Set<unknown> = new Set()): boolean {
	if (typeof value === "function") return true;
	if (value === null || typeof value !== "object" || seen.has(value)) return false;
	seen.add(value);
	for (const member of Object.values(value)) if (containsFunction(member, seen)) return true;
	return false;
}

function stripFunctions(value: unknown): { json: unknown; hadFunctions: boolean } {
	let hadFunctions = false;
	const text = JSON.stringify(value, (_key, v: unknown) => {
		if (typeof v === "function") {
			hadFunctions = true;
			return undefined;
		}
		return v;
	});
	return { json: text === undefined ? null : JSON.parse(text), hadFunctions };
}

function bindRuntime(entry: HostExtension): void {
	const rt = entry.runtime;
	const ext = entry.index;
	rt.sendMessage = (message, options) => fireAction("sendMessage", [message, options], ext);
	rt.sendUserMessage = (content, options) => fireAction("sendUserMessage", [content, options], ext);
	rt.appendEntry = (customType, data) => fireAction("appendEntry", [customType, data], ext);
	rt.appendUsage = (record) => fireAction("appendUsage", [record], ext);
	rt.setSessionName = (name) => {
		state.sessionName = name;
		fireAction("setSessionName", [name], ext);
	};
	rt.getSessionName = () => state.sessionName;
	rt.setLabel = (entryId, label) => fireAction("setLabel", [entryId, label], ext);
	rt.getActiveTools = () => state.activeTools.slice();
	rt.getAllTools = () => state.allTools as ReturnType<ExtensionRuntime["getAllTools"]>;
	rt.getSettings = () => state.settings as ReturnType<ExtensionRuntime["getSettings"]>;
	rt.setActiveTools = (toolNames) => {
		state.activeTools = toolNames.slice();
		fireAction("setActiveTools", [toolNames], ext);
	};
	// The native factory re-registers the tool through its pi, which refreshes the native runtime's tools.
	rt.refreshTools = () => syncDescriptors();
	rt.getCommands = () => state.commands as ReturnType<ExtensionRuntime["getCommands"]>;
	rt.setModel = async (model) => (await callAction("setModel", [model], ext)) === true;
	rt.getThinkingLevel = () => (state.thinkingLevel ?? "off") as ReturnType<ExtensionRuntime["getThinkingLevel"]>;
	rt.setThinkingLevel = (level) => {
		state.thinkingLevel = level;
		fireAction("setThinkingLevel", [level], ext);
	};
	rt.createContext = () => makeContext(ext, undefined, undefined);
	rt.reportError = (error) => {
		if (entry.collecting) entry.collecting.push(error);
		else log(`${error.extensionPath} (${error.event}): ${error.error}`);
	};
	rt.registerProvider = (name: string, config: ProviderConfig) => {
		const { json, dropped } = providerConfigForWire(config);
		if (dropped.length > 0) unsupported(`registerProvider("${name}") config members holding functions (${dropped.join(", ")})`);
		fireAction("registerProvider", [name, json], ext);
	};
	rt.registerNativeProvider = (provider) => unsupported(`registerProvider(<native provider ${provider.id}>)`);
	rt.unregisterProvider = (name) => fireAction("unregisterProvider", [name], ext);
	rt.registerVirtualModel = (definition) => unsupported(`registerVirtualModel(${definition.provider}/${definition.id})`);
	rt.unregisterVirtualModel = (provider, id) => fireAction("unregisterVirtualModel", [provider, id], ext);
	let known = new Map<string, string>();
	for (const server of rt.mcpServers.list()) known.set(server.name, jsonText(server.config));
	rt.mcpServers.setChangeListener(() => {
		const next = new Map<string, string>();
		for (const server of rt.mcpServers.list()) {
			const text = jsonText(server.config);
			next.set(server.name, text);
			if (known.get(server.name) !== text) fireAction("registerMcpServer", [server.name, server.config], ext);
		}
		for (const name of known.keys()) {
			if (!next.has(name)) fireAction("unregisterMcpServer", [name], ext);
		}
		known = next;
	});
}

// ============================================================================
// Descriptors
// ============================================================================

function describeTool(definition: ToolDefinition): ToolDescriptor {
	const tool: ToolDescriptor = {
		name: definition.name,
		// Required members of the descriptor; an untyped extension may leave them out (the UI then shows the name).
		label: stringOr(definition.label, definition.name),
		description: stringOr(definition.description, ""),
		parameters: toJson(definition.parameters),
	};
	if (definition.promptSnippet !== undefined) tool.promptSnippet = definition.promptSnippet;
	if (definition.promptGuidelines !== undefined) tool.promptGuidelines = definition.promptGuidelines.slice();
	if (definition.executionMode !== undefined) tool.executionMode = definition.executionMode;
	if (definition.exposure !== undefined) tool.exposure = definition.exposure;
	if (definition.namespace !== undefined) tool.namespace = toJson(definition.namespace);
	if (definition.annotations !== undefined) tool.annotations = toJson(definition.annotations);
	if (definition.defaultActive !== undefined) tool.defaultActive = definition.defaultActive;
	if (definition.outputSchema !== undefined) tool.outputSchema = toJson(definition.outputSchema);
	if (definition.renderShell !== undefined) tool.renderShell = definition.renderShell;
	if (definition.constrainedSampling !== undefined) tool.constrainedSampling = toJson(definition.constrainedSampling);
	return tool;
}

function describeExtension(entry: HostExtension, extension: Extension): ExtensionDescriptor {
	const index = entry.index;
	const handlers: ExtensionDescriptor["handlers"] = [];
	for (const [event, list] of extension.handlers) {
		const ids: number[] = [];
		for (const fn of list as AnyHandler[]) {
			let id = handlerIds.get(fn);
			if (id === undefined) {
				id = nextHandlerId++;
				handlerIds.set(fn, id);
			}
			handlersById.set(id, { ext: index, event, fn });
			ids.push(id);
		}
		if (ids.length > 0) handlers.push({ event, ids });
	}
	const unsupportedItems = entry.unsupported.slice();
	const tools: ToolDescriptor[] = [];
	for (const registered of extension.tools.values()) {
		const definition = registered.definition;
		tools.push(describeTool(definition));
		if (definition.renderCall || definition.renderResult) unsupportedItems.push(`tool renderers (${definition.name})`);
		if (definition.prepareArguments) unsupportedItems.push(`prepareArguments (${definition.name})`);
		if (definition.prepareLoadout) unsupportedItems.push(`prepareLoadout (${definition.name})`);
		if (definition.reachesTools) unsupportedItems.push(`reachesTools (${definition.name})`);
	}
	for (const type of extension.messageRenderers.keys()) unsupportedItems.push(`registerMessageRenderer(${type})`);
	for (const type of extension.entryRenderers?.keys() ?? []) unsupportedItems.push(`registerEntryRenderer(${type})`);
	for (const key of extension.shortcuts.keys()) unsupportedItems.push(`registerShortcut(${key})`);
	if (extension.toolRenderers?.length) unsupportedItems.push("registerToolRenderer");
	if (extension.markdownTransformer) unsupportedItems.push("registerMarkdownTransformer");
	return {
		ext: index,
		path: extension.path,
		resolvedPath: extension.resolvedPath,
		sourceInfo: toJson(extension.sourceInfo) as ExtensionDescriptor["sourceInfo"],
		handlers,
		tools,
		commands: [...extension.commands.values()].map((command) => ({
			name: command.name,
			...(typeof command.description === "string" ? { description: command.description } : {}),
			hasCompletions: typeof command.getArgumentCompletions === "function",
		})),
		flags: [...extension.flags.values()].map((flag) => ({
			name: flag.name,
			type: stringOr(flag.type, "boolean"),
			...(typeof flag.description === "string" ? { description: flag.description } : {}),
			...(typeof flag.default === "boolean" || typeof flag.default === "string" ? { default: flag.default } : {}),
		})),
		providers: entry.providers,
		mcpServers: entry.mcpServers,
		unsupported: unsupportedItems,
	};
}

/** Tell the native side about extensions whose registrations changed after load (pi.on/registerTool at runtime). */
function syncDescriptors(): void {
	handlersById = new Map();
	const changed: ExtensionDescriptor[] = [];
	for (const entry of hostExtensions) {
		if (!entry.extension) continue;
		const descriptor = describeExtension(entry, entry.extension);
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

const NO_FACTORY = "Extension does not export a valid factory function";
const LOAD_FAILED = "Failed to load extension: ";

async function doImport(params: ImportParams): Promise<ImportResult> {
	if (params.protocol !== EXT_HOST_PROTOCOL) {
		throw new Error(`Protocol mismatch: native speaks ${params.protocol}, host speaks ${EXT_HOST_PROTOCOL}`);
	}
	state.cwd = params.cwd;
	const rt = createExtensionRuntime();
	for (const [name, value] of Object.entries(params.flags ?? {})) rt.flagValues.set(name, value);
	const entry: HostExtension = {
		index: hostExtensions.length,
		path: params.path,
		extension: undefined,
		runtime: rt,
		listeners: new Map(),
		providers: [],
		mcpServers: [],
		unsupported: [],
		collecting: undefined,
		lastDescriptorText: "",
	};
	hostExtensions.push(entry);
	const result = await loadExtensions([params.path], params.cwd, makeExtensionBus(entry), rt);
	const extension = result.extensions[0];
	if (!extension) {
		entry.listeners.clear();
		const error = result.errors[0]?.error ?? `${LOAD_FAILED}unknown error`;
		if (error.startsWith(NO_FACTORY)) return { kind: "no-factory", ext: entry.index };
		const message = error.startsWith(LOAD_FAILED) ? error.slice(LOAD_FAILED.length) : error;
		return { kind: "error", ext: entry.index, message };
	}

	// Registrations queued during loading (runner.bindCore() flushes these in-process); the native factory replays
	// them through its pi.
	for (const { name, config } of rt.pendingProviderRegistrations) {
		const { json, dropped } = providerConfigForWire(config);
		if (dropped.length > 0) entry.unsupported.push(`registerProvider(${name}) config members holding functions (${dropped.join(", ")})`);
		entry.providers.push({ name, config: json });
	}
	rt.pendingProviderRegistrations = [];
	for (const { provider } of rt.pendingNativeProviderRegistrations) {
		entry.unsupported.push(`registerProvider(<native provider ${provider.id}>)`);
	}
	rt.pendingNativeProviderRegistrations = [];
	for (const { definition } of rt.pendingVirtualModelRegistrations) {
		entry.unsupported.push(`registerVirtualModel(${definition.provider}/${definition.id})`);
	}
	rt.pendingVirtualModelRegistrations = [];
	for (const server of rt.mcpServers.list()) entry.mcpServers.push({ name: server.name, config: toJson(server.config) });
	for (const name of rt.pendingNamespaces.keys()) entry.unsupported.push(`registerPendingNamespace(${name})`);

	entry.extension = extension;
	bindRuntime(entry);
	const descriptor = describeExtension(entry, extension);
	entry.lastDescriptorText = JSON.stringify(descriptor);
	syncDescriptors();
	return { kind: "ok", ext: entry.index, extension: descriptor };
}

async function runHandler(id: string, params: HandlerParams): Promise<HandlerResult> {
	applySnapshot(params.ctx, params.ext);
	const entry = handlersById.get(params.handler);
	if (!entry || entry.ext !== params.ext) {
		throw new Error(`Handler ${params.handler} of extension ${params.ext} is no longer registered`);
	}
	const signal = controllerFor(id, params.signal)?.signal;
	const event = params.payload;
	const eventSignal = controllerFor(id, params.eventSignal)?.signal;
	if (eventSignal && isRecord(event)) event.signal = eventSignal;
	const before = jsonText(event);
	const ctx = makeContext(params.ext, id, signal);
	const value = await entry.fn(event, ctx);
	const result: HandlerResult = { value: normalizeHandlerValue(params.event, toJson(value)) };
	const after = jsonText(event);
	if (after !== before && after !== "") result.event = JSON.parse(after);
	return result;
}

async function runTool(id: string, params: ToolParams): Promise<unknown> {
	applySnapshot(params.ctx, params.ext);
	const extension = getHostExtension(params.ext).extension as Extension;
	const registered = extension.tools.get(params.name);
	if (!registered) throw new Error(`Tool ${params.name} is not registered by extension ${params.ext}`);
	const signal = controllerFor(id, params.signal)?.signal;
	const ctx = makeToolContext(params.ext, id, signal);
	const onUpdate = (partial: unknown) => notify("tool_update", { id, partial: normalizeToolResult(toJson(partial)) });
	const result = await registered.definition.execute(
		params.toolCallId,
		params.params as never,
		signal,
		onUpdate as never,
		ctx,
	);
	return normalizeToolResult(toJson(result));
}

function getCommand(ext: number, name: string): RegisteredCommand {
	const command = (getHostExtension(ext).extension as Extension).commands.get(name);
	if (!command) throw new Error(`Command ${name} is not registered by extension ${ext}`);
	return command;
}

async function runCommand(id: string, params: CommandParams): Promise<null> {
	applySnapshot(params.ctx, params.ext);
	await getCommand(params.ext, params.name).handler(params.args, makeCommandContext(params.ext, id));
	return null;
}

async function runCompletions(params: CompletionsParams): Promise<unknown> {
	const command = getCommand(params.ext, params.name);
	if (!command.getArgumentCompletions) return null;
	return normalizeCompletions(toJson(await command.getArgumentCompletions(params.prefix)));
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
	process.stdin.removeAllListeners();
	process.stdin.pause();
	// Extensions may hold timers, watchers or child processes open; the host exits once stdout is flushed.
	rawStdoutWrite("", () => process.exit(code));
	setTimeout(() => process.exit(code), 200).unref();
}

// The native side went away: nothing can be reported any more.
protocolOut.on("error", () => process.exit(0));
process.on("uncaughtException", (error) => log(`uncaught exception: ${error.stack ?? error.message}`));
process.on("unhandledRejection", (reason) =>
	log(`unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`),
);

let inputBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	inputBuffer += chunk;
	let newline = inputBuffer.indexOf("\n");
	while (newline >= 0) {
		const line = inputBuffer.slice(0, newline);
		inputBuffer = inputBuffer.slice(newline + 1);
		handleLine(line);
		newline = inputBuffer.indexOf("\n");
	}
});
process.stdin.on("end", () => shutdown(0));
