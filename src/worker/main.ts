// pi-native: Pi's headless agent (print, JSON and RPC modes) compiled to a native binary by scriptc.
//
// This is a trimmed copy of the non-interactive path of Pi's main() (packages/coding-agent/src/main.ts at the
// pinned commit). Every step below calls Pi's own code: parseArgs, SessionManager, SettingsManager,
// createAgentSessionServices / createAgentSessionFromServices, createAgentSessionRuntime, runPrintMode and
// runRpcMode. Left out on purpose, and refused with an error when asked for:
//   - interactive mode (the TUI), --resume (TUI picker), --export, `pi auth|install|config|mcp` subcommands;
//   - project-trust prompts: a project whose resources need trust must be trusted with --trust-project / settings;
//   - Pi's built-in extensions (llama, codemode, tool-search, mcp). Extensions come from the static registry
//     (compiled in) and from -e paths, which load through Pi's own loader into the Node sidecar host.
// Worker-only flags (consumed before Pi's parser sees the arguments):
//   --static-extensions <a,b|all|none>  override this build's default extension selection
//   --run-manifest <file>               write this run's manifest (build profile, pins, argv) as JSON
import * as fs from "node:fs";
import * as os from "node:os";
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
import type { ExtensionFactory, InlineExtension } from "pi-src/coding-agent/src/core/extensions/types.ts";
import { resolveCliModel } from "pi-src/coding-agent/src/core/model-resolver.ts";
import { restoreStdout, takeOverStdout } from "pi-src/coding-agent/src/core/output-guard.ts";
import type { CreateAgentSessionOptions } from "pi-src/coding-agent/src/core/sdk.ts";
import { SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
import { collectSettingsDiagnostics, deduplicateDiagnostics } from "pi-src/coding-agent/src/core/settings-diagnostics.ts";
import { SettingsManager } from "pi-src/coding-agent/src/core/settings-manager.ts";
import { writeDiagnosticsToStderr } from "pi-src/coding-agent/src/modes/diagnostics-stderr.ts";
import { runPrintMode } from "pi-src/coding-agent/src/modes/print-mode.ts";
import { runRpcMode } from "pi-src/coding-agent/src/modes/rpc/rpc-mode.ts";
import { initTheme } from "pi-src/coding-agent/src/modes/interactive/theme/theme.ts";
import { shutdownExtensionSidecar } from "pi-src/coding-agent/src/pi-scriptc/ext-sidecar.ts";
import { isLocalPath, normalizePath, resolvePath } from "pi-src/coding-agent/src/utils/paths.ts";
import { BUILD_INFO } from "../generated/build-info.ts";
import { runBundle } from "./bundle.ts";

type WorkerMode = "print" | "json" | "rpc";

function fail(message: string): never {
	process.stderr.write(`Error: ${message}\n`);
	process.exit(1);
}

interface WorkerFlags {
	staticExtensions: string | undefined;
	runManifest: string | undefined;
	piArgs: string[];
}

function takeWorkerFlags(args: string[]): WorkerFlags {
	const piArgs: string[] = [];
	let staticExtensions: string | undefined;
	let runManifest: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--static-extensions" || arg === "--run-manifest") {
			const value = args[i + 1];
			if (value === undefined) fail(`${arg} requires a value`);
			if (arg === "--static-extensions") staticExtensions = value;
			else runManifest = value;
			i++;
			continue;
		}
		piArgs.push(arg);
	}
	return { staticExtensions, runManifest, piArgs };
}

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
	// Pi falls back to print mode whenever stdin or stdout is not a TTY; the worker has no interactive mode.
	return "print";
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolvePath(value, cwd) : value));
}

function refuseUnsupported(parsed: Args): void {
	if (parsed.resume) fail("--resume needs the interactive session picker, which pi-native does not include");
	if (parsed.export) fail("--export is not included in pi-native");
	if (parsed.fork) fail("--fork is not included in pi-native yet");
	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) fail("@file arguments are not supported in RPC mode");
}

function createSessionManager(parsed: Args, cwd: string, sessionDir: string | undefined): SessionManager {
	if (parsed.noSession || parsed.help || parsed.listModels !== undefined) {
		return SessionManager.inMemory(cwd, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
	}
	if (parsed.session) {
		// pi resolves an id prefix here as well; pi-native takes a session file path.
		const sessionPath = resolvePath(parsed.session, cwd);
		if (!fs.existsSync(sessionPath)) fail(`No session file at '${parsed.session}'`);
		return SessionManager.open(sessionPath, sessionDir);
	}
	if (parsed.continue) return SessionManager.continueRecent(cwd, sessionDir);
	return SessionManager.create(cwd, sessionDir, { id: parsed.sessionId });
}

function buildSessionOptions(
	parsed: Args,
	modelRuntime: Parameters<typeof resolveCliModel>[0]["modelRuntime"],
	settingsManager: SettingsManager,
	hasExistingSession: boolean,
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
	// Without --model and without --models scoping (not included), Pi's session picks the model itself: the
	// session's last model, else the settings default, else the first available one.
	void settingsManager;
	void hasExistingSession;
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
	argv: string[];
	mode: WorkerMode;
	staticExtensions: string[];
	dynamicExtensions: string[];
}

/**
 * The per-run record the plan asks for (section 3.1): build identity, runtime, platform, the extension set and the
 * arguments, without secrets or session content. Hashes of the executable and fixtures are added by the harness
 * that launches the worker (test/conformance), which can read the files without trusting the process under test.
 */
function writeRunManifest(file: string, input: RunManifestInput): void {
	const native = process.env.PI_SCRIPTC_NATIVE === "1";
	const manifest = {
		schema: "pi-scriptc/run-manifest@1",
		build: BUILD_INFO,
		runtime: native ? "native" : "node",
		nodeVersion: native ? null : process.version,
		nodeIslands: native ? [] : null,
		piVersion: VERSION,
		mode: input.mode,
		argv: redactArgs(input.argv),
		extensions: {
			static: input.staticExtensions,
			dynamic: input.dynamicExtensions,
			dynamicHost: input.dynamicExtensions.length > 0 ? "node-sidecar" : null,
		},
		platform: process.platform,
		arch: process.arch,
		osRelease: os.release(),
		cpus: os.cpus().length,
		totalMemoryBytes: os.totalmem(),
		startedAt: new Date().toISOString(),
	};
	fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

export interface StaticExtension {
	name: string;
	factory: ExtensionFactory;
}

function selectStaticExtensions(available: StaticExtension[], spec: string): StaticExtension[] {
	if (spec === "none" || spec === "") return [];
	if (spec === "all") return [...available];
	const selected: StaticExtension[] = [];
	for (const name of spec.split(",")) {
		const trimmed = name.trim();
		const found = available.find((extension) => extension.name === trimmed);
		if (!found) fail(`Unknown static extension "${trimmed}" (available: ${available.map((e) => e.name).join(", ")})`);
		selected.push(found);
	}
	return selected;
}

export async function main(cliArgs: string[], available: StaticExtension[], bundled: boolean): Promise<void> {
	if (cliArgs[0] === "bundle") {
		runBundle(cliArgs.slice(1));
		return;
	}
	const agentDirArg = applyAgentDirArg(cliArgs);
	if (agentDirArg.kind === "error") fail(agentDirArg.message);
	const worker = takeWorkerFlags(agentDirArg.args);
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
		console.log(
			`pi-native ${VERSION} (pi-scriptc): Pi's print, JSON and RPC modes.\n` +
			`Static extensions: ${available.map((e) => e.name).join(", ") || "(none)"} (default: ${bundled ? "all" : "none"})\n` +
			"  --static-extensions all|none|a,b   Select compiled extensions\n" +
			"  bundle <name|path>... [-o DIR]     Build a worker with these extensions (see bundle --help)",
		);
		process.exit(0);
	}
	refuseUnsupported(parsed);
	const mode = resolveWorkerMode(parsed);
	const cwd = process.cwd();
	const resolvedExtensionPaths = resolveCliPaths(cwd, parsed.extensions);
	if (worker.runManifest) {
		writeRunManifest(worker.runManifest, {
			argv: cliArgs,
			mode,
			staticExtensions: staticExtensions.map((extension) => extension.name),
			dynamicExtensions: resolvedExtensionPaths ?? [],
		});
	}
	takeOverStdout();

	const agentDir = getAgentDir();
	const startupSettingsManager = SettingsManager.create(cwd, agentDir);
	const startupSettingsDiagnostics = collectSettingsDiagnostics(startupSettingsManager);
	const envSessionDir = process.env[ENV_SESSION_DIR];
	const sessionDir =
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		startupSettingsManager.getSessionDir();
	const sessionManager = createSessionManager(parsed, cwd, sessionDir);
	if (parsed.name !== undefined) {
		const name = normalizeSessionName(parsed.name);
		if (name === undefined) fail("--name requires a non-empty value");
		sessionManager.appendSessionInfo(name);
	}

	// Only the first runtime uses the startup agent directory. A resumed session can have a
	// different cwd, and untrusted projects must not reuse the trusted settings snapshot.
	let initialSettings = sessionManager.getCwd() === cwd ? startupSettingsManager : undefined;
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
	}) => {
		const projectTrusted = parsed.projectTrustOverride ?? true;
		const settingsManager =
			projectTrusted && initialSettings ? initialSettings : SettingsManager.create(cwd, agentDir, { projectTrusted });
		initialSettings = undefined;
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: parsed.unknownFlags,
			resourceLoaderOptions: {
				packageCommandOutput: "inherit",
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
			...services.diagnostics,
			...collectSettingsDiagnostics(services.settingsManager),
			...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
				type: "error" as const,
				message: `Failed to load extension "${path}": ${error}`,
			})),
		];
		const built = buildSessionOptions(
			parsed,
			modelRuntime,
			services.settingsManager,
			sessionManager.buildSessionContext().messages.length > 0,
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
			tools: built.options.tools,
			excludeTools: built.options.excludeTools,
			noTools: built.options.noTools,
			readOnlyWorkerContext: parsed.noExtensions === true && !resolvedExtensionPaths?.length && staticFactories.length === 0,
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
	const startupDiagnostics = deduplicateDiagnostics([
		...startupSettingsDiagnostics,
		...runtime.takeUnreportedDiagnostics(),
	]);
	writeDiagnosticsToStderr(startupDiagnostics);
	if (runtime.diagnostics.some((diagnostic) => diagnostic.type === "error")) process.exit(1);
	if (!runtime.session.model) {
		process.stderr.write(`${formatNoModelsAvailableMessage()}\n`);
		process.exit(1);
	}

	initTheme(runtime.services.settingsManager.getTheme(), false);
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
