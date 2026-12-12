/**
 * pi-ext-host: the Node-side dynamic extension host (protocol `pi-ext-host/1`, see docs/plugins.md).
 *
 * The native pi executable spawns `node dist/pi-ext-host.mjs` and talks JSONL over stdin/stdout. The
 * host loads extensions with Pi's ORIGINAL `loadExtensions` (jiti + virtual modules), keeps the
 * loaded `Extension` objects, and runs their handlers, tools and commands on request. Pi API action
 * methods (pi.sendMessage, ctx.ui.notify, ...) become reverse `action` requests to the native side.
 *
 * Only protocol lines go to stdout: console output and process.stdout writes of extensions are
 * redirected to stderr before any extension code runs.
 *
 * This file runs under Node only (it is never compiled by scriptc), so it may use the full language.
 */

import { theme } from "pi-src/coding-agent/src/modes/interactive/theme/theme.ts";
import { createEventBus, type EventBus } from "pi-src/coding-agent/src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensions } from "pi-src/coding-agent/src/core/extensions/loader.ts";
import type {
	Extension,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionRuntime,
	ExtensionToolContext,
	ExtensionUIContext,
	ProviderConfig,
	RegisteredCommand,
	ToolDefinition,
} from "pi-src/coding-agent/src/core/extensions/types.ts";
import type { RegisteredMcpServer } from "pi-src/coding-agent/src/core/mcp-servers.ts";
import type { ModelRegistry } from "pi-src/coding-agent/src/core/model-registry.ts";
import { type FileEntry, SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
import {
	type ActionParams,
	type CommandParams,
	type CompletionsParams,
	type CtxSnapshot,
	EXT_HOST_PROTOCOL,
	type ExtensionDescriptor,
	errorToWire,
	type HandlerParams,
	type HandlerResult,
	isRecord,
	type LoadParams,
	type LoadResult,
	type McpServerDescriptor,
	type ProviderRegistrationDescriptor,
	type SessionSnapshot,
	type ToolDescriptor,
	type ToolParams,
	type WireError,
} from "../plugins/ext-host-protocol.ts";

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

function callAction(name: string, args: unknown[], call?: string): Promise<unknown> {
	const id = `h${nextHostRequest++}`;
	const params: ActionParams = { name, args: args.map((arg) => toJson(arg)) };
	if (call !== undefined) params.call = call;
	return new Promise((resolve, reject) => {
		if (closed) {
			reject(new Error("Extension host is shutting down"));
			return;
		}
		pendingActions.set(id, { resolve, reject });
		send({ id, method: "action", params });
	});
}

/** Fire-and-forget action for Pi API methods that return void. Failures are logged, as Pi would surface them. */
function fireAction(name: string, args: unknown[], call?: string): void {
	callAction(name, args, call).catch((error: unknown) => {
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

let runtime: ExtensionRuntime | undefined;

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

function applySnapshot(snapshot: CtxSnapshot | undefined): void {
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
	if (snapshot.flags !== undefined && runtime) {
		for (const [name, value] of Object.entries(snapshot.flags)) runtime.flagValues.set(name, value);
	}
	if (snapshot.session !== undefined) applySession(snapshot.session);
}

function mirrorManager(): SessionManager {
	if (session.manager) return session.manager;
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

function stripDialogOptions(options: unknown): unknown {
	if (!isRecord(options)) return undefined;
	const { signal: _signal, ...rest } = options;
	return rest;
}

function makeUI(call: string | undefined): ExtensionUIContext {
	const ui = {
		select: (title: string, options: string[], opts?: unknown) =>
			callAction("ctx.ui.select", [title, options, stripDialogOptions(opts)], call),
		confirm: async (title: string, message: string, opts?: unknown) =>
			(await callAction("ctx.ui.confirm", [title, message, stripDialogOptions(opts)], call)) === true,
		input: (title: string, placeholder?: string, opts?: unknown) =>
			callAction("ctx.ui.input", [title, placeholder, stripDialogOptions(opts)], call),
		editor: (title: string, prefill?: string) => callAction("ctx.ui.editor", [title, prefill], call),
		notify: (message: string, type?: string) => fireAction("ctx.ui.notify", [message, type], call),
		onTerminalInput: () => {
			unsupported("ctx.ui.onTerminalInput");
			return () => {};
		},
		setStatus: (key: string, text: string | undefined) => fireAction("ctx.ui.setStatus", [key, text], call),
		setWorkingMessage: (message?: string) => fireAction("ctx.ui.setWorkingMessage", [message], call),
		setWorkingVisible: (visible: boolean) => fireAction("ctx.ui.setWorkingVisible", [visible], call),
		setWorkingIndicator: (options?: unknown) => fireAction("ctx.ui.setWorkingIndicator", [options], call),
		setHiddenThinkingLabel: (label?: string) => fireAction("ctx.ui.setHiddenThinkingLabel", [label], call),
		setWidget: (key: string, content: unknown, options?: unknown) => {
			if (typeof content === "function") {
				unsupported("ctx.ui.setWidget with a component factory");
				return;
			}
			fireAction("ctx.ui.setWidget", [key, content, options], call);
		},
		setFooter: (factory: unknown) => {
			if (factory !== undefined) unsupported("ctx.ui.setFooter");
		},
		setHeader: (factory: unknown) => {
			if (factory !== undefined) unsupported("ctx.ui.setHeader");
		},
		setTitle: (title: string) => fireAction("ctx.ui.setTitle", [title], call),
		custom: async () => {
			unsupported("ctx.ui.custom");
			return undefined;
		},
		pasteToEditor: (text: string) => fireAction("ctx.ui.pasteToEditor", [text], call),
		setEditorText: (text: string) => fireAction("ctx.ui.setEditorText", [text], call),
		getEditorText: () => "",
		addAutocompleteProvider: () => unsupported("ctx.ui.addAutocompleteProvider"),
		setEditorComponent: (factory: unknown) => {
			if (factory !== undefined) unsupported("ctx.ui.setEditorComponent");
		},
		getEditorComponent: () => undefined,
		get theme() {
			return theme;
		},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "Themes cannot be changed from the dynamic extension host" }),
		getToolsExpanded: () => false,
		setToolsExpanded: (expanded: boolean) => fireAction("ctx.ui.setToolsExpanded", [expanded], call),
	};
	return ui as unknown as ExtensionUIContext;
}

function makeModelRegistry(call: string | undefined): ModelRegistry {
	const sameModel = (provider: string, id: string, model: unknown) =>
		isRecord(model) && model.provider === provider && model.id === id;
	const registry = {
		find: (provider: string, id: string) => {
			if (sameModel(provider, id, state.model)) return state.model;
			for (const scoped of state.scopedModels) {
				if (isRecord(scoped) && sameModel(provider, id, scoped.model)) return scoped.model;
			}
			return undefined;
		},
		getAll: () => [],
		getAvailable: () => [],
		getError: () => undefined,
		complete: (model: unknown, context: unknown, options?: unknown) =>
			callAction("modelRegistry.complete", [model, context, stripDialogOptions(options)], call),
		getApiKeyAndHeaders: (model: unknown) => callAction("modelRegistry.getApiKeyAndHeaders", [model], call),
		getApiKeyForProvider: (provider: string) => callAction("modelRegistry.getApiKeyForProvider", [provider], call),
	};
	return registry as unknown as ModelRegistry;
}

function makeContext(call: string | undefined, signal: AbortSignal | undefined): ExtensionContext {
	const ui = makeUI(call);
	const modelRegistry = makeModelRegistry(call);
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
		abort: () => fireAction("ctx.abort", [], call),
		hasPendingMessages: () => state.hasPendingMessages,
		shutdown: () => fireAction("ctx.shutdown", [], call),
		getContextUsage: () => state.contextUsage as ReturnType<ExtensionContext["getContextUsage"]>,
		compact: (options?: { customInstructions?: string; onComplete?: unknown; onError?: unknown }) => {
			if (options?.onComplete || options?.onError) unsupported("ctx.compact callbacks");
			fireAction("ctx.compact", [options ? { customInstructions: options.customInstructions } : undefined], call);
		},
		getSystemPrompt: () => state.systemPrompt,
	};
}

function makeToolContext(call: string, signal: AbortSignal | undefined): ExtensionToolContext {
	const ctx = makeContext(call, signal) as ExtensionToolContext & { tools: readonly unknown[] };
	(ctx as { tools: readonly unknown[] }).tools = [];
	ctx.executeTool = async (name: string, args: unknown, options?: { onUpdate?: unknown }) => {
		if (options?.onUpdate) unsupported("ctx.executeTool onUpdate");
		return (await callAction("ctx.executeTool", [name, args], call)) as Awaited<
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

function makeCommandContext(call: string): ExtensionCommandContext {
	const ctx = makeContext(call, undefined) as ExtensionCommandContext;
	ctx.getSystemPromptOptions = () => ({ cwd: state.cwd });
	ctx.waitForIdle = async () => {
		await callAction("ctx.waitForIdle", [], call);
	};
	ctx.newSession = async (options) =>
		(await callAction("ctx.newSession", [rejectCallbacks("ctx.newSession", options)], call)) as {
			cancelled: boolean;
		};
	ctx.fork = async (entryId, options) =>
		(await callAction("ctx.fork", [entryId, rejectCallbacks("ctx.fork", options)], call)) as { cancelled: boolean };
	ctx.navigateTree = async (targetId, options) =>
		(await callAction("ctx.navigateTree", [targetId, options], call)) as { cancelled: boolean };
	ctx.switchSession = async (sessionPath, options) =>
		(await callAction("ctx.switchSession", [sessionPath, rejectCallbacks("ctx.switchSession", options)], call)) as {
			cancelled: boolean;
		};
	ctx.reload = async () => {
		await callAction("ctx.reload", [], call);
	};
	return ctx;
}

// ============================================================================
// Runtime binding (what runner.bindCore() does in-process)
// ============================================================================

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

let bound = false;

function bindRuntime(rt: ExtensionRuntime): void {
	rt.sendMessage = (message, options) => fireAction("sendMessage", [message, options]);
	rt.sendUserMessage = (content, options) => fireAction("sendUserMessage", [content, options]);
	rt.appendEntry = (customType, data) => fireAction("appendEntry", [customType, data]);
	rt.appendUsage = (record) => fireAction("appendUsage", [record]);
	rt.setSessionName = (name) => {
		state.sessionName = name;
		fireAction("setSessionName", [name]);
	};
	rt.getSessionName = () => state.sessionName;
	rt.setLabel = (entryId, label) => fireAction("setLabel", [entryId, label]);
	rt.getActiveTools = () => state.activeTools.slice();
	rt.getAllTools = () => state.allTools as ReturnType<ExtensionRuntime["getAllTools"]>;
	rt.getSettings = () => state.settings as ReturnType<ExtensionRuntime["getSettings"]>;
	rt.setActiveTools = (toolNames) => {
		state.activeTools = toolNames.slice();
		fireAction("setActiveTools", [toolNames]);
	};
	rt.refreshTools = () => {
		syncDescriptors();
		fireAction("refreshTools", []);
	};
	rt.getCommands = () => state.commands as ReturnType<ExtensionRuntime["getCommands"]>;
	rt.setModel = async (model) => (await callAction("setModel", [model])) === true;
	rt.getThinkingLevel = () => (state.thinkingLevel ?? "off") as ReturnType<ExtensionRuntime["getThinkingLevel"]>;
	rt.setThinkingLevel = (level) => {
		state.thinkingLevel = level;
		fireAction("setThinkingLevel", [level]);
	};
	rt.createContext = () => makeContext(undefined, undefined);
	rt.reportError = (error) => notify("error", { error });
	rt.registerProvider = (name: string, config: ProviderConfig) => {
		const { json, hadFunctions } = stripFunctions(config);
		if (hadFunctions) unsupported(`registerProvider("${name}") with function-valued config (streamSimple, oauth, ...)`);
		fireAction("registerProvider", [name, json]);
	};
	rt.registerNativeProvider = (provider) => unsupported(`registerProvider(<native provider ${provider.id}>)`);
	rt.unregisterProvider = (name) => fireAction("unregisterProvider", [name]);
	rt.registerVirtualModel = (definition) => unsupported(`registerVirtualModel(${definition.provider}/${definition.id})`);
	rt.unregisterVirtualModel = (provider, id) => fireAction("unregisterVirtualModel", [provider, id]);
	let known = new Map<string, string>();
	for (const server of rt.mcpServers.list()) known.set(server.name, jsonText(server));
	rt.mcpServers.setChangeListener(() => {
		const next = new Map<string, string>();
		for (const server of rt.mcpServers.list()) {
			const text = jsonText(server);
			next.set(server.name, text);
			if (known.get(server.name) !== text) fireAction("registerMcpServer", [server]);
		}
		for (const [name, text] of known) {
			if (!next.has(name)) {
				const old = JSON.parse(text) as RegisteredMcpServer;
				fireAction("unregisterMcpServer", [name, old.extensionPath]);
			}
		}
		known = next;
	});
	bound = true;
}

// ============================================================================
// Event bus bridge
// ============================================================================

const hostBus = createEventBus();
let bridgeBus = false;
const bridgedChannels = new Set<string>();

const extensionBus: EventBus = {
	emit(channel, data) {
		hostBus.emit(channel, data);
		if (bridgeBus) notify("bus_emit", { channel, data: toJson(data) });
	},
	on(channel, handler) {
		const off = hostBus.on(channel, handler);
		if (bridgeBus && !bridgedChannels.has(channel)) {
			bridgedChannels.add(channel);
			notify("bus_subscribe", { channel });
		}
		return off;
	},
};

// ============================================================================
// Extensions and descriptors
// ============================================================================

let extensions: Extension[] = [];
type AnyHandler = (...args: unknown[]) => Promise<unknown>;
const handlerIds = new WeakMap<AnyHandler, number>();
let handlersById = new Map<number, { ext: number; event: string; fn: AnyHandler }>();
let nextHandlerId = 1;
const lastDescriptorText = new Map<number, string>();
const loadProviders = new Map<string, ProviderRegistrationDescriptor[]>();
const loadMcpServers = new Map<string, McpServerDescriptor[]>();
const loadUnsupported = new Map<string, string[]>();

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

function describeTool(definition: ToolDefinition): ToolDescriptor {
	const tool: ToolDescriptor = {
		name: definition.name,
		label: definition.label,
		description: definition.description,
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

function describeExtension(extension: Extension, index: number): ExtensionDescriptor {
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
	const unsupportedItems = (loadUnsupported.get(extension.path) ?? []).slice();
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
			...(command.description !== undefined ? { description: command.description } : {}),
			hasCompletions: typeof command.getArgumentCompletions === "function",
		})),
		flags: [...extension.flags.values()].map((flag) => ({
			name: flag.name,
			type: flag.type,
			...(flag.description !== undefined ? { description: flag.description } : {}),
			...(flag.default !== undefined ? { default: flag.default } : {}),
		})),
		providers: loadProviders.get(extension.path) ?? [],
		mcpServers: loadMcpServers.get(extension.path) ?? [],
		unsupported: unsupportedItems,
	};
}

function describeAll(): ExtensionDescriptor[] {
	handlersById = new Map();
	return extensions.map((extension, index) => describeExtension(extension, index));
}

/** Tell the native side about extensions whose registrations changed after load (pi.on/registerTool at runtime). */
function syncDescriptors(): void {
	if (!bound) return;
	const changed: ExtensionDescriptor[] = [];
	for (const descriptor of describeAll()) {
		const text = JSON.stringify(descriptor);
		if (lastDescriptorText.get(descriptor.ext) !== text) {
			lastDescriptorText.set(descriptor.ext, text);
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

async function doLoad(params: LoadParams): Promise<LoadResult> {
	if (runtime) throw new Error("Extensions are already loaded in this host");
	if (params.protocol !== EXT_HOST_PROTOCOL) {
		throw new Error(`Protocol mismatch: native speaks ${params.protocol}, host speaks ${EXT_HOST_PROTOCOL}`);
	}
	bridgeBus = params.bridgeEventBus;
	state.cwd = params.cwd;
	const rt = createExtensionRuntime();
	runtime = rt;
	for (const [name, value] of Object.entries(params.flags ?? {})) rt.flagValues.set(name, value);
	const result = await loadExtensions(params.paths, params.cwd, extensionBus, rt);
	extensions = result.extensions;

	// Registrations queued during loading (runner.bindCore() flushes these in-process).
	for (const { name, config, extensionPath } of rt.pendingProviderRegistrations) {
		const { json, hadFunctions } = stripFunctions(config);
		if (hadFunctions) pushTo(loadUnsupported, extensionPath, `registerProvider(${name}) function-valued config`);
		pushTo(loadProviders, extensionPath, { name, config: json });
	}
	rt.pendingProviderRegistrations = [];
	for (const { provider, extensionPath } of rt.pendingNativeProviderRegistrations) {
		pushTo(loadUnsupported, extensionPath, `registerProvider(<native provider ${provider.id}>)`);
	}
	rt.pendingNativeProviderRegistrations = [];
	for (const { definition, extensionPath } of rt.pendingVirtualModelRegistrations) {
		pushTo(loadUnsupported, extensionPath, `registerVirtualModel(${definition.provider}/${definition.id})`);
	}
	rt.pendingVirtualModelRegistrations = [];
	for (const server of rt.mcpServers.list()) {
		pushTo(loadMcpServers, server.extensionPath, { name: server.name, config: toJson(server.config) });
	}
	if (rt.pendingNamespaces.size > 0) {
		for (const name of rt.pendingNamespaces.keys()) log(`registerPendingNamespace(${name}) is not forwarded`);
	}

	bindRuntime(rt);
	const descriptors = describeAll();
	for (const descriptor of descriptors) lastDescriptorText.set(descriptor.ext, JSON.stringify(descriptor));
	return { protocol: EXT_HOST_PROTOCOL, extensions: descriptors, errors: result.errors };
}

function getExtension(index: number): Extension {
	const extension = extensions[index];
	if (!extension) throw new Error(`Unknown extension index ${index}`);
	return extension;
}

async function runHandler(id: string, params: HandlerParams): Promise<HandlerResult> {
	applySnapshot(params.ctx);
	const entry = handlersById.get(params.handler);
	if (!entry || entry.ext !== params.ext) {
		throw new Error(`Handler ${params.handler} of extension ${params.ext} is no longer registered`);
	}
	const signal = controllerFor(id, params.signal)?.signal;
	const event = params.payload;
	const eventSignal = controllerFor(id, params.eventSignal)?.signal;
	if (eventSignal && isRecord(event)) event.signal = eventSignal;
	const before = jsonText(event);
	const ctx = makeContext(id, signal);
	const value = await entry.fn(event, ctx);
	const result: HandlerResult = { value: toJson(value) };
	const after = jsonText(event);
	if (after !== before && after !== "") result.event = JSON.parse(after);
	return result;
}

async function runTool(id: string, params: ToolParams): Promise<unknown> {
	applySnapshot(params.ctx);
	const registered = getExtension(params.ext).tools.get(params.name);
	if (!registered) throw new Error(`Tool ${params.name} is not registered by extension ${params.ext}`);
	const signal = controllerFor(id, params.signal)?.signal;
	const ctx = makeToolContext(id, signal);
	const onUpdate = (partial: unknown) => notify("tool_update", { id, partial: toJson(partial) });
	const result = await registered.definition.execute(
		params.toolCallId,
		params.params as never,
		signal,
		onUpdate as never,
		ctx,
	);
	return toJson(result);
}

function getCommand(ext: number, name: string): RegisteredCommand {
	const command = getExtension(ext).commands.get(name);
	if (!command) throw new Error(`Command ${name} is not registered by extension ${ext}`);
	return command;
}

async function runCommand(id: string, params: CommandParams): Promise<null> {
	applySnapshot(params.ctx);
	await getCommand(params.ext, params.name).handler(params.args, makeCommandContext(id));
	return null;
}

async function runCompletions(params: CompletionsParams): Promise<unknown> {
	const command = getCommand(params.ext, params.name);
	if (!command.getArgumentCompletions) return null;
	return toJson(await command.getArgumentCompletions(params.prefix));
}

async function dispatchRequest(id: string, method: string, params: unknown): Promise<unknown> {
	switch (method) {
		case "load":
			return doLoad(params as LoadParams);
		case "handler":
			return runHandler(id, params as HandlerParams);
		case "tool":
			return runTool(id, params as ToolParams);
		case "command":
			return runCommand(id, params as CommandParams);
		case "completions":
			return runCompletions(params as CompletionsParams);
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
			syncDescriptors();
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
		case "bus_emit":
			if (typeof message.channel === "string") hostBus.emit(message.channel, message.data);
			return;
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
