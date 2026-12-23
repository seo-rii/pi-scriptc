import { existsSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import type { ProjectTrustContext } from "pi-src/coding-agent/src/core/extensions/types.ts";
import { type AppMode, resolveProjectTrusted } from "pi-src/coding-agent/src/core/project-trust.ts";
import type { ResourceLoaderReloadOptions } from "pi-src/coding-agent/src/core/resource-loader.ts";
import type { SettingsManager } from "pi-src/coding-agent/src/core/settings-manager.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "pi-src/coding-agent/src/core/trust-manager.ts";
import type { TerminalUI } from "./terminal.ts";

interface SessionTrust {
	projectTrusted: boolean;
	resourceLoaderReloadOptions?: ResourceLoaderReloadOptions;
}

// Pi's createProjectTrustContext (cli/project-trust.ts) for a run without prompts. That module refers to the
// terminal UI, which builds without a terminal must not contain.
function contextWithoutPrompts(cwd: string, mode: AppMode): ProjectTrustContext {
	return {
		cwd,
		mode: mode === "interactive" ? "tui" : mode,
		hasUI: false,
		ui: {
			select: async () => undefined,
			confirm: async () => false,
			input: async () => undefined,
			notify: (message, type = "info") => {
				if (mode === "interactive") return;
				const color = type === "error" ? chalk.red : type === "warning" ? chalk.yellow : chalk.cyan;
				console.error(color(message));
			},
		},
	};
}

// Every mode follows Pi's order: command-line override, project_trust extensions,
// saved decision, defaultProjectTrust, then the prompt. Print, JSON and RPC modes
// cannot prompt, so an undecided project stays untrusted there.
// Keep session-only decisions for /new and /fork. A switch to another project
// resolves trust for the selected session's cwd before loading its resources.
export function createProjectTrustResolver(
	agentDir: string,
	startupSettings: SettingsManager,
	override: boolean | undefined,
	mode: AppMode,
	ui: TerminalUI | undefined,
) {
	const trustStore = new ProjectTrustStore(agentDir);
	const decisions = new Map<string, boolean>();
	let firstRuntime = true;
	return (cwd: string, context: ProjectTrustContext | undefined, warn: (message: string) => void): SessionTrust => {
		// Only the first interactive runtime owns the startup screen. A running
		// TUI supplies its own context, and --resume -p ends UI after the picker.
		const hasUI = firstRuntime && mode === "interactive";
		firstRuntime = false;
		const decision = override ?? decisions.get(cwd);
		if (decision !== undefined) return { projectTrusted: decision };
		if (!hasTrustRequiringProjectResources(cwd)) {
			// Reading the store takes a lock beside trust.json. Headless runs also use
			// agent directories they cannot write to, so skip it until a decision exists.
			const saved = existsSync(join(agentDir, "trust.json")) ? trustStore.get(cwd) : null;
			return { projectTrusted: saved ?? true };
		}

		// Pi loads global and explicitly requested extensions for the trust
		// hook first, then applies its result to the same settings manager.
		return {
			projectTrusted: false,
			resourceLoaderReloadOptions: {
				resolveProjectTrust: async ({ extensionsResult }) => {
					const trusted = await resolveProjectTrusted({
						cwd,
						trustStore,
						defaultProjectTrust: startupSettings.getDefaultProjectTrust(),
						extensionsResult,
						projectTrustContext: context ??
							(ui && hasUI ? ui.trustContext(cwd, startupSettings) : contextWithoutPrompts(cwd, mode)),
						onExtensionError: warn,
					});
					decisions.set(cwd, trusted);
					return trusted;
				},
			},
		};
	};
}
