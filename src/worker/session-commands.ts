// Session operations shared by print, JSON and RPC startup. Keep standalone
// export ahead of runtime creation so it needs neither a model nor extensions.
import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { Args } from "pi-src/coding-agent/src/cli/args.ts";
import { APP_NAME } from "pi-src/coding-agent/src/config.ts";
import { exportFromFile } from "pi-src/coding-agent/src/core/export-html/index.ts";
import { assertValidSessionId, SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
import { normalizePath, resolvePath } from "pi-src/coding-agent/src/utils/paths.ts";
import { fail } from "./flags.ts";

export async function exportSession(input: string, output?: string): Promise<void> {
	if (!input || input.startsWith("--")) fail("--export requires a session file");
	try {
		// Check the actual destination, including a default name that may be a
		// hard link or symlink back to the JSONL file.
		const source = resolvePath(input);
		if (!existsSync(source)) fail(`File not found: ${source}`);
		const stat = statSync(source);
		if (!stat.isFile() || stat.size === 0) fail(`Invalid session file: ${source}`);
		const name = output || `${APP_NAME}-session-${basename(source, ".jsonl")}.html`;
		// Use the same normalization as exportFromFile. Resolving ".." before
		// following a directory symlink could check a different destination.
		const target = normalizePath(name);
		if (existsSync(target)) {
			const dest = statSync(target);
			if (stat.dev === dest.dev && stat.ino === dest.ino) fail("Cannot export over the source session");
		}
		const path = await exportFromFile(source, name);
		console.log(`Exported to: ${path}`);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
	}
}

export function validateSessionFlags(parsed: Args): void {
	// Pi's argument parser leaves a trailing option with no value in unknownFlags.
	if (parsed.unknownFlags.has("export")) fail("--export requires a session file");
	if (parsed.unknownFlags.has("fork") || parsed.fork === "" || parsed.fork?.startsWith("--")) {
		fail("--fork requires a session file or ID");
	}
	if (!parsed.fork && parsed.sessionId === undefined) return;
	const conflicts: string[] = [];
	if (parsed.session) conflicts.push("--session");
	if (parsed.continue) conflicts.push("--continue");
	if (parsed.resume) conflicts.push("--resume");
	if (parsed.fork && parsed.noSession) conflicts.push("--no-session");
	if (conflicts.length > 0) {
		fail(`${parsed.fork ? "--fork" : "--session-id"} cannot be combined with ${conflicts.join(", ")}`);
	}
	if (parsed.sessionId !== undefined) {
		try {
			assertValidSessionId(parsed.sessionId);
		} catch (error) {
			fail(error instanceof Error ? error.message : String(error));
		}
	}
}

async function sessionPath(arg: string, cwd: string, sessionDir: string | undefined, fork: boolean): Promise<string> {
	const path = resolvePath(arg, cwd);
	// Pi treats a bare name as an ID, even when a file shares its name.
	// Use ./name to open a file without a .jsonl suffix.
	if (arg.includes("/") || arg.includes("\\") || arg.endsWith(".jsonl")) {
		if (!existsSync(path)) fail(`No session file at '${arg}'`);
		return path;
	}

	// Match Pi's order: exact local ID, local prefix, then global ID or
	// prefix. Only an explicit fork can copy another project's session.
	const exact = SessionManager.findById(cwd, arg, sessionDir);
	if (exact) return exact;
	const local = (await SessionManager.list(cwd, sessionDir)).find((s) => s.id.startsWith(arg));
	if (local) return local.path;
	if (fork) {
		const all = await SessionManager.listAll(sessionDir);
		const match = all.find((s) => s.id === arg) ?? all.find((s) => s.id.startsWith(arg));
		if (match) return match.path;
	}
	fail(`No session found matching '${arg}'`);
}

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
): Promise<SessionManager> {
	try {
		if (parsed.noSession || parsed.help || parsed.listModels !== undefined) {
			return SessionManager.inMemory(cwd, { id: parsed.sessionId });
		}
		if (parsed.sessionId) {
			const existing = SessionManager.findById(cwd, parsed.sessionId, sessionDir);
			if (existing) {
				if (parsed.fork) fail(`Session already exists with id '${parsed.sessionId}'`);
				return SessionManager.open(existing, sessionDir);
			}
		}
		if (parsed.fork) {
			const source = await sessionPath(parsed.fork, cwd, sessionDir, true);
			return SessionManager.forkFrom(source, cwd, sessionDir, { id: parsed.sessionId });
		}
		if (parsed.session) {
			return SessionManager.open(await sessionPath(parsed.session, cwd, sessionDir, false), sessionDir);
		}
		if (parsed.continue) return SessionManager.continueRecent(cwd, sessionDir);
		return SessionManager.create(cwd, sessionDir, { id: parsed.sessionId });
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
	}
}
