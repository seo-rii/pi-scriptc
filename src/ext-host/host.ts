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
 * core.ts holds the protocol. This file holds what needs Node: Pi's loader and runtime, the real SessionManager and
 * the theme. It is never compiled by scriptc, so it may use the full language.
 */

import { createExtensionRuntime, loadExtensions } from "pi-src/coding-agent/src/core/extensions/loader.ts";
import type {
	Extension,
	ExtensionRuntime,
	ProviderConfig,
	ToolDefinition,
} from "pi-src/coding-agent/src/core/extensions/types.ts";
import type { FileEntry, ReadonlySessionManager, SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
import {
	type ImportParams,
	isRecord,
	type McpServerDescriptor,
	type ProviderRegistrationDescriptor,
	type ThemeSnapshot,
	type SourceInfoJson,
	type ToolDescriptor,
} from "pi-src/coding-agent/src/pi-scriptc/ext-host-protocol.ts";
import { eventFromWire, eventToWire, stringOr } from "pi-src/coding-agent/src/pi-scriptc/ext-wire.ts";
import {
	callAction,
	fireAction,
	type HandlerOutcome,
	type HostHandler,
	jsonText,
	type LoadedExtension,
	type LoadOutcome,
	makeContext,
	makeExtensionBus,
	newHandlerId,
	read,
	reportBusError,
	session,
	startHost,
	state,
	syncDescriptors,
	toJson,
	unsupported,
} from "./core.ts";

// ============================================================================
// Session mirror
// ============================================================================

let manager: SessionManager | undefined;
let shownTheme: ThemeSnapshot | undefined;

function mirrorManager(): SessionManager {
	if (manager) return manager;
	// Both session and theme access are synchronous. esbuild keeps these literal requires
	// in the host file, but only initializes the corresponding modules on first access.
	const { SessionManager } = require("pi-src/coding-agent/src/core/session-manager.ts") as
		typeof import("pi-src/coding-agent/src/core/session-manager.ts");
	const fileEntries = (session.header === undefined ? session.entries : [session.header, ...session.entries]) as FileEntry[];
	const mirror = SessionManager.inMemory(session.cwd ?? state.cwd, undefined, fileEntries);
	if (session.leafId === null) {
		if (mirror.getLeafId() !== null) mirror.resetLeaf();
	} else if (mirror.getLeafId() !== session.leafId && mirror.getEntry(session.leafId)) {
		mirror.branch(session.leafId);
	}
	manager = mirror;
	return mirror;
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

function bindRuntime(rt: ExtensionRuntime, ext: number): void {
	rt.sendMessage = (message, options) => fireAction("sendMessage", [message, options], ext);
	rt.sendUserMessage = (content, options) => fireAction("sendUserMessage", [content, options], ext);
	rt.appendEntry = (customType, data) => fireAction("appendEntry", [customType, data], ext);
	rt.appendUsage = (record) => fireAction("appendUsage", [record], ext);
	rt.setSessionName = (name) => {
		state.sessionName = name;
		fireAction("setSessionName", [name], ext);
	};
	rt.getSessionName = () => read(ext, "sessionName").sessionName;
	rt.setLabel = (entryId, label) => fireAction("setLabel", [entryId, label], ext);
	rt.getActiveTools = () => read(ext, "activeTools").activeTools.slice();
	rt.getAllTools = () => read(ext, "allTools").allTools as ReturnType<ExtensionRuntime["getAllTools"]>;
	rt.getSettings = () => read(ext, "settings").settings as ReturnType<ExtensionRuntime["getSettings"]>;
	rt.setActiveTools = (toolNames) => {
		state.activeTools = toolNames.slice();
		fireAction("setActiveTools", [toolNames], ext);
	};
	// The native factory re-registers the tool through its pi, which refreshes the native runtime's tools.
	rt.refreshTools = () => syncDescriptors();
	rt.getCommands = () => read(ext, "commands").commands as ReturnType<ExtensionRuntime["getCommands"]>;
	rt.setModel = async (model) => (await callAction("setModel", [model], ext)) === true;
	rt.getThinkingLevel = () => (read(ext, "thinkingLevel").thinkingLevel ?? "off") as ReturnType<ExtensionRuntime["getThinkingLevel"]>;
	rt.setThinkingLevel = (level) => {
		state.thinkingLevel = level;
		fireAction("setThinkingLevel", [level], ext);
	};
	rt.createContext = () => makeContext(ext, undefined, undefined);
	rt.reportError = (error) => reportBusError(ext, error);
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

// ============================================================================
// Loaded extensions
// ============================================================================

type AnyHandler = (...args: unknown[]) => Promise<unknown>;

const handlerIds = new WeakMap<AnyHandler, number>();

async function runJsonHandler(
	name: string,
	fn: AnyHandler,
	payload: unknown,
	signal: AbortSignal | undefined,
	ctx: unknown,
): Promise<HandlerOutcome> {
	const event = eventFromWire(name, payload);
	if (signal && isRecord(event)) event.signal = signal;
	const before = jsonText(eventToWire(name, event));
	const value = await fn(event, ctx);
	const after = jsonText(eventToWire(name, event));
	return after !== before && after !== "" ? { value, event: JSON.parse(after) } : { value };
}

function hostHandlers(extension: Extension): HostHandler[] {
	const handlers: HostHandler[] = [];
	for (const [event, list] of extension.handlers) {
		for (const fn of list as AnyHandler[]) {
			let id = handlerIds.get(fn);
			if (id === undefined) {
				id = newHandlerId();
				handlerIds.set(fn, id);
			}
			handlers.push({ id, event, run: (payload, signal, ctx) => runJsonHandler(event, fn, payload, signal, ctx) });
		}
	}
	return handlers;
}

function unsupportedParts(extension: Extension): string[] {
	const items: string[] = [];
	for (const { definition } of extension.tools.values()) {
		if (definition.renderCall || definition.renderResult) items.push(`tool renderers (${definition.name})`);
		if (definition.prepareArguments) items.push(`prepareArguments (${definition.name})`);
		if (definition.prepareLoadout) items.push(`prepareLoadout (${definition.name})`);
		if (definition.reachesTools) items.push(`reachesTools (${definition.name})`);
	}
	for (const type of extension.messageRenderers.keys()) items.push(`registerMessageRenderer(${type})`);
	for (const type of extension.entryRenderers?.keys() ?? []) items.push(`registerEntryRenderer(${type})`);
	for (const key of extension.shortcuts.keys()) items.push(`registerShortcut(${key})`);
	if (extension.toolRenderers?.length) items.push("registerToolRenderer");
	if (extension.markdownTransformer) items.push("registerMarkdownTransformer");
	return items;
}

const NO_FACTORY = "Extension does not export a valid factory function";
const LOAD_FAILED = "Failed to load extension: ";

async function load(params: ImportParams, ext: number): Promise<LoadOutcome> {
	const rt = createExtensionRuntime();
	for (const [name, value] of Object.entries(params.flags ?? {})) rt.flagValues.set(name, value);
	const result = await loadExtensions([params.path], params.cwd, makeExtensionBus(ext), rt);
	const extension = result.extensions[0];
	if (!extension) {
		const error = result.errors[0]?.error ?? `${LOAD_FAILED}unknown error`;
		if (error.startsWith(NO_FACTORY)) return { noFactory: true };
		throw new Error(error.startsWith(LOAD_FAILED) ? error.slice(LOAD_FAILED.length) : error);
	}

	// Registrations queued during loading (runner.bindCore() flushes these in-process); the native factory replays
	// them through its pi.
	const providers: ProviderRegistrationDescriptor[] = [];
	const mcpServers: McpServerDescriptor[] = [];
	const notReplayed: string[] = [];
	for (const { name, config } of rt.pendingProviderRegistrations) {
		const { json, dropped } = providerConfigForWire(config);
		if (dropped.length > 0) notReplayed.push(`registerProvider(${name}) config members holding functions (${dropped.join(", ")})`);
		providers.push({ name, config: json });
	}
	rt.pendingProviderRegistrations = [];
	for (const { provider } of rt.pendingNativeProviderRegistrations) {
		notReplayed.push(`registerProvider(<native provider ${provider.id}>)`);
	}
	rt.pendingNativeProviderRegistrations = [];
	for (const { definition } of rt.pendingVirtualModelRegistrations) {
		notReplayed.push(`registerVirtualModel(${definition.provider}/${definition.id})`);
	}
	rt.pendingVirtualModelRegistrations = [];
	for (const server of rt.mcpServers.list()) mcpServers.push({ name: server.name, config: toJson(server.config) });
	for (const name of rt.pendingNamespaces.keys()) notReplayed.push(`registerPendingNamespace(${name})`);
	bindRuntime(rt, ext);

	const loaded: LoadedExtension = {
		path: extension.path,
		resolvedPath: extension.resolvedPath,
		sourceInfo: toJson(extension.sourceInfo) as SourceInfoJson,
		providers,
		mcpServers,
		handlers: () => hostHandlers(extension),
		tools: () => [...extension.tools.values()].map((registered) => describeTool(registered.definition)),
		commands: () =>
			[...extension.commands.values()].map((command) => ({
				name: command.name,
				...(typeof command.description === "string" ? { description: command.description } : {}),
				hasCompletions: typeof command.getArgumentCompletions === "function",
			})),
		flags: () =>
			[...extension.flags.values()].map((flag) => ({
				name: flag.name,
				type: stringOr(flag.type, "boolean"),
				...(typeof flag.description === "string" ? { description: flag.description } : {}),
				...(typeof flag.default === "boolean" || typeof flag.default === "string" ? { default: flag.default } : {}),
			})),
		unsupported: () => [...notReplayed, ...unsupportedParts(extension)],
		setFlag: (name, value) => {
			rt.flagValues.set(name, value);
		},
		runTool: (call) => {
			const definition = extension.tools.get(call.name)?.definition;
			if (!definition) return undefined;
			return Promise.resolve(
				definition.execute(call.toolCallId, call.params as never, call.signal, call.onUpdate as never, call.ctx),
			);
		},
		runCommand: (name, args, ctx) => {
			const command = extension.commands.get(name);
			return command ? Promise.resolve(command.handler(args, ctx)) : undefined;
		},
		completeCommand: (name, prefix) => {
			const command = extension.commands.get(name);
			return command ? Promise.resolve(command.getArgumentCompletions?.(prefix) ?? null) : undefined;
		},
	};
	return { extension: loaded };
}

startHost({
	load,
	theme: (snapshot) => {
		const themes = require("pi-src/coding-agent/src/modes/interactive/theme/theme.ts") as
			typeof import("pi-src/coding-agent/src/modes/interactive/theme/theme.ts");
		if (!themes.theme || snapshot !== shownTheme) {
			shownTheme = snapshot;
			themes.initTheme(snapshot?.name);
		}
		return themes.theme;
	},
	sessionManager: sessionView as unknown as ReadonlySessionManager,
	sessionChanged: () => {
		manager = undefined;
	},
});
