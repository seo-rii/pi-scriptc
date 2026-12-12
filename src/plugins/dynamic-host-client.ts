/**
 * Native-side client of the dynamic extension host (`pi-ext-host/1`, see docs/plugins.md).
 *
 * `startDynamicExtensionHost()` spawns `node <hostScript>`, asks it to load extension paths with Pi's
 * original loader, and returns one proxy `Extension` per loaded extension. The proxies are the original
 * `Extension` type: their `handlers` forward `(event, ctx)` to the host, their tools' `execute` forwards
 * the call (AbortSignal -> `cancel`, `tool_update` -> onUpdate), and their commands forward to the host.
 * Put them into Pi's original `ExtensionRunner` next to statically compiled extensions.
 *
 * Reverse `action` requests from the host (pi.sendMessage, ctx.ui.notify, ...) go to `options.onAction`
 * when given, otherwise to `runDefaultAction()`, which calls the attached runtime (pi.* actions, exactly
 * what in-process extensions reach after runner.bindCore()) or the ctx of the call that issued them.
 *
 * This module is compiled by scriptc, so it keeps to the restricted style: typed values with `unknown`
 * plus narrowing, no Proxy / Object.assign / defineProperty / bind / prototype reflection, no library
 * functions taken as values, no getters/setters, no dynamic import or eval.
 */

import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { EventBus } from "pi-src/coding-agent/src/core/event-bus.ts";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	Extension,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionError,
	ExtensionFlag,
	ExtensionRuntime,
	ExtensionToolContext,
	ProviderConfig,
	RegisteredCommand,
	RegisteredTool,
	ToolAnnotations,
	ToolDefinition,
	ToolExposure,
	ToolNamespace,
} from "pi-src/coding-agent/src/core/extensions/types.ts";
import type { McpServerConfig } from "pi-src/coding-agent/src/core/mcp-servers.ts";
import type { SourceInfo } from "pi-src/coding-agent/src/core/source-info.ts";
import {
	type CommandDescriptor,
	type CommandParams,
	type CtxSnapshot,
	EXT_HOST_PROTOCOL,
	type ExtensionDescriptor,
	errorToWire,
	type FlagDescriptor,
	type HandlerParams,
	isRecord,
	type LoadParams,
	readArray,
	readString,
	type SessionSnapshot,
	type ToolDescriptor,
	type ToolParams,
} from "./ext-host-protocol.ts";

export type { CtxSnapshot } from "./ext-host-protocol.ts";

// ============================================================================
// Public API
// ============================================================================

export interface DynamicHostOptions {
	/** Node executable (v22+). */
	nodePath: string;
	/** The bundled host, dist/pi-ext-host.mjs. */
	hostScript: string;
	cwd: string;
	/** Extension paths as Pi's loader takes them (relative paths resolve against cwd). */
	paths: string[];
	/** Initial flag values (CLI flags); later values travel with each call's context snapshot. */
	flags?: Record<string, boolean | string>;
	/** Environment of the host process; defaults to this process's environment. */
	env?: Record<string, string>;
	/** Runtime of the native ExtensionRunner. Can also be given later with attachRuntime(). */
	runtime?: ExtensionRuntime;
	/** The native event bus; when given, pi.events crosses the boundary in both directions. */
	eventBus?: EventBus;
	/**
	 * Reverse calls from the host. `ctx` is the context of the native call that issued a ctx.* action, if
	 * that call is still running. Defaults to runDefaultAction(name, args, ctx, runtime).
	 */
	onAction?: (name: string, args: unknown[], ctx: ExtensionContext | undefined) => Promise<unknown>;
	/** Builds the context snapshot sent with each call. Defaults to buildCtxSnapshot(ctx, runtime). */
	getCtxSnapshot?: (ctx: ExtensionContext | undefined) => CtxSnapshot;
	/** Lines the host writes to stderr (and stray non-protocol stdout lines). Defaults to this process's stderr. */
	onStderr?: (line: string) => void;
	/** Errors of host-side pi.events handlers. Defaults to runtime.reportError(). */
	onError?: (error: ExtensionError) => void;
}

export interface DynamicExtensionHost {
	/** Proxy extensions, in load order. Their maps are updated in place when the host registers more later. */
	extensions: Extension[];
	errors: Array<{ path: string; error: string }>;
	/** Per extension: registrations that do not cross the boundary (renderers, shortcuts, ...). */
	unsupported: Array<{ path: string; items: string[] }>;
	/** Bind the native runtime: applies flag defaults, provider and MCP registrations made while loading. */
	attachRuntime(runtime: ExtensionRuntime): void;
	isRunning(): boolean;
	/** Ask the host to shut down; kills it if it does not exit in time. */
	dispose(): Promise<void>;
}

export async function startDynamicExtensionHost(options: DynamicHostOptions): Promise<DynamicExtensionHost> {
	const connection = new HostConnection(options);
	return connection.start();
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
function applyEventPatch(target: unknown, patched: unknown): void {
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
		} catch {
			// Read-only (getter) properties keep their native value.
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

/** The default context snapshot: what a handler can read synchronously from ctx and the runtime. */
export function buildCtxSnapshot(ctx: ExtensionContext | undefined, runtime: ExtensionRuntime | undefined): CtxSnapshot {
	const snapshot: CtxSnapshot = {};
	if (ctx) {
		const cwd = attempt(() => ctx.cwd);
		if (typeof cwd === "string") snapshot.cwd = cwd;
		const mode = attempt(() => ctx.mode);
		if (typeof mode === "string") snapshot.mode = mode;
		const hasUI = attempt(() => ctx.hasUI);
		if (typeof hasUI === "boolean") snapshot.hasUI = hasUI;
		snapshot.model = attempt(() => ctx.model) ?? null;
		const scoped = attempt(() => ctx.scopedModels);
		if (Array.isArray(scoped)) snapshot.scopedModels = scoped.slice();
		const thinkingLevel = attempt(() => ctx.thinkingLevel);
		if (typeof thinkingLevel === "string") snapshot.thinkingLevel = thinkingLevel;
		const isIdle = attempt(() => ctx.isIdle());
		if (typeof isIdle === "boolean") snapshot.isIdle = isIdle;
		const trusted = attempt(() => ctx.isProjectTrusted());
		if (typeof trusted === "boolean") snapshot.isProjectTrusted = trusted;
		const pending = attempt(() => ctx.hasPendingMessages());
		if (typeof pending === "boolean") snapshot.hasPendingMessages = pending;
		snapshot.contextUsage = attempt(() => ctx.getContextUsage()) ?? null;
		const systemPrompt = attempt(() => ctx.getSystemPrompt());
		if (typeof systemPrompt === "string") snapshot.systemPrompt = systemPrompt;
	}
	if (runtime) {
		const sessionName = attempt(() => runtime.getSessionName());
		snapshot.sessionName = typeof sessionName === "string" ? sessionName : "";
		const active = attempt(() => runtime.getActiveTools());
		if (Array.isArray(active)) snapshot.activeTools = stringList(active);
		const all = attempt(() => runtime.getAllTools());
		if (Array.isArray(all)) {
			const tools: unknown[] = [];
			for (const tool of all) tools.push(sanitizeToolInfo(tool));
			snapshot.allTools = tools;
		}
		const commands = attempt(() => runtime.getCommands());
		if (Array.isArray(commands)) snapshot.commands = commands.slice();
		const settings = attempt(() => runtime.getSettings());
		if (settings !== undefined) snapshot.settings = settings;
		const thinking = attempt(() => runtime.getThinkingLevel());
		if (snapshot.thinkingLevel === undefined && typeof thinking === "string") snapshot.thinkingLevel = thinking;
		const flags: Record<string, boolean | string> = {};
		for (const [name, value] of runtime.flagValues) flags[name] = value;
		snapshot.flags = flags;
	} else if (ctx) {
		const name = attempt(() => ctx.sessionManager.getSessionName());
		snapshot.sessionName = typeof name === "string" ? name : "";
	}
	return snapshot;
}

function contextOrFallback(ctx: ExtensionContext | undefined, runtime: ExtensionRuntime | undefined): ExtensionContext {
	if (ctx) return ctx;
	if (runtime) return runtime.createContext();
	throw new Error("No extension context is available for this action");
}

function arg(args: unknown[], index: number): unknown {
	return index < args.length ? args[index] : undefined;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/**
 * Perform a reverse action the way an in-process extension would have: pi.* actions on the runtime the
 * native runner bound, ctx.* actions on the context of the issuing call.
 */
export async function runDefaultAction(
	name: string,
	args: unknown[],
	ctx: ExtensionContext | undefined,
	runtime: ExtensionRuntime | undefined,
): Promise<unknown> {
	if (!name.startsWith("ctx.") && !name.startsWith("modelRegistry.")) {
		if (!runtime) throw new Error(`Action ${name} needs the native extension runtime (attachRuntime())`);
		switch (name) {
			case "sendMessage":
				runtime.sendMessage(
					arg(args, 0) as Parameters<ExtensionRuntime["sendMessage"]>[0],
					arg(args, 1) as Parameters<ExtensionRuntime["sendMessage"]>[1],
				);
				return null;
			case "sendUserMessage":
				runtime.sendUserMessage(
					arg(args, 0) as Parameters<ExtensionRuntime["sendUserMessage"]>[0],
					arg(args, 1) as Parameters<ExtensionRuntime["sendUserMessage"]>[1],
				);
				return null;
			case "appendEntry":
				runtime.appendEntry(String(arg(args, 0)), arg(args, 1));
				return null;
			case "appendUsage":
				runtime.appendUsage(arg(args, 0) as Parameters<ExtensionRuntime["appendUsage"]>[0]);
				return null;
			case "setSessionName":
				runtime.setSessionName(String(arg(args, 0)));
				return null;
			case "setLabel":
				runtime.setLabel(String(arg(args, 0)), optionalString(arg(args, 1)));
				return null;
			case "setActiveTools":
				runtime.setActiveTools(stringList(arg(args, 0)));
				return null;
			case "refreshTools":
				runtime.refreshTools();
				return null;
			case "setModel":
				return runtime.setModel(arg(args, 0) as Parameters<ExtensionRuntime["setModel"]>[0]);
			case "setThinkingLevel":
				runtime.setThinkingLevel(arg(args, 0) as Parameters<ExtensionRuntime["setThinkingLevel"]>[0]);
				return null;
			case "registerProvider":
				runtime.registerProvider(String(arg(args, 0)), arg(args, 1) as ProviderConfig);
				return null;
			case "unregisterProvider":
				runtime.unregisterProvider(String(arg(args, 0)));
				return null;
			case "unregisterVirtualModel":
				runtime.unregisterVirtualModel(String(arg(args, 0)), String(arg(args, 1)));
				return null;
			case "registerMcpServer": {
				const server = arg(args, 0);
				if (!isRecord(server)) throw new Error("registerMcpServer needs a server");
				runtime.mcpServers.register({
					name: String(server.name),
					config: server.config as McpServerConfig,
					extensionPath: String(server.extensionPath),
				});
				return null;
			}
			case "unregisterMcpServer":
				runtime.mcpServers.unregister(String(arg(args, 0)), String(arg(args, 1)));
				return null;
			default:
				throw new Error(`Unknown action: ${name}`);
		}
	}

	const context = contextOrFallback(ctx, runtime);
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
				arg(args, 2) as Parameters<ExtensionContext["ui"]["select"]>[2],
			);
		case "ctx.ui.confirm":
			return context.ui.confirm(
				String(arg(args, 0)),
				String(arg(args, 1)),
				arg(args, 2) as Parameters<ExtensionContext["ui"]["confirm"]>[2],
			);
		case "ctx.ui.input":
			return context.ui.input(
				String(arg(args, 0)),
				optionalString(arg(args, 1)),
				arg(args, 2) as Parameters<ExtensionContext["ui"]["input"]>[2],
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
			context.ui.setWorkingIndicator(arg(args, 0) as Parameters<ExtensionContext["ui"]["setWorkingIndicator"]>[0]);
			return null;
		case "ctx.ui.setHiddenThinkingLabel":
			context.ui.setHiddenThinkingLabel(optionalString(arg(args, 0)));
			return null;
		case "ctx.ui.setWidget": {
			const content = arg(args, 1);
			context.ui.setWidget(
				String(arg(args, 0)),
				Array.isArray(content) ? stringList(content) : undefined,
				arg(args, 2) as Parameters<ExtensionContext["ui"]["setWidget"]>[2],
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
				arg(args, 0) as Parameters<ExtensionCommandContext["newSession"]>[0],
			);
		case "ctx.fork":
			return commandContext(context, name).fork(
				String(arg(args, 0)),
				arg(args, 1) as Parameters<ExtensionCommandContext["fork"]>[1],
			);
		case "ctx.navigateTree":
			return commandContext(context, name).navigateTree(
				String(arg(args, 0)),
				arg(args, 1) as Parameters<ExtensionCommandContext["navigateTree"]>[1],
			);
		case "ctx.switchSession":
			return commandContext(context, name).switchSession(
				String(arg(args, 0)),
				arg(args, 1) as Parameters<ExtensionCommandContext["switchSession"]>[1],
			);
		case "ctx.reload":
			await commandContext(context, name).reload();
			return null;
		case "modelRegistry.complete":
			return context.modelRegistry.complete(
				arg(args, 0) as Parameters<ExtensionContext["modelRegistry"]["complete"]>[0],
				arg(args, 1) as Parameters<ExtensionContext["modelRegistry"]["complete"]>[1],
				arg(args, 2) as Parameters<ExtensionContext["modelRegistry"]["complete"]>[2],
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
// Connection
// ============================================================================

const TOOL_EXPOSURES: readonly string[] = ["direct", "model-only", "codemode", "deferred", "hidden"];

class HostConnection {
	private readonly options: DynamicHostOptions;
	private runtime: ExtensionRuntime | undefined;
	private stdin: Writable | undefined;
	private running = false;
	private exitCode: number | null = null;
	private exitPromise: Promise<void> | undefined;
	private resolveExit: (() => void) | undefined;
	private killChild: ((signal: NodeJS.Signals) => void) | undefined;
	private stdoutBuffer = "";
	private stderrBuffer = "";
	private nextId = 1;
	private readonly pending = new Map<string, PendingCall>();
	private readonly extensions: Extension[] = [];
	private readonly extensionIndex = new Map<number, Extension>();
	private readonly handlerProxies = new Map<number, HandlerFn>();
	private readonly toolCache = new Map<string, { text: string; tool: RegisteredTool }>();
	private readonly commandCache = new Map<string, { text: string; command: RegisteredCommand }>();
	private readonly unsupported: Array<{ path: string; items: string[] }> = [];
	private attachedRuntime: ExtensionRuntime | undefined;
	private readonly loadDescriptors: ExtensionDescriptor[] = [];
	// Snapshot deltas
	private readonly sentFields = new Map<string, string>();
	private sentSessionId = "";
	private sentEntryCount = 0;
	private sentLeafId: string | null | undefined = undefined;
	private sentSessionFile: string | undefined = undefined;
	// Event bus bridge
	private relaying = false;
	private readonly busChannels = new Set<string>();
	private readonly busUnsubscribers: Array<() => void> = [];

	constructor(options: DynamicHostOptions) {
		this.options = options;
		this.runtime = options.runtime;
	}

	async start(): Promise<DynamicExtensionHost> {
		const options = this.options;
		const child = spawn(options.nodePath, [options.hostScript], {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const stdout: Readable = child.stdout;
		const stderr: Readable = child.stderr;
		this.stdin = child.stdin;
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
			this.onExit(null, `failed to start: ${error.message}`);
		});
		child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
			this.onExit(code, signal ? `killed by ${signal}` : `exited with code ${String(code)}`);
		});

		const params: LoadParams = {
			protocol: EXT_HOST_PROTOCOL,
			cwd: options.cwd,
			paths: options.paths.slice(),
			flags: options.flags ?? {},
			bridgeEventBus: options.eventBus !== undefined,
		};
		let loadResult: unknown;
		try {
			loadResult = await this.request("load", params, undefined, undefined);
		} catch (error) {
			await this.dispose();
			throw error;
		}
		if (!isRecord(loadResult)) throw new Error("Malformed load result from the extension host");
		const errors: Array<{ path: string; error: string }> = [];
		for (const item of readArray(loadResult, "errors")) {
			if (isRecord(item)) errors.push({ path: String(item.path), error: String(item.error) });
		}
		for (const item of readArray(loadResult, "extensions")) {
			if (!isRecord(item)) continue;
			const descriptor = item as unknown as ExtensionDescriptor;
			this.loadDescriptors.push(descriptor);
			const extension = this.createExtension(descriptor);
			this.extensions.push(extension);
			this.extensionIndex.set(descriptor.ext, extension);
		}
		if (this.runtime) this.attachRuntime(this.runtime);

		return {
			extensions: this.extensions,
			errors,
			unsupported: this.unsupported,
			attachRuntime: (runtime: ExtensionRuntime) => {
				this.attachRuntime(runtime);
			},
			isRunning: () => this.running,
			dispose: () => this.dispose(),
		};
	}

	// ------------------------------------------------------------------------
	// Transport
	// ------------------------------------------------------------------------

	private write(message: Record<string, unknown>): void {
		const stdin = this.stdin;
		if (!this.running || !stdin) return;
		stdin.write(`${JSON.stringify(message)}\n`);
	}

	private request(
		method: string,
		params: unknown,
		onUpdate: ((partial: unknown) => void) | undefined,
		ctx: ExtensionContext | undefined,
	): Promise<unknown> {
		return this.sendRequest(this.allocateId(), method, params, onUpdate, ctx);
	}

	private allocateId(): string {
		const id = `n${String(this.nextId)}`;
		this.nextId += 1;
		return id;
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
		this.write({ id, method, params });
		return promise;
	}

	/** A request whose AbortSignals turn into `cancel` notifications while it runs. */
	private async requestWithSignals(
		method: string,
		build: (id: string) => unknown,
		signals: Array<AbortSignal | undefined>,
		onUpdate: ((partial: unknown) => void) | undefined,
		ctx: ExtensionContext | undefined,
	): Promise<unknown> {
		const id = this.allocateId();
		const params = build(id);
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
		return this.exitCode === null ? "not started or killed" : `exit code ${String(this.exitCode)}`;
	}

	private onStdout(chunk: string): void {
		this.stdoutBuffer += chunk;
		let newline = this.stdoutBuffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.stdoutBuffer.slice(0, newline);
			this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
			this.onLine(line);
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

	private emitStderr(line: string): void {
		const onStderr = this.options.onStderr;
		if (onStderr) onStderr(line);
		else process.stderr.write(`[pi-ext-host] ${line}\n`);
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
		if (message.error !== undefined) call.reject(toError(message.error));
		else call.resolve(message.result);
	}

	private onNotify(kind: string, message: Record<string, unknown>): void {
		switch (kind) {
			case "tool_update": {
				const id = message.id;
				const call = typeof id === "string" ? this.pending.get(id) : undefined;
				if (call && call.onUpdate) call.onUpdate(message.partial);
				return;
			}
			case "extensions_changed":
				for (const item of readArray(message, "extensions")) {
					if (!isRecord(item)) continue;
					const descriptor = item as unknown as ExtensionDescriptor;
					const extension = this.extensionIndex.get(descriptor.ext);
					if (extension) this.applyDescriptor(extension, descriptor);
				}
				return;
			case "error": {
				const error = message.error;
				if (!isRecord(error)) return;
				const extensionError: ExtensionError = {
					extensionPath: String(error.extensionPath),
					event: String(error.event),
					error: String(error.error),
				};
				const stack = readString(error, "stack");
				if (stack !== undefined) extensionError.stack = stack;
				if (this.options.onError) this.options.onError(extensionError);
				else if (this.runtime) this.runtime.reportError(extensionError);
				return;
			}
			case "bus_subscribe": {
				const channel = message.channel;
				if (typeof channel === "string") this.subscribeBus(channel);
				return;
			}
			case "bus_emit": {
				const channel = message.channel;
				const bus = this.options.eventBus;
				if (typeof channel !== "string" || !bus) return;
				this.relaying = true;
				try {
					bus.emit(channel, message.data);
				} finally {
					this.relaying = false;
				}
				return;
			}
			default:
				this.emitStderr(`(protocol) ignored notification ${kind}`);
		}
	}

	private subscribeBus(channel: string): void {
		const bus = this.options.eventBus;
		if (!bus || this.busChannels.has(channel)) return;
		this.busChannels.add(channel);
		const unsubscribe = bus.on(channel, (data: unknown) => {
			if (!this.relaying) this.write({ notify: "bus_emit", channel, data });
		});
		this.busUnsubscribers.push(unsubscribe);
	}

	private onHostRequest(id: string, method: string, params: unknown): void {
		if (method !== "action" || !isRecord(params)) {
			this.write({ id, error: { message: `Unknown method: ${method}` } });
			return;
		}
		const name = String(params.name);
		const args = readArray(params, "args");
		const call = params.call;
		const pendingCall = typeof call === "string" ? this.pending.get(call) : undefined;
		const ctx = pendingCall ? pendingCall.ctx : undefined;
		// Started synchronously, so actions take effect in the order the host issued them.
		this.performAction(name, args, ctx).then(
			(result: unknown) => {
				this.write({ id, result: result === undefined ? null : result });
			},
			(error: unknown) => {
				this.write({ id, error: errorToWire(error) });
			},
		);
	}

	private performAction(name: string, args: unknown[], ctx: ExtensionContext | undefined): Promise<unknown> {
		const onAction = this.options.onAction;
		if (onAction) return onAction(name, args, ctx);
		return runDefaultAction(name, args, ctx, this.runtime);
	}

	private onExit(code: number | null, description: string): void {
		if (!this.running && this.exitCode !== null) return;
		this.running = false;
		this.exitCode = code === null ? -1 : code;
		if (this.stderrBuffer.length > 0) {
			this.emitStderr(this.stderrBuffer);
			this.stderrBuffer = "";
		}
		const error = new Error(`Extension host ${description}`);
		for (const call of this.pending.values()) call.reject(error);
		this.pending.clear();
		const resolveExit = this.resolveExit;
		if (resolveExit) resolveExit();
	}

	async dispose(): Promise<void> {
		for (const unsubscribe of this.busUnsubscribers) unsubscribe();
		this.busUnsubscribers.length = 0;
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

	private snapshot(ctx: ExtensionContext | undefined): CtxSnapshot {
		const getCtxSnapshot = this.options.getCtxSnapshot;
		const full = getCtxSnapshot ? getCtxSnapshot(ctx) : buildCtxSnapshot(ctx, this.runtime);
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
		if (full.flags !== undefined && this.fieldChanged("flags", full.flags)) delta.flags = full.flags;
		const session = full.session ?? this.sessionSnapshot(ctx);
		if (session) delta.session = session;
		return delta;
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
		if (sameSession && entries.length === this.sentEntryCount && leafId === this.sentLeafId && file === this.sentSessionFile) {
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

	// ------------------------------------------------------------------------
	// Proxy extensions
	// ------------------------------------------------------------------------

	private createExtension(descriptor: ExtensionDescriptor): Extension {
		const extension: Extension = {
			path: descriptor.path,
			resolvedPath: descriptor.resolvedPath,
			sourceInfo: descriptor.sourceInfo as SourceInfo,
			handlers: new Map(),
			tools: new Map(),
			messageRenderers: new Map(),
			entryRenderers: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
		this.applyDescriptor(extension, descriptor);
		return extension;
	}

	private applyDescriptor(extension: Extension, descriptor: ExtensionDescriptor): void {
		const ext = descriptor.ext;
		extension.handlers.clear();
		for (const group of descriptor.handlers) {
			const list: HandlerFn[] = [];
			for (const handlerId of group.ids) list.push(this.handlerProxy(ext, handlerId, group.event));
			if (list.length > 0) extension.handlers.set(group.event, list);
		}

		const toolNames = new Set<string>();
		for (const tool of descriptor.tools) {
			toolNames.add(tool.name);
			extension.tools.set(tool.name, this.toolProxy(ext, tool, extension.sourceInfo));
		}
		for (const name of Array.from(extension.tools.keys())) {
			if (!toolNames.has(name)) extension.tools.delete(name);
		}

		const commandNames = new Set<string>();
		for (const command of descriptor.commands) {
			commandNames.add(command.name);
			extension.commands.set(command.name, this.commandProxy(ext, command, extension.sourceInfo));
		}
		for (const name of Array.from(extension.commands.keys())) {
			if (!commandNames.has(name)) extension.commands.delete(name);
		}

		extension.flags.clear();
		for (const flag of descriptor.flags) extension.flags.set(flag.name, this.flagOf(flag, extension.path));

		let entry: { path: string; items: string[] } | undefined;
		for (const item of this.unsupported) if (item.path === extension.path) entry = item;
		if (descriptor.unsupported.length > 0) {
			if (entry) entry.items = descriptor.unsupported.slice();
			else this.unsupported.push({ path: extension.path, items: descriptor.unsupported.slice() });
		} else if (entry) {
			entry.items = [];
		}
	}

	private handlerProxy(ext: number, handlerId: number, event: string): HandlerFn {
		const existing = this.handlerProxies.get(handlerId);
		if (existing) return existing;
		const proxy: HandlerFn = async (...args: unknown[]) =>
			this.callHandler(ext, handlerId, event, arg(args, 0), asContext(arg(args, 1)));
		this.handlerProxies.set(handlerId, proxy);
		return proxy;
	}

	private async callHandler(
		ext: number,
		handlerId: number,
		eventName: string,
		event: unknown,
		ctx: ExtensionContext | undefined,
	): Promise<unknown> {
		const signal = readSignal(ctx);
		const eventSignalValue = isRecord(event) ? event.signal : undefined;
		const eventSignal = eventSignalValue instanceof AbortSignal ? eventSignalValue : undefined;
		const result = await this.requestWithSignals(
			"handler",
			() => {
				const params: HandlerParams = {
					ext,
					handler: handlerId,
					event: eventName,
					payload: eventPayload(event),
					ctx: this.snapshot(ctx),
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
		if (result.event !== undefined) applyEventPatch(event, result.event);
		const value = result.value;
		return value === null ? undefined : value;
	}

	private toolProxy(ext: number, descriptor: ToolDescriptor, sourceInfo: SourceInfo): RegisteredTool {
		const text = JSON.stringify(descriptor);
		const key = `${String(ext)}/${descriptor.name}`;
		const cached = this.toolCache.get(key);
		if (cached && cached.text === text) return cached.tool;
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
			) => this.callTool(ext, name, toolCallId, params, signal, onUpdate, ctx),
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
		const tool: RegisteredTool = { definition, sourceInfo };
		this.toolCache.set(key, { text, tool });
		return tool;
	}

	private async callTool(
		ext: number,
		name: string,
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<unknown> | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<AgentToolResult<unknown>> {
		const context = asContext(ctx);
		const forwardUpdate = onUpdate
			? (partial: unknown) => {
					if (isRecord(partial)) onUpdate(partial as unknown as AgentToolResult<unknown>);
				}
			: undefined;
		const result = await this.requestWithSignals(
			"tool",
			() => {
				const toolParams: ToolParams = { ext, name, toolCallId, params, ctx: this.snapshot(context) };
				if (signal) toolParams.signal = { aborted: signal.aborted };
				return toolParams;
			},
			[signal],
			forwardUpdate,
			context,
		);
		if (!isRecord(result) || !Array.isArray(result.content)) {
			throw new Error(`Tool ${name} returned a malformed result from the extension host`);
		}
		return result as unknown as AgentToolResult<unknown>;
	}

	private commandProxy(ext: number, descriptor: CommandDescriptor, sourceInfo: SourceInfo): RegisteredCommand {
		const text = JSON.stringify(descriptor);
		const key = `${String(ext)}/${descriptor.name}`;
		const cached = this.commandCache.get(key);
		if (cached && cached.text === text) return cached.command;
		const name = descriptor.name;
		const command: RegisteredCommand = {
			name,
			sourceInfo,
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				const context = asContext(ctx);
				await this.requestWithSignals(
					"command",
					() => {
						const params: CommandParams = { ext, name, args, ctx: this.snapshot(context) };
						return params;
					},
					[],
					undefined,
					context,
				);
			},
		};
		if (descriptor.description !== undefined) command.description = descriptor.description;
		if (descriptor.hasCompletions) {
			command.getArgumentCompletions = async (prefix: string) => {
				const items = await this.request("completions", { ext, name, prefix }, undefined, undefined);
				return Array.isArray(items) ? (items as NonNullable<Awaited<ReturnType<NonNullable<RegisteredCommand["getArgumentCompletions"]>>>>) : null;
			};
		}
		this.commandCache.set(key, { text, command });
		return command;
	}

	private flagOf(flag: FlagDescriptor, extensionPath: string): ExtensionFlag {
		const result: ExtensionFlag = {
			name: flag.name,
			type: flag.type === "string" ? "string" : "boolean",
			extensionPath,
		};
		if (flag.description !== undefined) result.description = flag.description;
		if (flag.default !== undefined) result.default = flag.default;
		return result;
	}

	// ------------------------------------------------------------------------
	// Runtime attachment
	// ------------------------------------------------------------------------

	private attachRuntime(runtime: ExtensionRuntime): void {
		this.runtime = runtime;
		if (this.attachedRuntime === runtime) return;
		this.attachedRuntime = runtime;
		for (const descriptor of this.loadDescriptors) {
			for (const flag of descriptor.flags) {
				if (flag.default !== undefined && !runtime.flagValues.has(flag.name)) {
					runtime.flagValues.set(flag.name, flag.default);
				}
			}
			for (const provider of descriptor.providers) {
				runtime.registerProvider(provider.name, provider.config as ProviderConfig, descriptor.path);
			}
			for (const server of descriptor.mcpServers) {
				try {
					runtime.mcpServers.register({
						name: server.name,
						config: server.config as McpServerConfig,
						extensionPath: descriptor.path,
					});
				} catch (error) {
					runtime.reportError({
						extensionPath: descriptor.path,
						event: "register_mcp_server",
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
	}
}
