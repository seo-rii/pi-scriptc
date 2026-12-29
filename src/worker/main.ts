// pi-native: Pi's interactive terminal, print, JSON, RPC and session operations.
// The packaged Node CLI remains available for the full catalog and OAuth flows.
//
// This is a trimmed copy of Pi's main() (packages/coding-agent/src/main.ts at the
// pinned commit). Every step below calls Pi's own code: parseArgs, SessionManager, SettingsManager,
// createAgentSessionServices / createAgentSessionFromServices, createAgentSessionRuntime, runPrintMode and
// runRpcMode. Headless extensions come from the static registry (compiled in)
// and from Pi's loader, which routes extensions to native plugins or the Node sidecar.
// Worker-only flags (consumed before Pi's parser sees the arguments):
//   --static-extensions <a,b|all|none>  override this build's default extension selection
//   --run-manifest <file>               write this run's manifest (build profile, pins, argv) as JSON
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { configureNativeCatalog, nativeCatalogProvider } from "pi-src/ai/src/pi-scriptc/providers-all-native.ts";
import { applyAgentDirArg } from "pi-src/coding-agent/src/cli/agent-dir-arg.ts";
import { type Args, normalizeSessionName, parseArgs } from "pi-src/coding-agent/src/cli/args.ts";
import { processFileArguments } from "pi-src/coding-agent/src/cli/file-processor.ts";
import { buildInitialMessage } from "pi-src/coding-agent/src/cli/initial-message.ts";
import { ENV_SESSION_DIR, expandTildePath, getAgentDir, VERSION } from "pi-src/coding-agent/src/config.ts";
import {
	type AgentSessionRuntimeDiagnostic,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "pi-src/coding-agent/src/core/agent-session-runtime.ts";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "pi-src/coding-agent/src/core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "pi-src/coding-agent/src/core/auth-guidance.ts";
import { ReadOnlyAuthStorage } from "pi-src/coding-agent/src/core/auth-storage.ts";
import { clearExtensionCache } from "pi-src/coding-agent/src/core/extensions/loader.ts";
import type { InlineExtension } from "pi-src/coding-agent/src/core/extensions/types.ts";
import { resolveCliModel, resolveModelScopeWithDiagnostics, type ScopedModel } from "pi-src/coding-agent/src/core/model-resolver.ts";
import { restoreStdout, takeOverStdout } from "pi-src/coding-agent/src/core/output-guard.ts";
import type { CreateAgentSessionOptions } from "pi-src/coding-agent/src/core/sdk.ts";
import { collectSettingsDiagnostics, deduplicateDiagnostics } from "pi-src/coding-agent/src/core/settings-diagnostics.ts";
import { SettingsManager } from "pi-src/coding-agent/src/core/settings-manager.ts";
import { hasTrustRequiringProjectResources } from "pi-src/coding-agent/src/core/trust-manager.ts";
import { writeDiagnosticsToStderr } from "pi-src/coding-agent/src/modes/diagnostics-stderr.ts";
import { runPrintMode } from "pi-src/coding-agent/src/modes/print-mode.ts";
import { runRpcMode } from "pi-src/coding-agent/src/modes/rpc/rpc-mode.ts";
import { initTheme } from "pi-src/coding-agent/src/modes/interactive/theme/theme.ts";
import { extensionHostKind, reloadExtensionSidecars, shutdownExtensionSidecar } from "pi-src/coding-agent/src/pi-scriptc/ext-sidecar.ts";
import { isLocalPath, normalizePath, resolvePath } from "pi-src/coding-agent/src/utils/paths.ts";
import { BUILD_INFO } from "../generated/build-info.ts";
import { runBuildTool } from "./build-tools.ts";
import { runCliHost } from "./cli-host.ts";
import { fail, selectStaticExtensions, type StaticExtension, takeWorkerFlags } from "./flags.ts";
import { runPackageCommand } from "./packages.ts";
import { createProjectTrustResolver } from "./project-trust.ts";
import { createSessionManager, exportSession, validateSessionFlags } from "./session-commands.ts";
import type { TerminalUI } from "./terminal.ts";
import { HAS_NODE_HOSTS } from "./variant.ts";

export type { StaticExtension } from "./flags.ts";

type WorkerMode = "print" | "json" | "rpc" | "interactive";

async function readPipedStdin(): Promise<string | undefined> {
	if (process.stdin.isTTY) return undefined;
	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk: string) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			resolve(data.trim() || undefined);
		});
		process.stdin.resume();
	});
}

function resolveWorkerMode(parsed: Args): WorkerMode {
	if (parsed.mode === "rpc") return "rpc";
	if (parsed.mode === "json") return "json";
	if (!parsed.print && process.stdin.isTTY && process.stdout.isTTY) return "interactive";
	return "print";
}

// Check credential metadata only. Pi's full CLI owns OAuth resolution, refresh
// and persistence. An explicitly selected API-key provider can stay native
// even when there are other signed-in accounts in the same agent directory.
async function configureHeadlessProviders(parsed: Args, agentDir: string): Promise<boolean> {
	const authPath = join(agentDir, "auth.json");
	const storedProviders: string[] = [];
	const provider = nativeCatalogProvider(parsed.provider, parsed.model);
	if (fs.existsSync(authPath)) {
		try {
			const credentials = await new ReadOnlyAuthStorage(authPath).list();
			for (const credential of credentials) {
				if (credential.type === "oauth") {
					if (!parsed.apiKey && (!provider || provider === credential.providerId)) return true;
				} else {
					storedProviders.push(credential.providerId);
				}
			}
		} catch {
			fail("Cannot read provider credentials. Check the format and permissions of auth.json.");
		}
	}
	if (
		!parsed.apiKey && (!provider || provider === "anthropic") && !storedProviders.includes("anthropic") &&
		!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN && !process.env.ANTHROPIC_OAUTH_TOKEN &&
		process.env.ANTHROPIC_FEDERATION_RULE_ID && process.env.ANTHROPIC_ORGANIZATION_ID &&
		process.env.ANTHROPIC_IDENTITY_TOKEN_FILE
	) return true;
	// RPC can switch providers after startup. A models.json entry may supply
	// just the key and endpoint, inheriting all its models from the catalog.
	const needsCatalog = (!provider && Boolean(parsed.model)) ||
		((!provider || parsed.mode === "rpc") && fs.existsSync(join(agentDir, "models.json")));
	configureNativeCatalog(provider, Boolean(parsed.apiKey), storedProviders, needsCatalog);
	return false;
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolvePath(value, cwd) : value));
}

function buildSessionOptions(
	parsed: Args,
	modelRuntime: Parameters<typeof resolveCliModel>[0]["modelRuntime"],
	settingsManager: SettingsManager,
	hasExistingSession: boolean,
	scopedModels: ScopedModel[],
): { options: CreateAgentSessionOptions; cliThinkingFromModel: boolean; diagnostics: AgentSessionRuntimeDiagnostic[] } {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliThinkingFromModel = false;
	if (parsed.provider && !parsed.model) {
		diagnostics.push({
			type: "error",
			message: `--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`,
		});
	}
	if (parsed.model) {
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			cliThinking: parsed.thinking,
			inlineApiKey: Boolean(parsed.apiKey),
			modelRuntime,
		});
		if (resolved.warning) diagnostics.push({ type: "warning", message: resolved.warning });
		if (resolved.error) diagnostics.push({ type: "error", message: resolved.error });
		if (resolved.model) {
			options.model = resolved.model;
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}
	// Preserve an existing session's model. On a fresh session, prefer a
	// configured default within the Ctrl+P cycle, then the first match.
	if (scopedModels.length > 0) {
		options.scopedModels = scopedModels;
		if (!options.model && !hasExistingSession) {
			const provider = settingsManager.getDefaultProvider();
			const id = settingsManager.getDefaultModel();
			const selected = scopedModels.find((s) => s.model.provider === provider && s.model.id === id) ?? scopedModels[0];
			options.model = selected.model;
			if (selected.thinkingLevel) options.thinkingLevel = selected.thinkingLevel;
		}
	}
	if (parsed.thinking) options.thinkingLevel = parsed.thinking;
	if (parsed.noTools) options.noTools = "all";
	else if (parsed.noBuiltinTools) options.noTools = "builtin";
	if (parsed.tools) options.tools = [...parsed.tools];
	if (parsed.excludeTools) options.excludeTools = [...parsed.excludeTools];
	return { options, cliThinkingFromModel, diagnostics };
}

const SECRET_FLAGS = new Set(["--api-key"]);

/** argv with the values of secret-bearing flags replaced, so the manifest never holds a key. */
function redactArgs(argv: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const eq = arg.indexOf("=");
		if (eq > 0 && SECRET_FLAGS.has(arg.slice(0, eq))) {
			out.push(`${arg.slice(0, eq)}=<redacted>`);
			continue;
		}
		out.push(arg);
		if (SECRET_FLAGS.has(arg) && i + 1 < argv.length) {
			out.push("<redacted>");
			i++;
		}
	}
	return out;
}

interface RunManifestInput {
	file: string;
	startedAt: string;
	argv: string[];
	mode: WorkerMode;
	cliHost: boolean;
	staticExtensions: string[];
	dynamicExtensions: string[];
	terminalBuild: boolean;
}

/**
 * The per-run record the plan asks for (section 3.1): build identity, runtime, platform, the extension set and the
 * arguments, without secrets or session content. Hashes of the executable and fixtures are added by the harness
 * that launches the worker (test/conformance), which can read the files without trusting the process under test.
 */
function writeRunManifest(input: RunManifestInput): void {
	const native = process.env.PI_SCRIPTC_NATIVE === "1";
	const manifest = {
		schema: "pi-scriptc/run-manifest@1",
		build: BUILD_INFO,
		runtime: input.cliHost ? "node-cli" : native ? "native" : "node",
		nodeVersion: native ? null : process.version,
		nodeIslands: native ? [] : null,
		piVersion: VERSION,
		mode: input.mode,
		terminal: input.terminalBuild,
		nodeHosts: HAS_NODE_HOSTS,
		argv: redactArgs(input.argv),
		extensions: {
			static: input.staticExtensions,
			dynamic: input.dynamicExtensions,
			dynamicHost: input.cliHost ? (input.dynamicExtensions.length > 0 ? "in-process" : null) : extensionHostKind(),
		},
		platform: process.platform,
		arch: process.arch,
		osRelease: os.release(),
		cpus: os.cpus().length,
		totalMemoryBytes: os.totalmem(),
		startedAt: input.startedAt,
	};
	fs.writeFileSync(input.file, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** An entry without a terminal (cli-headless.ts) passes no `ui`. */
export async function main(
	cliArgs: string[],
	available: StaticExtension[],
	bundled: boolean,
	ui?: TerminalUI,
): Promise<void> {
	if (cliArgs[0] === "bundle" || cliArgs[0] === "plugin") {
		runBuildTool(cliArgs[0], cliArgs.slice(1));
		return;
	}
	const agentDirArg = applyAgentDirArg(cliArgs);
	if (agentDirArg.kind === "error") fail(agentDirArg.message);
	const worker = takeWorkerFlags(agentDirArg.args);
	// Auth has a separate parser (--api-key is a switch there). Never interpret
	// its arguments as messages or put a login invocation in a run manifest.
	if (worker.piArgs[0] === "auth") runCliHost(worker.piArgs);
	if (await runPackageCommand(worker.piArgs)) return;
	const parsed = parseArgs(worker.piArgs);
	const spec = worker.staticExtensions ?? (bundled && !parsed.noExtensions ? "all" : "none");
	const staticExtensions = selectStaticExtensions(available, spec);
	const staticFactories: InlineExtension[] = staticExtensions.map((extension) => ({
		name: extension.name,
		factory: extension.factory,
	}));

	for (const d of parsed.diagnostics) {
		process.stderr.write(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}\n`);
	}
	if (parsed.diagnostics.some((d) => d.type === "error")) process.exit(1);
	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}
	if (parsed.help) {
		console.log([
			`pi-native ${VERSION} (pi-scriptc): ${ui ? "interactive, " : ""}print, JSON and RPC modes.`,
			`Static extensions: ${available.map((e) => e.name).join(", ") || "(none)"} (default: ${bundled ? "all" : "none"})`,
			`  -p, --print                        Print the result and exit${ui ? " instead of opening the TUI" : ""}`,
			"  --mode json|rpc                    Emit events or accept RPC commands",
			"  --model <provider/id>              Select a model, e.g. openai/gpt-4o",
			"  --provider <id> --model <model>    Select a provider and model separately",
			"  @<file>                            Attach text or an image to your prompt",
			"  --agent-dir <dir>                  Choose the directory for settings, models and credentials",
			...(ui ? [
				"  -r, --resume                       Pick a saved session in the terminal",
				"  --tui-mode regular|fullscreen      Choose the terminal renderer",
			] : []),
			...(HAS_NODE_HOSTS ? [
				"  --node-tui                         Use the optional Node CLI for OAuth and other providers",
			] : []),
			"  -c, --continue                     Continue the latest session",
			"  --session <path|id>                Open a session by path or local ID prefix",
			"  --fork <path|id>                   Fork a session into the current directory",
			"  --export <file> [output]           Export a session to HTML and exit",
			...(HAS_NODE_HOSTS ? [
				"  auth login <provider>              Sign in with Pi (see auth --help for check and logout)",
				"  --list-models [search]             Show models in Pi's catalog",
			] : []),
			"  --static-extensions all|none|a,b   Select compiled extensions",
			"  install|remove <source>, list      Manage packages and native plugins (see install --help)",
			...(HAS_NODE_HOSTS ? [
				"  plugin build <name|path>...        Compile extensions for this pi-native (see plugin --help)",
				"  bundle <name|path>... [-o DIR]     Build a worker with these extensions (see bundle --help)",
			] : []),
			"Chat Completions, OpenAI Responses and Anthropic Messages run natively with API keys.",
			...(ui ? [`The terminal and --resume run natively.${HAS_NODE_HOSTS ? "" : " This build does not use Node."}`] : [
				`This build has no terminal UI.${HAS_NODE_HOSTS ? "" : " It does not use Node."}`,
			]),
			HAS_NODE_HOSTS
				? "--node-tui, auth, saved OAuth, --list-models, image conversion and extensions that are not compiled use Node 22.19+ (PI_SCRIPTC_NODE)."
				: "OAuth, --list-models, image conversion and extensions that are not compiled need the standard build.",
		].join("\n"));
		process.exit(0);
	}
	if (parsed.export !== undefined) {
		await exportSession(parsed.export, parsed.messages[0]);
		return;
	}
	validateSessionFlags(parsed);
	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) fail("@file arguments are not supported in RPC mode");
	if (parsed.resume && (!process.stdin.isTTY || !process.stdout.isTTY)) {
		fail("--resume requires an interactive terminal. Use --session <path|id> or --continue for piped I/O.");
	}
	const mode = resolveWorkerMode(parsed);
	const agentDir = getAgentDir();
	const terminal = mode === "interactive" || parsed.resume === true;
	if (worker.nodeTui && !terminal) fail("--node-tui requires an interactive terminal");
	if (!ui && terminal && !worker.nodeTui) {
		fail(
			(parsed.resume
				? "This build has no session picker. Use --continue or --session <path|id>"
				: "This build has no terminal UI. Use -p <prompt>, --mode json or --mode rpc") +
			", or start the standard pi-native build.",
		);
	}
	const cliHost = worker.nodeTui || parsed.listModels !== undefined ||
		(!terminal && await configureHeadlessProviders(parsed, agentDir));
	const cwd = process.cwd();
	const resolvedExtensionPaths = resolveCliPaths(cwd, parsed.extensions);
	const manifest: RunManifestInput | undefined = worker.runManifest ? {
		file: worker.runManifest,
		startedAt: new Date().toISOString(),
		argv: cliArgs,
		mode,
		cliHost,
		staticExtensions: staticExtensions.map((extension) => extension.name),
		dynamicExtensions: resolvedExtensionPaths ?? [],
		terminalBuild: ui !== undefined,
	} : undefined;
	if (cliHost) {
		if (manifest) writeRunManifest(manifest);
		runCliHost(agentDirArg.args);
	}
	// A terminal session can switch providers after the first turn. Include
	// both catalogs even on first launch without credentials. Finding a saved
	// OAuth account must not redirect a plain terminal launch to Node.
	if (terminal) configureNativeCatalog(undefined, false, [], true);

	const startupSettingsManager = SettingsManager.create(cwd, agentDir);
	const startupSettingsDiagnostics = collectSettingsDiagnostics(startupSettingsManager);
	const envSessionDir = process.env[ENV_SESSION_DIR];
	const sessionDir =
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		startupSettingsManager.getSessionDir();
	if (ui && parsed.resume && !parsed.noSession && !parsed.session) {
		const selected = await ui.pickSession(cwd, sessionDir, startupSettingsManager);
		if (!selected) {
			if (manifest) writeRunManifest(manifest);
			console.log("No session selected");
			return;
		}
		parsed.session = selected;
	}
	// Keep the picker on the real terminal. The print-mode guard routes
	// stdout through stderr, which can lose Unicode and VT control sequences
	// on Windows. Start protecting protocol output once the picker has closed.
	if (mode !== "interactive") takeOverStdout();
	const sessionManager = await createSessionManager(parsed, cwd, sessionDir);
	if (parsed.name !== undefined) {
		const name = normalizeSessionName(parsed.name);
		if (name === undefined) fail("--name requires a non-empty value");
		sessionManager.appendSessionInfo(name);
	}

	// Only the first runtime uses the startup agent directory. A resumed session can have a
	// different cwd, and untrusted projects must not reuse the trusted settings snapshot.
	const resolveTrust = createProjectTrustResolver(agentDir, startupSettingsManager, parsed.projectTrustOverride, mode, ui);
	let initialSettings = !terminal && sessionManager.getCwd() === cwd ? startupSettingsManager : undefined;
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
		projectTrustContext,
	}) => {
		// A replacement gets a new resource loader, so its first load skips the reload hook.
		// Pi reaches this point only after the outgoing session has shut down.
		if (sessionStartEvent) {
			clearExtensionCache();
			await reloadExtensionSidecars();
		}
		const trustWarnings: AgentSessionRuntimeDiagnostic[] = [];
		const { projectTrusted, resourceLoaderReloadOptions } = resolveTrust(
			cwd, projectTrustContext, (message) => trustWarnings.push({ type: "warning", message }),
		);
		const settingsManager =
			projectTrusted && initialSettings ? initialSettings : SettingsManager.create(cwd, agentDir, { projectTrusted });
		initialSettings = undefined;
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: parsed.unknownFlags,
			resourceLoaderReloadOptions,
			resourceLoaderOptions: {
				onExtensionReload: reloadExtensionSidecars,
				packageCommandOutput: mode === "interactive" ? "capture" : "inherit",
				disabledBuiltinExtensions: parsed.noMcp ? ["mcp"] : undefined,
				additionalExtensionPaths: resolvedExtensionPaths,
				additionalSkillPaths: resolveCliPaths(cwd, parsed.skills),
				additionalPromptTemplatePaths: resolveCliPaths(cwd, parsed.promptTemplates),
				additionalThemePaths: resolveCliPaths(cwd, parsed.themes),
				noExtensions: parsed.noExtensions,
				noSkills: parsed.noSkills,
				noPromptTemplates: parsed.noPromptTemplates,
				noThemes: parsed.noThemes,
				noContextFiles: parsed.noContextFiles,
				systemPrompt: parsed.systemPrompt,
				appendSystemPrompt: parsed.appendSystemPrompt,
				extensionFactories: staticFactories,
			},
		});
		const { modelRuntime, resourceLoader } = services;
		const diagnostics: AgentSessionRuntimeDiagnostic[] = [
			...trustWarnings,
			...services.diagnostics,
			...collectSettingsDiagnostics(services.settingsManager),
			...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
				type: "error" as const,
				message: `Failed to load extension "${path}": ${error}`,
			})),
		];
		const patterns = mode === "interactive" ? parsed.models ?? services.settingsManager.getEnabledModels() : undefined;
		const scope = patterns?.length
			? await resolveModelScopeWithDiagnostics(patterns, modelRuntime, { signal: AbortSignal.timeout(15_000) })
			: undefined;
		if (scope) {
			for (const { type, message } of scope.diagnostics) diagnostics.push({ type, message });
		}
		const built = buildSessionOptions(
			parsed,
			modelRuntime,
			services.settingsManager,
			sessionManager.buildSessionContext().messages.length > 0,
			scope?.scopedModels ?? [],
		);
		diagnostics.push(...built.diagnostics);
		if (parsed.apiKey) {
			if (!built.options.model) {
				diagnostics.push({
					type: "error",
					message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
				});
			} else {
				await modelRuntime.setRuntimeApiKey(built.options.model.provider, parsed.apiKey);
			}
		}
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			model: built.options.model,
			thinkingLevel: built.options.thinkingLevel,
			scopedModels: built.options.scopedModels,
			tools: built.options.tools,
			excludeTools: built.options.excludeTools,
			noTools: built.options.noTools,
			readOnlyWorkerContext: true,
		});
		if (created.session.model && (parsed.thinking !== undefined || built.cliThinkingFromModel)) {
			created.session.setThinkingLevel(created.session.thinkingLevel);
		}
		if (created.modelFallbackMessage && created.session.model) {
			diagnostics.push({ type: "warning", message: created.modelFallbackMessage });
		}
		return { ...created, services, diagnostics };
	};

	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: sessionManager.getCwd(),
		agentDir,
		sessionManager,
	});
	// The selected host is only known after discovery, version checks and fallback.
	if (manifest) writeRunManifest(manifest);
	const startupDiagnostics = deduplicateDiagnostics([
		...startupSettingsDiagnostics,
		...runtime.takeUnreportedDiagnostics(),
	]);
	const hasErrors = runtime.diagnostics.some((diagnostic) => diagnostic.type === "error");
	if (mode !== "interactive" || hasErrors) writeDiagnosticsToStderr(startupDiagnostics);
	if (hasErrors) {
		if (HAS_NODE_HOSTS && mode === "interactive" && runtime.services.resourceLoader.getExtensions().errors.length > 0) {
			process.stderr.write("Dynamic extensions need Node 22.19+. To skip them, use pi-native --no-extensions.\n");
		}
		process.exit(1);
	}
	if (mode !== "interactive" && !runtime.session.model) {
		process.stderr.write(`${formatNoModelsAvailableMessage()}\n`);
		process.exit(1);
	}

	if (mode !== "interactive") initTheme(runtime.services.settingsManager.getTheme(), false);
	if (mode === "rpc") {
		await runRpcMode(runtime);
		return;
	}
	const stdinContent = await readPipedStdin();
	let initialMessage: string | undefined;
	let initialImages: Awaited<ReturnType<typeof processFileArguments>>["images"] | undefined;
	if (parsed.fileArgs.length === 0) {
		const built = buildInitialMessage({ parsed, stdinContent });
		initialMessage = built.initialMessage;
		initialImages = built.initialImages;
	} else {
		const files = await processFileArguments(parsed.fileArgs, { autoResizeImages: false });
		const built = buildInitialMessage({ parsed, fileText: files.text, fileImages: files.images, stdinContent });
		initialMessage = built.initialMessage;
		initialImages = built.initialImages;
	}
	if (ui && mode === "interactive") {
		await ui.run(runtime, {
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			startupDiagnostics,
			autoTrustOnReloadCwd: parsed.projectTrustOverride === undefined && !hasTrustRequiringProjectResources(runtime.cwd)
				? runtime.cwd : undefined,
			tuiMode: parsed.tuiMode,
			initialThemeSetting: parsed.useTheme,
			verbose: parsed.verbose,
			programResumeFlags: parsed.resumeFlags,
		});
		return;
	}
	const exitCode = await runPrintMode(runtime, {
		mode: mode === "json" ? "json" : "text",
		messages: parsed.messages,
		initialMessage,
		initialImages,
	});
	restoreStdout();
	// The runtime is disposed (session_shutdown has run), so the extension host has nothing left to do. Under Node
	// its pipes would otherwise keep this process alive.
	await shutdownExtensionSidecar();
	if (exitCode !== 0) process.exitCode = exitCode;
}
