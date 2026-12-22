// The worker's screens. Each loads when it opens, because the Markdown, editor and highlighting modules account for
// about half of the startup time.
//
// An entry passes this object to main(). cli-headless.ts does not, and nothing else may refer to these modules:
// scriptc compiles every import() it reaches, even behind a condition that is false at compile time.
import { createProjectTrustContext } from "pi-src/coding-agent/src/cli/project-trust.ts";
import type { AgentSessionRuntime } from "pi-src/coding-agent/src/core/agent-session-runtime.ts";
import type { ProjectTrustContext } from "pi-src/coding-agent/src/core/extensions/types.ts";
import type { SettingsManager } from "pi-src/coding-agent/src/core/settings-manager.ts";
import type { InteractiveModeOptions } from "pi-src/coding-agent/src/modes/interactive/interactive-mode.ts";

export interface TerminalUI {
	/** Pi's context for project_trust hooks and the trust prompt on the startup screen. */
	trustContext(cwd: string, settings: SettingsManager): ProjectTrustContext;
	pickSession(cwd: string, sessionDir: string | undefined, settings: SettingsManager): Promise<string | null>;
	run(runtime: AgentSessionRuntime, options: InteractiveModeOptions): Promise<void>;
}

export const terminalUI: TerminalUI = {
	trustContext: (cwd, settings) =>
		createProjectTrustContext({ cwd, mode: "interactive", settingsManager: settings, hasUI: true }),
	pickSession: async (cwd, sessionDir, settings) => {
		const { pickSession } = await import("./session-picker.ts");
		return pickSession(cwd, sessionDir, settings);
	},
	run: async (runtime, options) => {
		const { InteractiveMode } = await import("pi-src/coding-agent/src/modes/interactive/interactive-mode.ts");
		await new InteractiveMode(runtime, options).run();
	},
};
