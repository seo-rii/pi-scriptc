import { createProjectTrustContext } from "pi-src/coding-agent/src/cli/project-trust.ts";
import { selectSession } from "pi-src/coding-agent/src/cli/session-picker.ts";
import type { ProjectTrustContext } from "pi-src/coding-agent/src/core/extensions/types.ts";
import { type AppMode, resolveProjectTrusted } from "pi-src/coding-agent/src/core/project-trust.ts";
import type { ResourceLoaderReloadOptions } from "pi-src/coding-agent/src/core/resource-loader.ts";
import { SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
import type { SettingsManager } from "pi-src/coding-agent/src/core/settings-manager.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "pi-src/coding-agent/src/core/trust-manager.ts";
import { stopThemeWatcher } from "pi-src/coding-agent/src/modes/interactive/theme/theme.ts";

export async function pickSession(
	cwd: string,
	sessionDir: string | undefined,
	settings: SettingsManager,
): Promise<string | null> {
	try {
		return await selectSession(
			(onProgress, signal) => SessionManager.list(cwd, sessionDir, onProgress, signal),
			(onProgress, signal) => SessionManager.listAll(sessionDir, onProgress, signal),
			settings,
		);
	} finally {
		stopThemeWatcher();
	}
}

interface SessionTrust {
	projectTrusted: boolean;
	resourceLoaderReloadOptions?: ResourceLoaderReloadOptions;
}

// Keep session-only decisions for /new and /fork. A switch to another project
// resolves trust for the selected session's cwd before loading its resources.
export function interactiveTrust(
	agentDir: string,
	startupSettings: SettingsManager,
	override: boolean | undefined,
	mode: AppMode = "interactive",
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
			return { projectTrusted: trustStore.get(cwd) ?? true };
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
						projectTrustContext: context ?? createProjectTrustContext({
							cwd,
							mode,
							settingsManager: startupSettings,
							hasUI,
						}),
						onExtensionError: warn,
					});
					decisions.set(cwd, trusted);
					return trusted;
				},
			},
		};
	};
}
