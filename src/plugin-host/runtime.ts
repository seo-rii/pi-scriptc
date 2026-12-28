/**
 * The native plugin host: a scriptc executable that serves the extension protocol `pi-ext-host/1` for the extension
 * factories compiled into it (docs/native-plugins.md). scripts/plugin.mjs generates an entry point per build that
 * imports the plugins and calls {@link runPlugins}.
 *
 * It has no Pi core. Pi's own loader would pull in most of it, so this file implements ExtensionAPI for a process whose
 * session, tools and models live in the worker. src/ext-host/core.ts does everything the Node host needs too.
 */

import * as path from "node:path";
import { execCommand } from "pi-src/coding-agent/src/core/exec.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionHandler,
	ProjectTrustContext,
	ProviderConfig,
	RegisteredCommand,
	ToolDefinition,
} from "pi-src/coding-agent/src/core/extensions/types.ts";
import { typedEvent } from "pi-src/coding-agent/src/core/extensions/plugin-events.ts";
import { eventFromWire, eventToWire } from "pi-src/coding-agent/src/pi-scriptc/ext-wire.ts";
import {
	type ImportParams,
	isRecord,
	type McpServerDescriptor,
	type ProviderRegistrationDescriptor,
	type ToolDescriptor,
} from "pi-src/coding-agent/src/pi-scriptc/ext-host-protocol.ts";
import {
	callAction,
	fireAction,
	type HandlerOutcome,
	type HostHandler,
	jsonText,
	type LoadedExtension,
	type LoadOutcome,
	makeExtensionBus,
	newHandlerId,
	read,
	reportBusError,
	startHost,
	state,
	syncDescriptors,
	type ToolCall,
	toJson,
	unsupported,
} from "../ext-host/core.ts";
import { mergeEventChange } from "./events.ts";
import { nativeSession, sessionChanged } from "./session.ts";
import { sentTheme } from "./theme.ts";

export interface CompiledPlugin {
	/** The file name of the plugin's entry in the artifact directory. An import of that file runs this factory. */
	entry: string;
	factory: ExtensionFactory;
}

interface NativeTool {
	descriptor: ToolDescriptor;
	unsupported: string[];
	run(call: ToolCall): Promise<unknown>;
}

type NativeCommand = Omit<RegisteredCommand, "sourceInfo">;

interface NativeFlag {
	name: string;
	description?: string;
	type: string;
	default?: boolean | string;
}

type HandlerFn = (event: unknown, ctx: ExtensionContext) => unknown;
type TrustHandlerFn = (event: unknown, ctx: ProjectTrustContext) => unknown;

/** The one event whose handlers get another context. A compiled context does not convert to it: it has accessors. */
function trustHandler(handler: TrustHandlerFn): HandlerFn {
	return (event, ctx) =>
		handler(event, {
			get cwd() {
				return ctx.cwd;
			},
			get mode() {
				return ctx.mode;
			},
			get hasUI() {
				return ctx.hasUI;
			},
			ui: { select: ctx.ui.select, confirm: ctx.ui.confirm, input: ctx.ui.input, notify: ctx.ui.notify },
		});
}

async function runHandler(
	event: string,
	handler: HandlerFn,
	payload: unknown,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
): Promise<HandlerOutcome> {
	// A compiled handler reads its event as a record of the declared type, and converting JSON to one copies it. So the
	// conversion happens here, once, and the handler's changes are read from the copy it got.
	const received = eventFromWire(event, payload);
	if (signal && isRecord(received)) received.signal = signal;
	const typed = typedEvent(event, received);
	const before = jsonText(eventToWire(event, typed));
	const value = await handler(typed, ctx);
	const after = jsonText(eventToWire(event, typed));
	if (after === before || after === "") return { value };
	return { value, event: mergeEventChange(toJson(payload), JSON.parse(before), JSON.parse(after)) };
}

function describeTool(tool: ToolDefinition): ToolDescriptor {
	const descriptor: ToolDescriptor = {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: toJson(tool.parameters),
	};
	if (tool.promptSnippet !== undefined) descriptor.promptSnippet = tool.promptSnippet;
	if (tool.promptGuidelines !== undefined) descriptor.promptGuidelines = tool.promptGuidelines.slice();
	if (tool.executionMode !== undefined) descriptor.executionMode = tool.executionMode;
	if (tool.exposure !== undefined) descriptor.exposure = tool.exposure;
	if (tool.namespace !== undefined) descriptor.namespace = toJson(tool.namespace);
	if (tool.annotations !== undefined) descriptor.annotations = toJson(tool.annotations);
	if (tool.defaultActive !== undefined) descriptor.defaultActive = tool.defaultActive;
	if (tool.outputSchema !== undefined) descriptor.outputSchema = toJson(tool.outputSchema);
	if (tool.renderShell !== undefined) descriptor.renderShell = tool.renderShell;
	if (tool.constrainedSampling !== undefined) descriptor.constrainedSampling = toJson(tool.constrainedSampling);
	return descriptor;
}

function toolParts(tool: ToolDefinition): string[] {
	const items: string[] = [];
	if (tool.renderCall !== undefined || tool.renderResult !== undefined) items.push(`tool renderers (${tool.name})`);
	if (tool.prepareArguments !== undefined) items.push(`prepareArguments (${tool.name})`);
	if (tool.prepareLoadout !== undefined) items.push(`prepareLoadout (${tool.name})`);
	if (tool.reachesTools !== undefined) items.push(`reachesTools (${tool.name})`);
	return items;
}

/** One run of a factory: what it registered, and the `pi` it registered it through. */
class NativeExtension {
	private readonly index: number;
	private readonly params: ImportParams;
	private readonly plugin: CompiledPlugin;
	private readonly hostHandlers: HostHandler[] = [];
	private readonly toolMap = new Map<string, NativeTool>();
	private readonly commandMap = new Map<string, NativeCommand>();
	private readonly flagMap = new Map<string, NativeFlag>();
	private readonly flagValues = new Map<string, boolean | string>();
	private readonly notReplayed: string[] = [];
	private readonly providers: ProviderRegistrationDescriptor[] = [];
	private readonly mcpServers: McpServerDescriptor[] = [];
	private loading = true;

	constructor(plugin: CompiledPlugin, params: ImportParams, index: number) {
		this.plugin = plugin;
		this.params = params;
		this.index = index;
		for (const name of Object.keys(params.flags)) {
			const value = params.flags[name];
			if (value !== undefined) this.flagValues.set(name, value);
		}
	}

	async load(): Promise<LoadedExtension> {
		await this.plugin.factory(this.api());
		this.loading = false;
		const file = this.params.path;
		return {
			path: file,
			resolvedPath: file,
			sourceInfo: { path: file, source: "local", scope: "temporary", origin: "top-level", baseDir: path.dirname(file) },
			providers: this.providers,
			mcpServers: this.mcpServers,
			handlers: () => this.hostHandlers,
			tools: () => Array.from(this.toolMap.values()).map((tool) => tool.descriptor),
			commands: () =>
				Array.from(this.commandMap.values()).map((command) => {
					const item: { name: string; description?: string; hasCompletions: boolean } = {
						name: command.name,
						hasCompletions: command.getArgumentCompletions !== undefined,
					};
					if (command.description !== undefined) item.description = command.description;
					return item;
				}),
			flags: () => Array.from(this.flagMap.values()),
			unsupported: () => {
				const items = this.notReplayed.slice();
				for (const tool of this.toolMap.values()) for (const item of tool.unsupported) items.push(item);
				return items;
			},
			setFlag: (name, value) => {
				this.flagValues.set(name, value);
			},
			runTool: (call) => this.toolMap.get(call.name)?.run(call),
			runCommand: (name, args, ctx) => this.commandMap.get(name)?.handler(args, ctx),
			completeCommand: (name, prefix) => {
				const command = this.commandMap.get(name);
				return command ? this.complete(command, prefix) : undefined;
			},
		};
	}

	private async complete(command: NativeCommand, prefix: string): Promise<unknown> {
		return command.getArgumentCompletions ? await command.getArgumentCompletions(prefix) : null;
	}

	/** Registrations with callbacks the worker cannot reach. They are reported once, as the Node host reports them. */
	private notSupported(what: string): void {
		if (this.loading) this.notReplayed.push(what);
		else unsupported(what);
	}

	private subscribe(event: string, handler: HandlerFn): () => void {
		const entry: HostHandler = {
			id: newHandlerId(),
			event,
			run: (payload, signal, ctx) => runHandler(event, handler, payload, signal, ctx),
		};
		this.hostHandlers.push(entry);
		return () => {
			const at = this.hostHandlers.indexOf(entry);
			if (at >= 0) this.hostHandlers.splice(at, 1);
		};
	}

	private addTool(tool: ToolDefinition): void {
		this.toolMap.set(tool.name, {
			descriptor: describeTool(tool),
			unsupported: toolParts(tool),
			run: (call) => tool.execute(call.toolCallId, call.params, call.signal, call.onUpdate, call.ctx),
		});
		// The native factory registers the tool again through its pi, which refreshes the worker's tools.
		if (!this.loading) syncDescriptors();
	}

	private addProvider(name: string, config: ProviderConfig): void {
		const dropped: string[] = [];
		if (config.streamSimple !== undefined) dropped.push("streamSimple");
		if (config.images !== undefined) dropped.push("images");
		if (config.classifiers !== undefined) dropped.push("classifiers");
		if (config.refreshModels !== undefined) dropped.push("refreshModels");
		if (config.getDefaultModelId !== undefined) dropped.push("getDefaultModelId");
		if (config.oauth !== undefined) dropped.push("oauth");
		if (dropped.length > 0) {
			this.notSupported(`registerProvider(${name}) config members holding functions (${dropped.join(", ")})`);
		}
		const json: Record<string, unknown> = {};
		if (config.name !== undefined) json.name = config.name;
		if (config.baseUrl !== undefined) json.baseUrl = config.baseUrl;
		if (config.apiKey !== undefined) json.apiKey = config.apiKey;
		if (config.api !== undefined) json.api = config.api;
		if (config.headers !== undefined) json.headers = toJson(config.headers);
		if (config.authHeader !== undefined) json.authHeader = config.authHeader;
		if (config.models !== undefined) json.models = toJson(config.models);
		if (this.loading) this.providers.push({ name, config: json });
		else fireAction("registerProvider", [name, json], this.index);
	}

	private api(): ExtensionAPI {
		const ext = this.index;
		const bus = makeExtensionBus(ext);
		const file = this.params.path;
		return {
			on: (event: string, handler: ExtensionHandler<never, unknown>) =>
				this.subscribe(
					event,
					event === "project_trust" ? trustHandler(handler as unknown as TrustHandlerFn) : (handler as unknown as HandlerFn),
				),
			registerTool: (tool) => this.addTool(tool as unknown as ToolDefinition),
			registerCommand: (name, options) => {
				const command: NativeCommand = { name, handler: options.handler };
				if (options.description !== undefined) command.description = options.description;
				if (options.getArgumentCompletions !== undefined) command.getArgumentCompletions = options.getArgumentCompletions;
				this.commandMap.set(name, command);
			},
			registerShortcut: (shortcut) => this.notSupported(`registerShortcut(${shortcut})`),
			registerFlag: (name, options) => {
				const flag: NativeFlag = { name, type: options.type };
				if (options.description !== undefined) flag.description = options.description;
				if (options.default !== undefined) flag.default = options.default;
				this.flagMap.set(name, flag);
				if (options.default !== undefined && !this.flagValues.has(name)) this.flagValues.set(name, options.default);
			},
			getFlag: (name) => (this.flagMap.has(name) ? this.flagValues.get(name) : undefined),
			registerMessageRenderer: (customType) => this.notSupported(`registerMessageRenderer(${customType})`),
			registerMarkdownTransformer: () => this.notSupported("registerMarkdownTransformer"),
			registerEntryRenderer: (customType) => this.notSupported(`registerEntryRenderer(${customType})`),
			registerToolRenderer: () => this.notSupported("registerToolRenderer"),
			sendMessage: (message, options) => fireAction("sendMessage", [message, options], ext),
			sendUserMessage: (content, options) => fireAction("sendUserMessage", [content, options], ext),
			appendEntry: (customType, data) => fireAction("appendEntry", [customType, data], ext),
			appendUsage: (record) => fireAction("appendUsage", [record], ext),
			setSessionName: (name) => {
				state.sessionName = name;
				fireAction("setSessionName", [name], ext);
			},
			getSessionName: () => read(ext, "sessionName").sessionName,
			setLabel: (entryId, label) => fireAction("setLabel", [entryId, label], ext),
			exec: (command, args, options) => execCommand(command, args, options?.cwd ?? this.params.cwd, options),
			getActiveTools: () => read(ext, "activeTools").activeTools.slice(),
			getAllTools: () => read(ext, "allTools").allTools as ReturnType<ExtensionAPI["getAllTools"]>,
			registerPendingNamespace: (namespace) => this.notSupported(`registerPendingNamespace(${namespace.name})`),
			getPendingNamespaces: () => [],
			getSettings: () => read(ext, "settings").settings as ReturnType<ExtensionAPI["getSettings"]>,
			setActiveTools: (toolNames) => {
				state.activeTools = toolNames.slice();
				fireAction("setActiveTools", [toolNames], ext);
			},
			getCommands: () => read(ext, "commands").commands as ReturnType<ExtensionAPI["getCommands"]>,
			setModel: async (model) => (await callAction("setModel", [model], ext)) === true,
			getThinkingLevel: () => (read(ext, "thinkingLevel").thinkingLevel ?? "off") as ReturnType<ExtensionAPI["getThinkingLevel"]>,
			setThinkingLevel: (level) => {
				state.thinkingLevel = level;
				fireAction("setThinkingLevel", [level], ext);
			},
			registerProvider: (provider: unknown, config?: ProviderConfig) => {
				if (typeof provider !== "string") {
					this.notSupported("registerProvider(<native provider>)");
					return;
				}
				if (!config) throw new Error("Provider config is required when registering by name");
				this.addProvider(provider, config);
			},
			unregisterProvider: (name) => fireAction("unregisterProvider", [name], ext),
			registerMcpServer: (name, config) => {
				const server: McpServerDescriptor = { name, config: toJson(config) };
				const at = this.mcpServers.findIndex((item) => item.name === name);
				if (at >= 0) this.mcpServers[at] = server;
				else this.mcpServers.push(server);
				if (!this.loading) fireAction("registerMcpServer", [name, config], ext);
			},
			unregisterMcpServer: (name) => {
				const at = this.mcpServers.findIndex((item) => item.name === name);
				if (at >= 0) this.mcpServers.splice(at, 1);
				if (!this.loading) fireAction("unregisterMcpServer", [name], ext);
			},
			getMcpServers: () =>
				this.mcpServers.map((server) => ({
					name: server.name,
					config: server.config,
					extensionPath: file,
				})) as ReturnType<ExtensionAPI["getMcpServers"]>,
			registerVirtualModel: (model) => this.notSupported(`registerVirtualModel(${model.provider}/${model.id})`),
			unregisterVirtualModel: (provider, id) => fireAction("unregisterVirtualModel", [provider, id], ext),
			events: {
				emit: (channel, data) => bus.emit(channel, data),
				on: (channel, handler) =>
					bus.on(channel, async (data) => {
						try {
							await handler(data);
						} catch (error) {
							reportBusError(ext, {
								extensionPath: file,
								event: `events:${channel}`,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}),
			},
		};
	}
}

export function runPlugins(plugins: CompiledPlugin[]): void {
	startHost({
		load: async (params, ext): Promise<LoadOutcome> => {
			const entry = path.basename(params.path);
			const plugin = plugins.find((item) => item.entry === entry);
			if (!plugin) throw new Error(`This plugin executable has no plugin named ${entry}`);
			return { extension: await new NativeExtension(plugin, params, ext).load() };
		},
		theme: sentTheme,
		sessionManager: nativeSession,
		sessionChanged,
	});
}
