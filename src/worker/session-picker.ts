import { selectSession } from "pi-src/coding-agent/src/cli/session-picker.ts";
import { SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
import type { SettingsManager } from "pi-src/coding-agent/src/core/settings-manager.ts";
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
