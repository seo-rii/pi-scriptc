/**
 * pi-scriptc: the native build's stand-in for jiti (overlay; see docs/plugins.md, "factory mode").
 *
 * The native executable cannot run jiti, so jiti-loader.ts and jiti-static-loader.ts are overlaid with this module's
 * `createJiti`. Pi's ORIGINAL loader calls `createJiti(...).import(path, { default: true })` and expects an
 * ExtensionFactory. Here `import()` asks the extension host (one Node process per native process, started on first
 * use: `PI_SCRIPTC_NODE` or `node`, running `PI_SCRIPTC_EXT_HOST` or `<dir of the executable>/pi-ext-host.mjs`) to
 * load that one path with real jiti and run its factory there. It resolves to a factory that, when Pi's loader runs
 * it with the real `pi`, mirrors what the host-side extension registered through that `pi`: `pi.on` per handler,
 * `pi.registerTool`, `pi.registerCommand`, `pi.registerFlag`, `pi.registerProvider`, `pi.registerMcpServer`, and
 * `pi.events` subscriptions. The proxies forward calls to the host (context snapshot, in-place event patch-back,
 * AbortSignal -> `cancel`, `tool_update` -> onUpdate). The host-side extension's actions come back as `action`
 * requests and run on that same `pi`, or on the ctx of the call that issued them. So Pi's own loader, runner and
 * runtime do all the wiring, exactly as for an in-process extension.
 *
 * An import that fails rejects with the host's error text, so the loader reports "Failed to load extension: ..."
 * as it does in-process; a module without a default-exported function resolves to undefined, as jiti does.
 *
 * This module is compiled by scriptc, so it keeps to the restricted style: typed values with `unknown` plus
 * narrowing, no Proxy / Object.assign / defineProperty / bind / prototype reflection, no library functions taken as
 * values, no getters/setters, no generic classes, no dynamic import or eval.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	ExtensionToolContext,
	ProviderConfig,
	RegisteredCommand,
	ToolAnnotations,
	ToolDefinition,
	ToolExposure,
	ToolNamespace,
} from "../core/extensions/types.ts";
import type { McpServerConfig } from "../core/mcp-servers.ts";
import { THEME_TOKENS, type ThemeBg, type ThemeColor } from "../modes/interactive/theme/theme-tokens.ts";
import {
	type CommandDescriptor,
	type CommandParams,
	type CtxSnapshot,
	EXT_HOST_PROTOCOL,
	type ExtensionDescriptor,
	errorToWire,
	type HandlerParams,
	type ImportParams,
	isRecord,
	readArray,
	readNumber,
	readString,
	type SessionSnapshot,
	type ThemeSnapshot,
	type ToolDescriptor,
	type ToolParams,
} from "./ext-host-protocol.ts";
import { findNativePlugin, type PluginEntry } from "./native-plugin.ts";
import { eventFromWire, eventToWire, normalizeCompletions, normalizeHandlerValue, normalizeToolResult } from "./ext-wire.ts";

// ============================================================================
// jiti stand-in
// ============================================================================

/** The part of jiti's API Pi's loader uses (patch 0013 types the loader against it). */
export interface ExtensionModuleImporter {
	import(id: string, options?: { default?: boolean }): Promise<unknown>;
}

export function createJiti(_id: string, options?: Record<string, unknown>): ExtensionModuleImporter {
	// The directory of the session, where pi.exec runs commands (patch 0077). It need not be the process's.
	const cwd = options ? readString(options, "extensionCwd") : undefined;
	return {
		import: (id: string) => importThroughSidecar(id, cwd ?? process.cwd()),
	};
}

/** Import one extension module through a host; resolves to the factory Pi's loader runs with the real `pi`. */
export async function importThroughSidecar(modulePath: string, cwd: string): Promise<ExtensionFactory | undefined> {
	const found = findNativePlugin(modulePath);
	const plugin = found.plugin;
	// scripts/build-worker.mjs --variant sets this at compile time.
	if (process.env.PI_SCRIPTC_NODE_HOSTS === "0" && found.executable === undefined) {
		throw new Error(
			found.problem === undefined
				? "This build runs extensions from files only as native plugins. Build it with `npm run plugin -- build` in the pi-scriptc checkout, pass --no-extensions, or use the standard pi-native build."
				: `The native plugin cannot run (${found.problem}). Build it again with \`npm run plugin -- build\` in the pi-scriptc checkout.`,
		);
	}
	if (found.problem !== undefined && !reportedPlugins.has(found.problem)) {
		reportedPlugins.add(found.problem);
		emitHostStderr(`[pi-plugin] ${found.problem}. Running its JavaScript in Node. Build it again to run it natively.`);
	}
	// Pi's loader caches factories and runs them again on reload: each run binds to the host that is alive then.
	if (plugin && plugin.start === "lazy") {
		return async (pi: ExtensionAPI) => {
			connectionTo(found.executable).bindLater(plugin, modulePath, cwd, pi);
		};
	}
	let connection = connectionTo(found.executable);
	const context = plugin ? plugin.context : undefined;
	const first = await connection.importPath(modulePath, cwd, context);
	if (first.kind === "no-factory") return undefined;
	let pending: ExtensionDescriptor | undefined = first.extension;
	const factory: ExtensionFactory = async (pi: ExtensionAPI) => {
		let descriptor = pending;
		pending = undefined;
		if (!descriptor) {
			// A reload gets a fresh instance of the extension.
			connection = connectionTo(found.executable);
			const again = await connection.importPath(modulePath, cwd, context);
			descriptor = again.extension;
			if (!descriptor) throw new Error(`Extension does not export a valid factory function: ${modulePath}`);
		}
		connection.bind(descriptor, pi, context);
	};
	return factory;
}

/** One host process per plugin executable, and one Node process for every extension without one. */
const connections = new Map<string, SidecarConnection>();
/** Plugin directories whose executable cannot be used, by the message that says so. */
const reportedPlugins = new Set<string>();
let stderrHandler: ((line: string) => void) | undefined;

function emitHostStderr(line: string): void {
	const handler = stderrHandler;
	if (handler) handler(line);
	else process.stderr.write(`${line}\n`);
}

function connectionTo(executable: string | undefined): SidecarConnection {
	const key = executable ?? "";
	const current = connections.get(key);
	if (current && !current.hasExited()) return current;
	const connection =
		executable === undefined
			? new SidecarConnection(process.env.PI_SCRIPTC_NODE || "node", [
					process.env.PI_SCRIPTC_EXT_HOST || path.join(path.dirname(process.execPath), "pi-ext-host.mjs"),
				])
			: new SidecarConnection(executable, []);
	connections.set(key, connection);
	return connection;
}

/** Where the host's stderr lines (extension console output, diagnostics) go. Defaults to this process's stderr. */
export function setExtensionSidecarStderr(handler: ((line: string) => void) | undefined): void {
	stderrHandler = handler;
}

function detachHosts(): SidecarConnection[] {
	const open = Array.from(connections.values());
	connections.clear();
	reportedPlugins.clear();
	return open;
}

/** After session_shutdown on a reload or session replacement. Packages can disappear or change in place. */
export async function reloadExtensionSidecars(): Promise<void> {
	const open = detachHosts();
	await Promise.all(open.map((connection) => connection.retire()));
}

/** Shut every host down (`shutdown`, then EOF, then SIGKILL). The next import starts a new one. */
export async function shutdownExtensionSidecar(): Promise<void> {
	const open = detachHosts();
	await Promise.all(open.map((connection) => connection.dispose()));
}

export function isExtensionSidecarRunning(): boolean {
	for (const connection of connections.values()) if (connection.isRunning()) return true;
	return false;
}

/** Startup routes, including lazy registrations whose first call has not started a process yet. */
export function extensionHostKind(): string | null {
	if (connections.size === 0) return null;
	if (!connections.has("")) return "native-plugin";
	return connections.size === 1 ? "node-sidecar" : "mixed";
}

// ============================================================================
// Small helpers
// ============================================================================

type HandlerFn = (...args: unknown[]) => Promise<unknown>;

interface PendingCall {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	onUpdate: ((partial: unknown) => void) | undefined;
	ctx: ExtensionContext | undefined;
}

function attempt<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

/** PI_SCRIPTC_SIDECAR_DEBUG=1: trace event patch-back on stderr (what was written back, and writes that failed). */
const sidecarDebug = process.env.PI_SCRIPTC_SIDECAR_DEBUG === "1";

function debugLog(text: string): void {
	if (sidecarDebug) process.stderr.write(`pi-scriptc sidecar: ${text}\n`);
}

function jsonKey(value: unknown): string {
	if (value === undefined) return "\u0000undefined";
	try {
		const text = JSON.stringify(value);
		return text === undefined ? "\u0000undefined" : text;
	} catch {
		return "\u0000unserializable";
	}
}

function toError(error: unknown): Error {
	if (error instanceof Error) return error;
	if (isRecord(error)) {
		const result = new Error(readString(error, "message") ?? "Extension host error");
		const stack = readString(error, "stack");
		if (stack !== undefined) result.stack = stack;
		return result;
	}
	return new Error(String(error));
}

function asContext(value: unknown): ExtensionContext | undefined {
	return isRecord(value) ? (value as unknown as ExtensionContext) : undefined;
}

function readSignal(ctx: ExtensionContext | undefined): AbortSignal | undefined {
	if (!ctx) return undefined;
	const signal = attempt(() => ctx.signal);
	return signal instanceof AbortSignal ? signal : undefined;
}

/** Shallow copy of an event without its AbortSignal, ready for JSON. */
function eventPayload(event: unknown): unknown {
	if (!isRecord(event)) return event;
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(event)) {
		const value = event[key];
		if (value instanceof AbortSignal) continue;
		copy[key] = value;
	}
	return copy;
}

function replaceRecord(target: Record<string, unknown>, source: Record<string, unknown>): void {
	for (const key of Object.keys(target)) {
		if (source[key] === undefined) delete target[key];
	}
	for (const key of Object.keys(source)) target[key] = source[key];
}

/**
 * Write a handler's in-place event mutations back into the native event, keeping the identity of the
 * objects and arrays the native caller still holds (e.g. `event.input` of tool_call, `event.headers`).
 */
function applyEventPatch(target: unknown, patched: unknown, failures: string[]): void {
	if (!isRecord(target) || !isRecord(patched)) return;
	for (const key of Object.keys(patched)) {
		const next = patched[key];
		const current = target[key];
		if (current instanceof AbortSignal || jsonKey(current) === jsonKey(next)) continue;
		try {
			if (Array.isArray(current) && Array.isArray(next)) {
				// Unchanged elements keep their identity (the runner compares context messages by identity).
				const merged: unknown[] = [];
				for (let i = 0; i < next.length; i++) {
					merged.push(i < current.length && jsonKey(current[i]) === jsonKey(next[i]) ? current[i] : next[i]);
				}
				current.length = 0;
				for (const item of merged) current.push(item);
			} else if (isRecord(current) && isRecord(next)) {
				replaceRecord(current, next);
			} else {
				target[key] = next;
			}
		} catch (error) {
			// Read-only (getter) properties keep their native value.
			failures.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	for (const key of Object.keys(target)) {
		const current = target[key];
		if (patched[key] === undefined && current !== undefined && typeof current !== "function") {
			if (!(current instanceof AbortSignal)) delete target[key];
		}
	}
}

function stringList(value: unknown): string[] {
	const result: string[] = [];
	if (!Array.isArray(value)) return result;
	for (const item of value) if (typeof item === "string") result.push(item);
	return result;
}

function sanitizeToolInfo(tool: unknown): unknown {
	if (!isRecord(tool)) return tool;
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(tool)) {
		const value = tool[key];
		if (typeof value !== "function") copy[key] = value;
	}
	return copy;
}


/**
 * What a handler can read synchronously, from the ctx the runner passed and the extension's own `pi`. `wanted` leaves
 * out the fields the extension is known not to read, before they are collected or serialized.
 */
export function buildCtxSnapshot(
	ctx: ExtensionContext | undefined,
	pi: ExtensionAPI | undefined,
	flagNames: readonly string[],
	wanted?: ReadonlySet<string>,
): CtxSnapshot {
	const snapshot: CtxSnapshot = {};
	const wants = (field: string): boolean => wanted === undefined || wanted.has(field);
	if (ctx) {
		if (wants("cwd")) {
			const cwd = attempt(() => ctx.cwd);
			if (typeof cwd === "string") snapshot.cwd = cwd;
		}
		if (wants("mode")) {
			const mode = attempt(() => ctx.mode);
			if (typeof mode === "string") snapshot.mode = mode;
		}
		if (wants("hasUI")) {
			const hasUI = attempt(() => ctx.hasUI);
			if (typeof hasUI === "boolean") snapshot.hasUI = hasUI;
		}
		if (wants("model")) snapshot.model = attempt(() => ctx.model) ?? null;
		if (wants("scopedModels")) {
			const scoped = attempt((): unknown[] => ctx.scopedModels.map((model): unknown => model));
			if (scoped !== undefined) snapshot.scopedModels = scoped;
		}
		if (wants("thinkingLevel")) {
			const thinkingLevel = attempt(() => ctx.thinkingLevel);
			if (typeof thinkingLevel === "string") snapshot.thinkingLevel = thinkingLevel;
		}
		if (wants("isIdle")) {
			const isIdle = attempt(() => ctx.isIdle());
			if (typeof isIdle === "boolean") snapshot.isIdle = isIdle;
		}
		if (wants("isProjectTrusted")) {
			const trusted = attempt(() => ctx.isProjectTrusted());
			if (typeof trusted === "boolean") snapshot.isProjectTrusted = trusted;
		}
		if (wants("hasPendingMessages")) {
			const pending = attempt(() => ctx.hasPendingMessages());
			if (typeof pending === "boolean") snapshot.hasPendingMessages = pending;
		}
		if (wants("contextUsage")) snapshot.contextUsage = attempt(() => ctx.getContextUsage()) ?? null;
		if (wants("systemPrompt")) {
			const systemPrompt = attempt(() => ctx.getSystemPrompt());
			if (typeof systemPrompt === "string") snapshot.systemPrompt = systemPrompt;
		}
	}
	if (pi) {
		if (wants("sessionName")) {
			const sessionName = attempt(() => pi.getSessionName());
			snapshot.sessionName = typeof sessionName === "string" ? sessionName : "";
		}
		if (wants("activeTools")) {
			const active = attempt(() => pi.getActiveTools());
			if (Array.isArray(active)) snapshot.activeTools = stringList(active);
		}
		if (wants("allTools")) {
			const all = attempt(() => pi.getAllTools());
			if (Array.isArray(all)) {
				const tools: unknown[] = [];
				for (const tool of all) tools.push(sanitizeToolInfo(tool));
				snapshot.allTools = tools;
			}
		}
		if (wants("commands")) {
			const commands = attempt(() => pi.getCommands());
			if (Array.isArray(commands)) snapshot.commands = commands.slice();
		}
		if (wants("settings")) {
			const settings = attempt(() => pi.getSettings());
			if (settings !== undefined) snapshot.settings = settings;
		}
		if (wants("thinkingLevel") && snapshot.thinkingLevel === undefined) {
			const thinking = attempt(() => pi.getThinkingLevel());
			if (typeof thinking === "string") snapshot.thinkingLevel = thinking;
		}
		const flags: Record<string, boolean | string> = {};
		for (const name of flagNames) {
			const value = attempt(() => pi.getFlag(name));
			if (typeof value === "boolean" || typeof value === "string") flags[name] = value;
		}
		snapshot.flags = flags;
	} else if (ctx && wants("sessionName")) {
		const name = attempt(() => ctx.sessionManager.getSessionName());
		snapshot.sessionName = typeof name === "string" ? name : "";
	}
	return snapshot;
}

function arg(args: unknown[], index: number): unknown {
	return index < args.length ? args[index] : undefined;
}

/**
 * An optional parameter's argument: JSON has no undefined, so an absent argument the host could not leave out (one
 * before a present one) arrives as null. Pi's optional parameters (`opts?: {...}`) do not take null, and the native
 * build checks the cast below against the declared type, so null becomes undefined here.
 */
function optionalArg(args: unknown[], index: number): unknown {
	const value = arg(args, index);
	return value === null ? undefined : value;
}

/**
 * Options with the action's AbortSignal: the host cannot send the extension's signal, so it sends `action_cancel`
 * when that signal aborts, and the dialog or completion here gets a signal of its own that aborts then.
 */
function withSignal(options: unknown, signal: AbortSignal | undefined): unknown {
	if (!signal) return options;
	const out: Record<string, unknown> = {};
	if (isRecord(options)) for (const key of Object.keys(options)) out[key] = options[key];
	out.signal = signal;
	return out;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}


/**
 * Perform a reverse action the way the in-process extension would have: pi.* actions on its own `pi` (the one
 * Pi's loader gave the factory), ctx.* actions on the context of the issuing call.
 */
export async function runSidecarAction(
	name: string,
	args: unknown[],
	ctx: ExtensionContext | undefined,
	pi: ExtensionAPI | undefined,
	signal?: AbortSignal,
): Promise<unknown> {
	if (!name.startsWith("ctx.") && !name.startsWith("modelRegistry.")) {
		if (!pi) throw new Error(`Action ${name} has no extension API to run on`);
		switch (name) {
			case "sendMessage":
				pi.sendMessage(
					arg(args, 0) as Parameters<ExtensionAPI["sendMessage"]>[0],
					optionalArg(args, 1) as Parameters<ExtensionAPI["sendMessage"]>[1],
				);
				return null;
			case "sendUserMessage":
				pi.sendUserMessage(
					arg(args, 0) as Parameters<ExtensionAPI["sendUserMessage"]>[0],
					optionalArg(args, 1) as Parameters<ExtensionAPI["sendUserMessage"]>[1],
				);
				return null;
			case "appendEntry":
				pi.appendEntry(String(arg(args, 0)), arg(args, 1));
				return null;
			case "appendUsage":
				pi.appendUsage(arg(args, 0) as Parameters<ExtensionAPI["appendUsage"]>[0]);
				return null;
			case "setSessionName":
				pi.setSessionName(String(arg(args, 0)));
				return null;
			case "setLabel":
				pi.setLabel(String(arg(args, 0)), optionalString(arg(args, 1)));
				return null;
			case "setActiveTools":
				pi.setActiveTools(stringList(arg(args, 0)));
				return null;
			case "setModel":
				return pi.setModel(arg(args, 0) as Parameters<ExtensionAPI["setModel"]>[0]);
			case "setThinkingLevel":
				pi.setThinkingLevel(arg(args, 0) as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
				return null;
			case "registerProvider":
				pi.registerProvider(String(arg(args, 0)), arg(args, 1) as ProviderConfig);
				return null;
			case "unregisterProvider":
				pi.unregisterProvider(String(arg(args, 0)));
				return null;
			case "unregisterVirtualModel":
				pi.unregisterVirtualModel(String(arg(args, 0)), String(arg(args, 1)));
				return null;
			case "registerMcpServer":
				pi.registerMcpServer(String(arg(args, 0)), arg(args, 1) as McpServerConfig);
				return null;
			case "unregisterMcpServer":
				pi.unregisterMcpServer(String(arg(args, 0)));
				return null;
			default:
				throw new Error(`Unknown action: ${name}`);
		}
	}

	if (!ctx) throw new Error(`No extension context is available for ${name}`);
	const context = ctx;
	switch (name) {
		case "ctx.abort":
			context.abort();
			return null;
		case "ctx.shutdown":
			context.shutdown();
			return null;
		case "ctx.compact": {
			const options = arg(args, 0);
			context.compact(isRecord(options) ? { customInstructions: optionalString(options.customInstructions) } : undefined);
			return null;
		}
		case "ctx.ui.select":
			return context.ui.select(
				String(arg(args, 0)),
				stringList(arg(args, 1)),
				withSignal(optionalArg(args, 2), signal) as Parameters<ExtensionContext["ui"]["select"]>[2],
			);
		case "ctx.ui.confirm":
			return context.ui.confirm(
				String(arg(args, 0)),
				String(arg(args, 1)),
				withSignal(optionalArg(args, 2), signal) as Parameters<ExtensionContext["ui"]["confirm"]>[2],
			);
		case "ctx.ui.input":
			return context.ui.input(
				String(arg(args, 0)),
				optionalString(arg(args, 1)),
				withSignal(optionalArg(args, 2), signal) as Parameters<ExtensionContext["ui"]["input"]>[2],
			);
		case "ctx.ui.editor":
			return context.ui.editor(String(arg(args, 0)), optionalString(arg(args, 1)));
		case "ctx.ui.notify": {
			const type = arg(args, 1);
			context.ui.notify(
				String(arg(args, 0)),
				type === "info" || type === "warning" || type === "error" ? type : undefined,
			);
			return null;
		}
		case "ctx.ui.setStatus":
			context.ui.setStatus(String(arg(args, 0)), optionalString(arg(args, 1)));
			return null;
		case "ctx.ui.setWorkingMessage":
			context.ui.setWorkingMessage(optionalString(arg(args, 0)));
			return null;
		case "ctx.ui.setWorkingVisible":
			context.ui.setWorkingVisible(arg(args, 0) === true);
			return null;
		case "ctx.ui.setWorkingIndicator":
			context.ui.setWorkingIndicator(optionalArg(args, 0) as Parameters<ExtensionContext["ui"]["setWorkingIndicator"]>[0]);
			return null;
		case "ctx.ui.setHiddenThinkingLabel":
			context.ui.setHiddenThinkingLabel(optionalString(arg(args, 0)));
			return null;
		case "ctx.ui.setWidget": {
			const content = arg(args, 1);
			context.ui.setWidget(
				String(arg(args, 0)),
				Array.isArray(content) ? stringList(content) : undefined,
				optionalArg(args, 2) as Parameters<ExtensionContext["ui"]["setWidget"]>[2],
			);
			return null;
		}
		case "ctx.ui.setTitle":
			context.ui.setTitle(String(arg(args, 0)));
			return null;
		case "ctx.ui.pasteToEditor":
			context.ui.pasteToEditor(String(arg(args, 0)));
			return null;
		case "ctx.ui.setEditorText":
			context.ui.setEditorText(String(arg(args, 0)));
			return null;
		case "ctx.ui.setToolsExpanded":
			context.ui.setToolsExpanded(arg(args, 0) === true);
			return null;
		case "ctx.executeTool": {
			const toolCtx = context as ExtensionToolContext;
			if (typeof toolCtx.executeTool !== "function") throw new Error("ctx.executeTool is only available in tools");
			return toolCtx.executeTool(String(arg(args, 0)), arg(args, 1));
		}
		case "ctx.waitForIdle":
			await commandContext(context, name).waitForIdle();
			return null;
		case "ctx.newSession":
			return commandContext(context, name).newSession(
				optionalArg(args, 0) as Parameters<ExtensionCommandContext["newSession"]>[0],
			);
		case "ctx.fork":
			return commandContext(context, name).fork(
				String(arg(args, 0)),
				optionalArg(args, 1) as Parameters<ExtensionCommandContext["fork"]>[1],
			);
		case "ctx.navigateTree":
			return commandContext(context, name).navigateTree(
				String(arg(args, 0)),
				optionalArg(args, 1) as Parameters<ExtensionCommandContext["navigateTree"]>[1],
			);
		case "ctx.switchSession":
			return commandContext(context, name).switchSession(
				String(arg(args, 0)),
				optionalArg(args, 1) as Parameters<ExtensionCommandContext["switchSession"]>[1],
			);
		case "ctx.reload":
			await commandContext(context, name).reload();
			return null;
		case "modelRegistry.complete":
			return context.modelRegistry.complete(
				arg(args, 0) as Parameters<ExtensionContext["modelRegistry"]["complete"]>[0],
				arg(args, 1) as Parameters<ExtensionContext["modelRegistry"]["complete"]>[1],
				withSignal(optionalArg(args, 2), signal) as Parameters<ExtensionContext["modelRegistry"]["complete"]>[2],
			);
		case "modelRegistry.getApiKeyAndHeaders":
			return context.modelRegistry.getApiKeyAndHeaders(
				arg(args, 0) as Parameters<ExtensionContext["modelRegistry"]["getApiKeyAndHeaders"]>[0],
			);
		case "modelRegistry.getApiKeyForProvider":
			return context.modelRegistry.getApiKeyForProvider(String(arg(args, 0)));
		default:
			throw new Error(`Unknown action: ${name}`);
	}
}

function commandContext(ctx: ExtensionContext, action: string): ExtensionCommandContext {
	const commandCtx = ctx as ExtensionCommandContext;
	if (typeof commandCtx.waitForIdle !== "function") throw new Error(`${action} is only available in commands`);
	return commandCtx;
}


// ============================================================================
// Connection to the host (one per native process)
// ============================================================================

const TOOL_EXPOSURES: readonly string[] = ["direct", "model-only", "codemode", "deferred", "hidden"];

interface ImportOutcome {
	kind: string;
	extension: ExtensionDescriptor | undefined;
}

/** pi.events notifications that arrive while the extension is still loading in the host (before its factory runs). */
interface EarlyBusTraffic {
	channels: string[];
	emits: Array<{ channel: string; data: unknown }>;
}

/** `pi.on` with an event name known only at run time. */
interface DynamicEventSubscriber {
	on(event: string, handler: HandlerFn): () => void;
}

/** The host index of an extension that has not been imported yet. */
const UNSTARTED = -1;

/** What an extension registered, without the values that differ between two runs of the same factory. */
function registrationsText(descriptor: ExtensionDescriptor): string {
	return JSON.stringify([
		descriptor.handlers.map((group) => [group.event, group.ids.length]),
		descriptor.tools,
		descriptor.commands,
		descriptor.flags,
		descriptor.providers,
		descriptor.mcpServers,
	]);
}

class SidecarConnection {
	private readonly command: string;
	private readonly args: string[];
	private stdin: Writable | undefined;
	private child: ChildProcessWithoutNullStreams | undefined;
	private referenced = false;
	private running = false;
	private exitCode: number | null = null;
	private exitPromise: Promise<void> | undefined;
	private resolveExit: (() => void) | undefined;
	private killChild: ((signal: NodeJS.Signals) => void) | undefined;
	private stdoutBuffer = "";
	private stderrBuffer = "";
	private nextId = 1;
	private readonly pending = new Map<string, PendingCall>();
	private reloadCaller: string | undefined;
	private retired = false;
	private retireTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly bindings = new Map<number, ExtensionBinding>();
	private readonly early = new Map<number, EarlyBusTraffic>();
	private lastCtx: ExtensionContext | undefined;
	// Snapshot deltas: the host merges, so a field is sent only when it changed.
	private readonly sentFields = new Map<string, string>();
	private sentTheme: ExtensionContext["ui"]["theme"] | undefined;
	private sentSessionId = "";
	private sentEntryCount = 0;
	private sentLeafId: string | null | undefined = undefined;
	private sentSessionFile: string | undefined = undefined;
	private sentModelCatalog = "";
	private readonly actionControllers = new Map<string, AbortController>();

	/** `args` is empty for a plugin executable, and names the host script for Node. */
	constructor(command: string, args: string[]) {
		this.command = command;
		this.args = args;
	}

	private start(): void {
		// Pi's CLI enables Node's compile cache before loading its runtime. Our host
		// is a single module, so enable it before Node parses the entry point.
		// Keep the setting local to the host process tree and honor user overrides.
		const env: NodeJS.ProcessEnv =
			this.args.length > 0 && process.env.NODE_COMPILE_CACHE === undefined && process.env.NODE_DISABLE_COMPILE_CACHE !== "1"
				? { ...process.env, NODE_COMPILE_CACHE: path.join(tmpdir(), "node-compile-cache") }
				: process.env;
		const child = spawn(this.command, this.args, {
			cwd: process.cwd(),
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const stdout: Readable = child.stdout;
		const stderr: Readable = child.stderr;
		this.stdin = child.stdin;
		this.child = child;
		this.running = true;
		this.exitPromise = new Promise<void>((resolve) => {
			this.resolveExit = resolve;
		});
		this.killChild = (signal: NodeJS.Signals) => {
			child.kill(signal);
		};
		stdout.setEncoding("utf8");
		stderr.setEncoding("utf8");
		stdout.on("data", (chunk: string) => {
			this.onStdout(chunk);
		});
		stderr.on("data", (chunk: string) => {
			this.onStderrChunk(chunk);
		});
		child.stdin.on("error", () => {
			// EPIPE after the host exited; the exit handler reports it.
		});
		child.on("error", (error: Error) => {
			this.onExit(null, `failed to start (${[this.command, ...this.args].join(" ")}): ${error.message}`);
		});
		child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
			this.onExit(code, signal ? `killed by ${signal}` : `exited with code ${String(code)}`);
		});
		// The host must not keep this process alive on its own: it is referenced only while a request waits.
		// Only the child itself is unreferenced, not its pipes: the native runtime has no per-pipe ref/unref
		// (the child's reference covers its pipes there). Under Node the open pipes still keep the process
		// alive, so the worker shuts the host down explicitly (shutdownExtensionSidecar()) when it is done.
		child.unref();
	}

	isRunning(): boolean {
		return this.running;
	}

	hasExited(): boolean {
		return this.child !== undefined && !this.running;
	}

	/** The host starts with its first import. */
	async importPath(modulePath: string, cwd: string, context: string[] | undefined): Promise<ImportOutcome> {
		if (this.retired) throw new Error("Extension host was unloaded");
		if (this.child === undefined) this.start();
		const params: ImportParams = { protocol: EXT_HOST_PROTOCOL, cwd, path: modulePath, flags: {} };
		if (context !== undefined) params.context = context;
		const result = await this.request("import", params, undefined, undefined);
		if (!isRecord(result)) throw new Error("Malformed import result from the extension host");
		const kind = readString(result, "kind") ?? "error";
		const ext = readNumber(result, "ext");
		if (kind !== "ok" && ext !== undefined) this.early.delete(ext);
		if (kind === "no-factory") return { kind, extension: undefined };
		if (kind !== "ok" || !isRecord(result.extension)) {
			throw new Error(readString(result, "message") ?? `Extension host could not load ${modulePath}`);
		}
		return { kind, extension: result.extension as unknown as ExtensionDescriptor };
	}

	/** Mirror a host-side extension into the real `pi` Pi's loader passed to the factory. */
	bind(descriptor: ExtensionDescriptor, pi: ExtensionAPI, context: string[] | undefined): void {
		const binding = new ExtensionBinding(this, descriptor.ext, descriptor.path, pi, context);
		this.bindings.set(descriptor.ext, binding);
		binding.apply(descriptor, true);
		this.replayEarly(binding);
	}

	/**
	 * Register what a plugin's manifest says it registers. Its first call starts the host, if no other extension has,
	 * and imports it there. The descriptor it returns then replaces the manifest's.
	 */
	bindLater(plugin: PluginEntry, modulePath: string, cwd: string, pi: ExtensionAPI): void {
		const recorded = plugin.descriptor;
		const binding = new ExtensionBinding(this, UNSTARTED, modulePath, pi, plugin.context);
		// Ids of a host's handlers are positive, so the recorded ones cannot be taken for them.
		let placeholder = 0;
		const handlers: ExtensionDescriptor["handlers"] = [];
		for (const group of recorded.handlers) {
			const ids: number[] = [];
			for (const _id of group.ids) {
				placeholder -= 1;
				ids.push(placeholder);
			}
			handlers.push({ event: group.event, ids });
		}
		binding.apply(
			{
				ext: UNSTARTED,
				path: modulePath,
				resolvedPath: modulePath,
				sourceInfo: recorded.sourceInfo,
				handlers,
				tools: recorded.tools,
				commands: recorded.commands,
				flags: recorded.flags,
				providers: recorded.providers,
				mcpServers: recorded.mcpServers,
				unsupported: recorded.unsupported,
			},
			true,
		);
		for (const channel of plugin.channels) binding.subscribe(channel);
		binding.begin = async () => {
			const outcome = await this.importPath(modulePath, cwd, plugin.context);
			const actual = outcome.extension;
			if (!actual) throw new Error(`Extension does not export a valid factory function: ${modulePath}`);
			this.bindings.set(actual.ext, binding);
			binding.adopt(actual, registrationsText(recorded) !== registrationsText(actual));
			this.replayEarly(binding);
		};
	}

	private replayEarly(binding: ExtensionBinding): void {
		const early = this.early.get(binding.ext);
		this.early.delete(binding.ext);
		if (early) {
			for (const channel of early.channels) binding.subscribe(channel);
			for (const emit of early.emits) binding.emit(emit.channel, emit.data);
		}
	}

	// ------------------------------------------------------------------------
	// Transport
	// ------------------------------------------------------------------------

	write(message: Record<string, unknown>): void {
		const stdin = this.stdin;
		if (!this.running || !stdin) return;
		stdin.write(`${JSON.stringify(message)}\n`);
	}

	private allocateId(): string {
		const id = `n${String(this.nextId)}`;
		this.nextId += 1;
		return id;
	}

	private updateReference(): void {
		const child = this.child;
		if (!child) return;
		const wanted = this.running && this.pending.size > 0;
		if (wanted && !this.referenced) child.ref();
		if (!wanted && this.referenced) child.unref();
		this.referenced = wanted;
	}

	request(
		method: string,
		params: unknown,
		onUpdate: ((partial: unknown) => void) | undefined,
		ctx: ExtensionContext | undefined,
	): Promise<unknown> {
		return this.sendRequest(this.allocateId(), method, params, onUpdate, ctx);
	}

	private sendRequest(
		id: string,
		method: string,
		params: unknown,
		onUpdate: ((partial: unknown) => void) | undefined,
		ctx: ExtensionContext | undefined,
	): Promise<unknown> {
		if (!this.running) {
			return Promise.reject(new Error(`Extension host is not running (${this.exitDescription()})`));
		}
		const promise = new Promise<unknown>((resolve, reject) => {
			this.pending.set(id, { resolve, reject, onUpdate, ctx });
		});
		this.updateReference();
		this.write({ id, method, params });
		return promise;
	}

	/** A request whose AbortSignals turn into `cancel` notifications while it runs. */
	async requestWithSignals(
		method: string,
		build: () => unknown,
		signals: Array<AbortSignal | undefined>,
		onUpdate: ((partial: unknown) => void) | undefined,
		ctx: ExtensionContext | undefined,
	): Promise<unknown> {
		const id = this.allocateId();
		const params = build();
		const onAbort = () => {
			this.write({ notify: "cancel", id });
		};
		for (const signal of signals) if (signal && !signal.aborted) signal.addEventListener("abort", onAbort);
		try {
			return await this.sendRequest(id, method, params, onUpdate, ctx);
		} finally {
			for (const signal of signals) if (signal) signal.removeEventListener("abort", onAbort);
		}
	}

	private exitDescription(): string {
		return this.exitCode === null ? "not started" : `exit code ${String(this.exitCode)}`;
	}

	private onStdout(chunk: string): void {
		this.stdoutBuffer += chunk;
		let newline = this.stdoutBuffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.stdoutBuffer.slice(0, newline);
			this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
			// The wire is input this process does not control: a message that does not fit the protocol types (a
			// checked conversion natively) is reported, never allowed to end the process from a stream listener.
			try {
				this.onLine(line);
			} catch (error) {
				this.emitStderr(`(protocol) ${error instanceof Error ? error.message : String(error)}: ${line.slice(0, 200)}`);
			}
			newline = this.stdoutBuffer.indexOf("\n");
		}
	}

	private onStderrChunk(chunk: string): void {
		this.stderrBuffer += chunk;
		let newline = this.stderrBuffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.stderrBuffer.slice(0, newline);
			this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
			this.emitStderr(line);
			newline = this.stderrBuffer.indexOf("\n");
		}
	}

	emitStderr(line: string): void {
		emitHostStderr(line);
	}

	private onLine(line: string): void {
		if (line.length === 0) return;
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			// Something in the host wrote to fd 1 directly (e.g. a child process with inherited stdio).
			this.emitStderr(`(stdout) ${line}`);
			return;
		}
		if (!isRecord(message)) {
			this.emitStderr(`(stdout) ${line}`);
			return;
		}
		const notifyKind = message.notify;
		if (typeof notifyKind === "string") {
			this.onNotify(notifyKind, message);
			return;
		}
		const id = message.id;
		if (typeof id !== "string") {
			this.emitStderr(`(stdout) ${line}`);
			return;
		}
		const method = message.method;
		if (typeof method === "string") {
			this.onHostRequest(id, method, message.params);
			return;
		}
		const call = this.pending.get(id);
		if (!call) return;
		this.pending.delete(id);
		this.updateReference();
		if (message.error !== undefined) call.reject(toError(message.error));
		else call.resolve(message.result);
		if (id === this.reloadCaller) {
			this.reloadCaller = undefined;
			if (this.retired) void this.dispose();
		}
	}

	private earlyTraffic(ext: number): EarlyBusTraffic {
		let early = this.early.get(ext);
		if (!early) {
			early = { channels: [], emits: [] };
			this.early.set(ext, early);
		}
		return early;
	}

	private onNotify(kind: string, message: Record<string, unknown>): void {
		switch (kind) {
			case "tool_update": {
				const id = message.id;
				const call = typeof id === "string" ? this.pending.get(id) : undefined;
				if (call && call.onUpdate) call.onUpdate(message.partial);
				return;
			}
			case "action_cancel": {
				const id = message.id;
				const controller = typeof id === "string" ? this.actionControllers.get(id) : undefined;
				if (controller) controller.abort();
				return;
			}
			case "extensions_changed":
				for (const item of readArray(message, "extensions")) {
					if (!isRecord(item)) continue;
					const descriptor = item as unknown as ExtensionDescriptor;
					const binding = this.bindings.get(descriptor.ext);
					if (binding) binding.apply(descriptor, false);
				}
				return;
			case "bus_subscribe": {
				const ext = readNumber(message, "ext");
				const channel = readString(message, "channel");
				if (ext === undefined || channel === undefined) return;
				const binding = this.bindings.get(ext);
				if (binding) binding.subscribe(channel);
				else this.earlyTraffic(ext).channels.push(channel);
				return;
			}
			case "bus_emit": {
				const ext = readNumber(message, "ext");
				const channel = readString(message, "channel");
				if (ext === undefined || channel === undefined) return;
				const binding = this.bindings.get(ext);
				if (binding) binding.emit(channel, message.data);
				else this.earlyTraffic(ext).emits.push({ channel, data: message.data });
				return;
			}
			default:
				this.emitStderr(`(protocol) ignored notification ${kind}`);
		}
	}

	private onHostRequest(id: string, method: string, params: unknown): void {
		if (method !== "action" || !isRecord(params)) {
			this.write({ id, error: { message: `Unknown method: ${method}` } });
			return;
		}
		const name = String(params.name);
		const args = readArray(params, "args");
		const ext = readNumber(params, "ext");
		const binding = ext === undefined ? undefined : this.bindings.get(ext);
		const call = params.call;
		const pendingCall = typeof call === "string" ? this.pending.get(call) : undefined;
		// A ctx captured by the extension keeps working after its call ended, as in-process (runner ctx are live).
		let ctx = pendingCall ? pendingCall.ctx : undefined;
		if (!ctx && binding) ctx = binding.lastCtx;
		if (!ctx) ctx = this.lastCtx;
		// The host forwards its extension's AbortSignal as `action_cancel` for this id (dialogs, complete).
		const controller = new AbortController();
		this.actionControllers.set(id, controller);
		// A command can replace its own session. Detach its host with the others but let the
		// command return before closing its pipes. Bound that wait after replying to the action.
		const replaces = name === "ctx.reload" || name === "ctx.newSession" || name === "ctx.fork" || name === "ctx.switchSession";
		const reload = replaces && typeof call === "string" && pendingCall !== undefined;
		if (reload) this.reloadCaller = call;
		const reply = (message: Record<string, unknown>) => {
			this.actionControllers.delete(id);
			this.write(message);
			if (reload && this.reloadCaller === call) {
				if (this.retired) this.retireTimer = setTimeout(() => { void this.dispose(); }, 2000);
				else this.reloadCaller = undefined;
			}
		};
		// Started synchronously, so actions take effect in the order the host issued them.
		runSidecarAction(name, args, ctx, binding ? binding.pi : undefined, controller.signal).then(
			(result: unknown) => reply({ id, result: result === undefined ? null : result }),
			(error: unknown) => reply({ id, error: errorToWire(error) }),
		);
	}

	private onExit(code: number | null, description: string): void {
		if (!this.running && this.exitCode !== null) return;
		if (this.retireTimer !== undefined) clearTimeout(this.retireTimer);
		this.reloadCaller = undefined;
		this.running = false;
		this.exitCode = code === null ? -1 : code;
		if (this.stderrBuffer.length > 0) {
			this.emitStderr(this.stderrBuffer);
			this.stderrBuffer = "";
		}
		const error = new Error(`Extension host ${description}`);
		for (const call of this.pending.values()) call.reject(error);
		this.pending.clear();
		this.updateReference();
		const resolveExit = this.resolveExit;
		if (resolveExit) resolveExit();
	}

	async retire(): Promise<void> {
		this.retired = true;
		if (this.reloadCaller === undefined) await this.dispose();
	}

	async dispose(): Promise<void> {
		this.retired = true;
		this.reloadCaller = undefined;
		if (this.retireTimer !== undefined) clearTimeout(this.retireTimer);
		const exited = this.exitPromise;
		if (!this.running || !exited) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = (ms: number) =>
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, ms);
			});
		try {
			await Promise.race([this.request("shutdown", undefined, undefined, undefined).then(() => exited), timeout(2000)]);
		} catch {
			// The host exited before answering.
		}
		if (timer !== undefined) clearTimeout(timer);
		if (this.running) {
			const stdin = this.stdin;
			if (stdin) stdin.end();
			await Promise.race([exited, timeout(1000)]);
			if (timer !== undefined) clearTimeout(timer);
		}
		const kill = this.killChild;
		if (this.running && kill) {
			kill("SIGKILL");
			await Promise.race([exited, timeout(1000)]);
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	// ------------------------------------------------------------------------
	// Context snapshots
	// ------------------------------------------------------------------------

	private fieldChanged(key: string, value: unknown): boolean {
		const text = jsonKey(value);
		if (this.sentFields.get(key) === text) return false;
		this.sentFields.set(key, text);
		return true;
	}

	snapshot(ctx: ExtensionContext | undefined, binding: ExtensionBinding): CtxSnapshot {
		if (ctx) {
			this.lastCtx = ctx;
			binding.lastCtx = ctx;
		}
		const context = binding.context;
		const wanted = context ? new Set(context) : undefined;
		const full = buildCtxSnapshot(ctx, binding.pi, binding.flagNames(), wanted);
		const delta: CtxSnapshot = {};
		if (full.cwd !== undefined && this.fieldChanged("cwd", full.cwd)) delta.cwd = full.cwd;
		if (full.mode !== undefined && this.fieldChanged("mode", full.mode)) delta.mode = full.mode;
		if (full.hasUI !== undefined && this.fieldChanged("hasUI", full.hasUI)) delta.hasUI = full.hasUI;
		if (full.model !== undefined && this.fieldChanged("model", full.model)) delta.model = full.model;
		if (full.scopedModels !== undefined && this.fieldChanged("scopedModels", full.scopedModels))
			delta.scopedModels = full.scopedModels;
		if (full.thinkingLevel !== undefined && this.fieldChanged("thinkingLevel", full.thinkingLevel))
			delta.thinkingLevel = full.thinkingLevel;
		if (full.isIdle !== undefined && this.fieldChanged("isIdle", full.isIdle)) delta.isIdle = full.isIdle;
		if (full.isProjectTrusted !== undefined && this.fieldChanged("isProjectTrusted", full.isProjectTrusted))
			delta.isProjectTrusted = full.isProjectTrusted;
		if (full.hasPendingMessages !== undefined && this.fieldChanged("hasPendingMessages", full.hasPendingMessages))
			delta.hasPendingMessages = full.hasPendingMessages;
		if (full.contextUsage !== undefined && this.fieldChanged("contextUsage", full.contextUsage))
			delta.contextUsage = full.contextUsage;
		if (full.systemPrompt !== undefined && this.fieldChanged("systemPrompt", full.systemPrompt))
			delta.systemPrompt = full.systemPrompt;
		if (full.sessionName !== undefined && this.fieldChanged("sessionName", full.sessionName))
			delta.sessionName = full.sessionName;
		if (full.activeTools !== undefined && this.fieldChanged("activeTools", full.activeTools))
			delta.activeTools = full.activeTools;
		if (full.allTools !== undefined && this.fieldChanged("allTools", full.allTools)) delta.allTools = full.allTools;
		if (full.commands !== undefined && this.fieldChanged("commands", full.commands)) delta.commands = full.commands;
		if (full.settings !== undefined && this.fieldChanged("settings", full.settings)) delta.settings = full.settings;
		// Flag values belong to one extension's runtime in the host.
		if (full.flags !== undefined && this.fieldChanged(`flags:${String(binding.ext)}`, full.flags))
			delta.flags = full.flags;
		if (!wanted || wanted.has("models")) this.modelCatalog(ctx, delta);
		if (!wanted || wanted.has("theme")) this.themeSnapshot(ctx, delta);
		if (!wanted || wanted.has("session")) {
			const session = this.sessionSnapshot(ctx);
			if (session) delta.session = session;
		}
		return delta;
	}

	/**
	 * The model catalog for the host's ctx.modelRegistry (getAll, getAvailable, find, hasConfiguredAuth). It changes
	 * rarely and is large, so a cheap key (the provider/id lists) decides whether to send it, not its JSON.
	 */
	private modelCatalog(ctx: ExtensionContext | undefined, delta: CtxSnapshot): void {
		if (!ctx) return;
		const registry = attempt(() => ctx.modelRegistry);
		if (!registry) return;
		const all = attempt(() => registry.getAll()) ?? [];
		const available = attempt(() => registry.getAvailable()) ?? [];
		const availableKeys: string[] = [];
		for (const model of available) availableKeys.push(`${model.provider}/${model.id}`);
		let key = `${String(all.length)}|${availableKeys.join(",")}|`;
		for (const model of all) key += `${model.provider}/${model.id},`;
		if (key === this.sentModelCatalog) return;
		this.sentModelCatalog = key;
		const models: unknown[] = [];
		for (const model of all) models.push(model);
		delta.models = models;
		delta.availableModels = availableKeys;
	}

	private themeSnapshot(ctx: ExtensionContext | undefined, delta: CtxSnapshot): void {
		const theme = ctx ? attempt(() => ctx.ui.theme) : undefined;
		if (!theme || theme === this.sentTheme) return;
		this.sentTheme = theme;
		const snapshot: ThemeSnapshot = {};
		if (theme.name !== undefined) snapshot.name = theme.name;
		if (this.args.length === 0) {
			const styles: Record<string, string> = {
				bold: theme.bold("\0"),
				italic: theme.italic("\0"),
				underline: theme.underline("\0"),
				inverse: theme.inverse("\0"),
				strikethrough: theme.strikethrough("\0"),
			};
			for (const [token, { slot }] of Object.entries(THEME_TOKENS)) {
				styles[token] = slot === "background" ? theme.bg(token as ThemeBg, "\0") : theme.fg(token as ThemeColor, "\0");
			}
			snapshot.styles = styles;
		}
		delta.theme = snapshot;
	}

	private sessionSnapshot(ctx: ExtensionContext | undefined): SessionSnapshot | undefined {
		if (!ctx) return undefined;
		const manager = attempt(() => ctx.sessionManager);
		if (!manager) return undefined;
		const id = attempt(() => manager.getSessionId()) ?? "";
		const leafId = attempt(() => manager.getLeafId()) ?? null;
		const file = attempt(() => manager.getSessionFile());
		const sameSession = id === this.sentSessionId;
		// Entries are append-only; a copy of the list is cheap next to the IPC round trip.
		const entries = attempt(() => manager.getEntries()) ?? [];
		if (
			sameSession &&
			entries.length === this.sentEntryCount &&
			leafId === this.sentLeafId &&
			file === this.sentSessionFile
		) {
			return undefined;
		}
		let from = this.sentEntryCount;
		let header: unknown;
		if (!sameSession || entries.length < from) {
			from = 0;
			header = attempt(() => manager.getHeader()) ?? undefined;
		}
		const fresh: unknown[] = [];
		for (let i = from; i < entries.length; i++) fresh.push(entries[i]);
		this.sentSessionId = id;
		this.sentEntryCount = entries.length;
		this.sentLeafId = leafId;
		this.sentSessionFile = file;
		const snapshot: SessionSnapshot = { id, leafId, from, entries: fresh };
		if (header !== undefined && header !== null) snapshot.header = header;
		if (file !== undefined) snapshot.file = file;
		const dir = attempt(() => manager.getSessionDir());
		if (typeof dir === "string") snapshot.dir = dir;
		const cwd = attempt(() => manager.getCwd());
		if (typeof cwd === "string") snapshot.cwd = cwd;
		return snapshot;
	}
}

// ============================================================================
// One host-side extension mirrored into one native `pi`
// ============================================================================

/** One pi.on() subscription and the host's id for its handler, which a lazy extension learns when it starts. */
interface HandlerSlot {
	id: number;
	event: string;
	off: () => void;
}

class ExtensionBinding {
	readonly connection: SidecarConnection;
	/** Changes once, from UNSTARTED, when a lazy extension is imported. */
	ext: number;
	/** The CtxSnapshot fields the extension reads. Undefined: all of them. */
	readonly context: string[] | undefined;
	/** Imports a lazy extension. Undefined once that has begun, and for an extension that was imported to load it. */
	begin: (() => Promise<void>) | undefined;
	private beginning: Promise<void> | undefined;
	readonly path: string;
	readonly pi: ExtensionAPI;
	lastCtx: ExtensionContext | undefined;
	private readonly handlerOffs = new Map<number, HandlerSlot>();
	private readonly toolTexts = new Map<string, string>();
	private readonly commandTexts = new Map<string, string>();
	private readonly reportedPatchFailures = new Set<string>();
	private readonly flags: string[] = [];
	private readonly busChannels = new Set<string>();
	private readonly reported = new Set<string>();

	constructor(
		connection: SidecarConnection,
		ext: number,
		extensionPath: string,
		pi: ExtensionAPI,
		context: string[] | undefined,
	) {
		this.context = context;
		this.connection = connection;
		this.ext = ext;
		this.path = extensionPath;
		this.pi = pi;
	}

	flagNames(): readonly string[] {
		return this.flags;
	}

	/** Undefined when the extension is loaded, so that a call to it is sent in the same tick. A failed start stays failed. */
	private starting(): Promise<void> | undefined {
		const begin = this.begin;
		if (begin) {
			this.begin = undefined;
			this.beginning = begin().then(() => {
				this.beginning = undefined;
			});
		}
		return this.beginning;
	}

	/** Take over what a lazy extension registered when it ran, in place of what its manifest recorded. */
	adopt(actual: ExtensionDescriptor, changed: boolean): void {
		this.ext = actual.ext;
		const slots = Array.from(this.handlerOffs.values());
		this.handlerOffs.clear();
		for (const group of actual.handlers) {
			for (const id of group.ids) {
				const at = slots.findIndex((slot) => slot.event === group.event);
				if (at < 0) break;
				const slot = slots[at];
				slots.splice(at, 1);
				slot.id = id;
				this.handlerOffs.set(id, slot);
			}
		}
		for (const slot of slots) slot.off();
		if (!changed) return;
		this.connection.emitStderr(
			`[pi-plugin] ${this.path}: registered something else than when it was built. Build it with --eager.`,
		);
		this.apply(actual, false);
	}

	/**
	 * Register through `pi` what the host-side extension has registered and this binding has not yet. Handlers the
	 * host-side extension removed are unsubscribed. Tools, commands and flags have no unregister in the Extension API,
	 * so one removed in the host stays registered natively (calls to it fail with "not registered").
	 */
	apply(descriptor: ExtensionDescriptor, initial: boolean): void {
		const pi = this.pi;
		try {
			if (initial) {
				for (const flag of descriptor.flags) this.registerFlag(flag.name, flag.type, flag.description, flag.default);
			} else {
				for (const flag of descriptor.flags) {
					if (!this.flags.includes(flag.name)) this.registerFlag(flag.name, flag.type, flag.description, flag.default);
				}
			}
			const seen = new Set<number>();
			const subscriber = pi as unknown as DynamicEventSubscriber;
			for (const group of descriptor.handlers) {
				for (const handlerId of group.ids) {
					seen.add(handlerId);
					if (this.handlerOffs.has(handlerId)) continue;
					const slot: HandlerSlot = { id: handlerId, event: group.event, off: () => {} };
					slot.off = subscriber.on(group.event, this.handlerProxy(slot));
					this.handlerOffs.set(handlerId, slot);
				}
			}
			for (const handlerId of Array.from(this.handlerOffs.keys())) {
				if (seen.has(handlerId)) continue;
				const slot = this.handlerOffs.get(handlerId);
				this.handlerOffs.delete(handlerId);
				if (slot) slot.off();
			}
			for (const tool of descriptor.tools) {
				const text = JSON.stringify(tool);
				if (this.toolTexts.get(tool.name) === text) continue;
				this.toolTexts.set(tool.name, text);
				pi.registerTool(this.toolProxy(tool));
			}
			for (const command of descriptor.commands) {
				const text = JSON.stringify(command);
				if (this.commandTexts.get(command.name) === text) continue;
				this.commandTexts.set(command.name, text);
				this.registerCommand(command);
			}
			if (initial) {
				for (const provider of descriptor.providers) {
					pi.registerProvider(provider.name, provider.config as ProviderConfig);
				}
				for (const server of descriptor.mcpServers) {
					pi.registerMcpServer(server.name, server.config as McpServerConfig);
				}
			}
		} catch (error) {
			if (initial) throw error;
			// Late registrations on a stale pi (after reload) are dropped, as they would throw in-process.
			this.connection.emitStderr(
				`[pi-ext-host] ${this.path}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		for (const item of descriptor.unsupported) {
			if (this.reported.has(item)) continue;
			this.reported.add(item);
			this.connection.emitStderr(`[pi-ext-host] ${this.path}: ${item} is not supported for dynamic extensions`);
		}
	}

	private registerFlag(name: string, type: string, description: string | undefined, value: boolean | string | undefined): void {
		this.flags.push(name);
		if (type === "string") {
			const options: { description?: string; type: "string"; default?: string } = { type: "string" };
			if (description !== undefined) options.description = description;
			if (typeof value === "string") options.default = value;
			this.pi.registerFlag(name, options);
			return;
		}
		const options: { description?: string; type: "boolean"; default?: boolean } = { type: "boolean" };
		if (description !== undefined) options.description = description;
		if (typeof value === "boolean") options.default = value;
		this.pi.registerFlag(name, options);
	}

	// ------------------------------------------------------------------------
	// pi.events
	// ------------------------------------------------------------------------

	/** Deliver native emissions on `channel` to the host-side listeners; their errors surface as in-process. */
	subscribe(channel: string): void {
		if (this.busChannels.has(channel)) return;
		this.busChannels.add(channel);
		const connection = this.connection;
		this.pi.events.on(channel, async (data: unknown) => {
			const starting = this.starting();
			if (starting) await starting;
			const result = await connection.request("bus_deliver", { ext: this.ext, channel, data }, undefined, undefined);
			if (!isRecord(result)) return;
			const errors = readArray(result, "errors");
			if (errors.length === 0) return;
			const first = errors[0];
			throw new Error(isRecord(first) ? String(first.error) : String(first));
		});
	}

	emit(channel: string, data: unknown): void {
		try {
			this.pi.events.emit(channel, data);
		} catch (error) {
			this.connection.emitStderr(
				`[pi-ext-host] ${this.path}: pi.events.emit(${channel}): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	// ------------------------------------------------------------------------
	// Proxies
	// ------------------------------------------------------------------------

	private handlerProxy(slot: HandlerSlot): HandlerFn {
		const proxy: HandlerFn = async (...args: unknown[]) => this.callHandler(slot, arg(args, 0), asContext(arg(args, 1)));
		return proxy;
	}

	private async callHandler(slot: HandlerSlot, event: unknown, ctx: ExtensionContext | undefined): Promise<unknown> {
		const starting = this.starting();
		if (starting) await starting;
		const eventName = slot.event;
		const signal = readSignal(ctx);
		const eventSignalValue = isRecord(event) ? event.signal : undefined;
		const eventSignal = eventSignalValue instanceof AbortSignal ? eventSignalValue : undefined;
		const result = await this.connection.requestWithSignals(
			"handler",
			() => {
				const params: HandlerParams = {
					ext: this.ext,
					handler: slot.id,
					event: eventName,
					payload: eventToWire(eventName, eventPayload(event)),
					ctx: this.connection.snapshot(ctx, this),
				};
				if (signal) params.signal = { aborted: signal.aborted };
				if (eventSignal) params.eventSignal = { aborted: eventSignal.aborted };
				return params;
			},
			[signal, eventSignal],
			undefined,
			ctx,
		);
		if (!isRecord(result)) return undefined;
		if (result.event !== undefined) {
			const failures: string[] = [];
			applyEventPatch(event, eventFromWire(eventName, result.event), failures);
			// In-process these writes cannot fail, so a failure is a difference from Pi: always report it (once per
			// event and member), not only under PI_SCRIPTC_SIDECAR_DEBUG.
			for (const failure of failures) {
				const key = `${eventName}.${failure.split(":")[0]}`;
				if (this.reportedPatchFailures.has(key)) continue;
				this.reportedPatchFailures.add(key);
				this.connection.emitStderr(`[pi-ext-host] ${this.path}: ${eventName} handler's change to ${failure} (not applied)`);
			}
			if (sidecarDebug) {
				debugLog(`event patch: ${eventName} sent ${jsonKey(result.event).length} chars, now ${jsonKey(event).length} chars`);
			}
		}
		const value = normalizeHandlerValue(eventName, result.value);
		return value === null ? undefined : value;
	}

	private toolProxy(descriptor: ToolDescriptor): ToolDefinition {
		const name = descriptor.name;
		const definition: ToolDefinition = {
			name,
			label: descriptor.label,
			description: descriptor.description,
			parameters: descriptor.parameters as ToolDefinition["parameters"],
			execute: (
				toolCallId: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: AgentToolUpdateCallback<unknown> | undefined,
				ctx: ExtensionToolContext,
			) => this.callTool(name, toolCallId, params, signal, onUpdate, ctx),
		};
		if (descriptor.promptSnippet !== undefined) definition.promptSnippet = descriptor.promptSnippet;
		if (descriptor.promptGuidelines !== undefined) definition.promptGuidelines = stringList(descriptor.promptGuidelines);
		if (descriptor.executionMode === "sequential" || descriptor.executionMode === "parallel") {
			definition.executionMode = descriptor.executionMode;
		}
		if (descriptor.exposure !== undefined && TOOL_EXPOSURES.includes(descriptor.exposure)) {
			definition.exposure = descriptor.exposure as ToolExposure;
		}
		if (isRecord(descriptor.namespace)) definition.namespace = descriptor.namespace as unknown as ToolNamespace;
		if (isRecord(descriptor.annotations)) definition.annotations = descriptor.annotations as ToolAnnotations;
		if (descriptor.defaultActive !== undefined) definition.defaultActive = descriptor.defaultActive;
		if (descriptor.outputSchema !== undefined) {
			definition.outputSchema = descriptor.outputSchema as ToolDefinition["outputSchema"];
		}
		if (descriptor.renderShell === "default" || descriptor.renderShell === "self") {
			definition.renderShell = descriptor.renderShell;
		}
		if (descriptor.constrainedSampling !== undefined) {
			definition.constrainedSampling = descriptor.constrainedSampling as ToolDefinition["constrainedSampling"];
		}
		return definition;
	}

	private async callTool(
		name: string,
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<unknown> | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<AgentToolResult<unknown>> {
		const starting = this.starting();
		if (starting) await starting;
		const context = asContext(ctx);
		const forwardUpdate = onUpdate
			? (partial: unknown) => {
					onUpdate(normalizeToolResult(partial) as unknown as AgentToolResult<unknown>);
				}
			: undefined;
		const result = await this.connection.requestWithSignals(
			"tool",
			() => {
				const toolParams: ToolParams = {
					ext: this.ext,
					name,
					toolCallId,
					params,
					ctx: this.connection.snapshot(context, this),
				};
				if (signal) toolParams.signal = { aborted: signal.aborted };
				return toolParams;
			},
			[signal],
			forwardUpdate,
			context,
		);
		// As upstream agent-loop does for an untyped tool: a missing content is an empty one (see ext-wire.ts).
		return normalizeToolResult(result) as unknown as AgentToolResult<unknown>;
	}

	private registerCommand(descriptor: CommandDescriptor): void {
		const name = descriptor.name;
		const options: Omit<RegisteredCommand, "name" | "sourceInfo"> = {
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				const starting = this.starting();
				if (starting) await starting;
				const context = asContext(ctx);
				await this.connection.requestWithSignals(
					"command",
					() => {
						const params: CommandParams = {
							ext: this.ext,
							name,
							args,
							ctx: this.connection.snapshot(context, this),
						};
						return params;
					},
					[],
					undefined,
					context,
				);
			},
		};
		if (descriptor.description !== undefined) options.description = descriptor.description;
		if (descriptor.hasCompletions) {
			options.getArgumentCompletions = async (prefix: string) => {
				const starting = this.starting();
				if (starting) await starting;
				const items = await this.connection.request(
					"completions",
					{ ext: this.ext, name, prefix },
					undefined,
					undefined,
				);
				return normalizeCompletions(items);
			};
		}
		this.pi.registerCommand(name, options);
	}
}
