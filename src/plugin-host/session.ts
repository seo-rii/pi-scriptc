import { type FileEntry, SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
import type { ReadonlySessionManager } from "pi-src/coding-agent/src/pi-scriptc/plugin-views.ts";
import { session, state } from "../ext-host/core.ts";

let manager: SessionManager | undefined;

export function sessionChanged(): void {
	manager = undefined;
}

/** Pi's SessionManager over the mirrored entries, built when a plugin first reads the session after a change. */
function mirrorManager(): SessionManager {
	if (manager) return manager;
	const entries: unknown[] = [];
	if (session.header !== undefined) entries.push(session.header);
	for (const entry of session.entries) entries.push(entry);
	const mirror = SessionManager.inMemory(session.cwd ?? state.cwd, undefined, entries as FileEntry[]);
	if (session.leafId === null) {
		if (mirror.getLeafId() !== null) mirror.resetLeaf();
	} else if (mirror.getLeafId() !== session.leafId && mirror.getEntry(session.leafId)) {
		mirror.branch(session.leafId);
	}
	manager = mirror;
	return mirror;
}

/** Live: a plugin may keep ctx.sessionManager and read later entries from it. */
export const nativeSession: ReadonlySessionManager = {
	getCwd: () => session.cwd ?? state.cwd,
	getSessionDir: () => session.dir ?? "",
	getSessionId: () => (session.id === "" ? mirrorManager().getSessionId() : session.id),
	getSessionFile: () => session.file,
	getLeafId: () => mirrorManager().getLeafId(),
	getLeafEntry: () => mirrorManager().getLeafEntry(),
	getEntry: (id) => mirrorManager().getEntry(id),
	getLabel: (id) => mirrorManager().getLabel(id),
	getBranch: (fromId) => mirrorManager().getBranch(fromId),
	buildContextEntries: () => mirrorManager().buildContextEntries(),
	getHeader: () => mirrorManager().getHeader(),
	getEntries: () => mirrorManager().getEntries(),
	getTree: () => mirrorManager().getTree(),
	getSessionName: () => mirrorManager().getSessionName(),
};
