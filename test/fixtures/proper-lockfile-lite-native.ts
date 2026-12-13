// Scenarios for proper-lockfile-lite: every branch of the port that Pi can reach, run in a temp dir, one line per
// outcome (error code, message and properties, lock directory existence, callbacks), with no timings in the output.
// In the native profile (tsconfig.json paths) "proper-lockfile" is the adapter, proper-lockfile-lite.ts;
// test/proper-lockfile-lite.test.mjs bundles this entry for Node twice, with "proper-lockfile" as the adapter and as
// the real package (proper-lockfile@4.1.2), builds it with scriptc, and compares the outputs.
//
//   export PATH="$PWD/toolchain/node_modules/.bin:$PATH"
//   scriptc build test/fixtures/proper-lockfile-lite-native.ts -o out/proper-lockfile-lite/proper-lockfile-lite-native
//
// Child scenarios (exit cleanup) start this same program again: PLL_SELF is a JSON array with the command and the
// arguments that run it (`[node, bundle]` or `[exe]`), and `--child <mode> <file>` selects the child's part.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import lockfile from "proper-lockfile";
import { retryTimeouts } from "../../.stage/pi/packages/coding-agent/src/pi-scriptc/proper-lockfile-lite.ts";
import { retryDigest } from "./proper-lockfile-lite-retry-corpus.ts";

const IS_WINDOWS = process.platform === "win32";

interface ErrorFields {
	code?: string;
	file?: string;
	syscall?: string;
	path?: string;
}

let roots: string[] = [];

function norm(text: string): string {
	let out = text;
	for (const root of roots) out = out.split(root).join("<root>");
	return out.split("\\").join("/");
}

function describeError(error: unknown): string {
	if (!(error instanceof Error)) return `non-error ${String(error)}`;
	const fields = error as Error & ErrorFields;
	const parts = [`code=${fields.code ?? "-"}`, `message=${norm(error.message)}`];
	if (fields.file !== undefined) parts.push(`file=${norm(fields.file)}`);
	if (fields.syscall !== undefined) parts.push(`syscall=${fields.syscall}`);
	if (fields.path !== undefined) parts.push(`path=${norm(fields.path)}`);
	parts.push(`codeIn=${"code" in error}`);
	return parts.join(" ");
}

function exists(file: string): string {
	return fs.existsSync(file) ? "exists" : "absent";
}

function sleep(ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

function trySync(label: string, out: string[], fn: () => void): void {
	try {
		fn();
		out.push(`${label}: ok`);
	} catch (error) {
		out.push(`${label}: ${describeError(error)}`);
	}
}

async function tryAsync(label: string, out: string[], fn: () => Promise<void>): Promise<void> {
	try {
		await fn();
		out.push(`${label}: ok`);
	} catch (error) {
		out.push(`${label}: ${describeError(error)}`);
	}
}

/** Sets the lock directory's mtime `ageMs` in the past. */
function age(dir: string, ageMs: number): void {
	const when = new Date(Date.now() - ageMs);
	fs.utimesSync(dir, when, when);
}

/** Whether the lock directory's mtime was set by mtime-precision's probe (utimes after mkdir) rather than by mkdir. */
function probed(dir: string): string {
	if (IS_WINDOWS) return "probe-unchecked";
	const stat = fs.statSync(dir);
	return stat.mtimeMs !== stat.ctimeMs && stat.mtime.getTime() % 1000 === 5 ? "probed" : "not-probed";
}

// ---------------------------------------------------------------------------------------------------------------

async function precisionScenarios(dir: string, out: string[]): Promise<void> {
	// Must run first: lock() probes the precision once per process (graceful-fs caches it), lockSync() every time.
	const a = path.join(dir, "precision-a");
	const b = path.join(dir, "precision-b");
	const c = path.join(dir, "precision-c");
	const releaseA = await lockfile.lock(a, { realpath: false });
	out.push(`precision first async: ${probed(`${a}.lock`)}`);
	const releaseB = await lockfile.lock(b, { realpath: false });
	out.push(`precision second async: ${probed(`${b}.lock`)}`);
	const releaseC = lockfile.lockSync(c, { realpath: false });
	out.push(`precision sync: ${probed(`${c}.lock`)}`);
	await releaseA();
	await releaseB();
	releaseC();
	out.push(`precision released: ${exists(`${a}.lock`)} ${exists(`${b}.lock`)} ${exists(`${c}.lock`)}`);
}

async function basicScenarios(dir: string, out: string[]): Promise<void> {
	const file = path.join(dir, "basic");
	fs.writeFileSync(file, "x");

	out.push(`basic checkSync before: ${lockfile.checkSync(file)}`);
	const release = lockfile.lockSync(file);
	out.push(`basic lockSync: ${exists(`${file}.lock`)} checkSync=${lockfile.checkSync(file)}`);
	out.push(`basic check async: ${await lockfile.check(file)}`);
	trySync("basic double lockSync", out, () => {
		lockfile.lockSync(file);
	});
	await tryAsync("basic double lock", out, async () => {
		await lockfile.lock(file);
	});
	await tryAsync("basic double lock with stale", out, async () => {
		await lockfile.lock(file, { stale: 5000 });
	});
	release();
	out.push(`basic released: ${exists(`${file}.lock`)} checkSync=${lockfile.checkSync(file)}`);
	trySync("basic release twice", out, () => {
		release();
	});

	const releaseAsync = await lockfile.lock(file);
	out.push(`basic lock async: ${exists(`${file}.lock`)}`);
	trySync("basic lockSync while async held", out, () => {
		lockfile.lockSync(file);
	});
	await tryAsync("basic async release", out, () => releaseAsync());
	out.push(`basic async released: ${exists(`${file}.lock`)}`);
	await tryAsync("basic async release twice", out, () => releaseAsync());

	// The release of a lock released through unlock().
	const releaseU = await lockfile.lock(file);
	await tryAsync("basic unlock", out, () => lockfile.unlock(file));
	out.push(`basic unlocked: ${exists(`${file}.lock`)}`);
	await tryAsync("basic release after unlock", out, () => releaseU());
	await tryAsync("basic unlock not held", out, () => lockfile.unlock(file));
	trySync("basic unlockSync not held", out, () => {
		lockfile.unlockSync(file);
	});
	const releaseS = lockfile.lockSync(file);
	trySync("basic unlockSync", out, () => {
		lockfile.unlockSync(file);
	});
	trySync("basic release after unlockSync", out, () => {
		releaseS();
	});

	// Lock directory removed by someone else before the release: ENOENT is ignored.
	const releaseGone = lockfile.lockSync(file);
	fs.rmdirSync(`${file}.lock`);
	trySync("basic release of removed dir", out, () => {
		releaseGone();
	});

	// Lock directory not empty at release: rmdir fails, the lock counts as released anyway.
	const releaseFull = lockfile.lockSync(file);
	fs.writeFileSync(path.join(`${file}.lock`, "junk"), "");
	trySync("basic release of non-empty dir", out, () => {
		releaseFull();
	});
	trySync("basic release of non-empty dir again", out, () => {
		releaseFull();
	});
	out.push(`basic non-empty: ${exists(`${file}.lock`)}`);
	fs.rmSync(`${file}.lock`, { recursive: true, force: true });

	const releaseFullAsync = await lockfile.lock(file);
	fs.writeFileSync(path.join(`${file}.lock`, "junk"), "");
	await tryAsync("basic async release of non-empty dir", out, () => releaseFullAsync());
	fs.rmSync(`${file}.lock`, { recursive: true, force: true });

	// Relative path with realpath: false (path.resolve against the cwd).
	const relative = path.relative(process.cwd(), file);
	const releaseRel = lockfile.lockSync(relative, { realpath: false });
	trySync("basic relative double", out, () => {
		lockfile.lockSync(file, { realpath: false });
	});
	out.push(`basic relative: ${exists(`${file}.lock`)} check=${lockfile.checkSync(relative, { realpath: false })}`);
	releaseRel();
	out.push(`basic relative released: ${exists(`${file}.lock`)}`);
}

async function staleScenarios(dir: string, out: string[]): Promise<void> {
	const file = path.join(dir, "stale");
	fs.writeFileSync(file, "x");
	const lockDir = `${file}.lock`;

	const cases: Array<[string, number, LockOptionsLike]> = [
		["default 60s", 60_000, {}],
		["default 5s", 5_000, {}],
		["stale 2000 age 1000", 1_000, { stale: 2000 }],
		["stale 2000 age 3000", 3_000, { stale: 2000 }],
		["stale 0 age 3000", 3_000, { stale: 0 }],
		["stale 0 age 1000", 1_000, { stale: 0 }],
		["stale 1 age 2500", 2_500, { stale: 1 }],
		["stale undefined age 5000", 5_000, { stale: undefined }],
		["stale -5 age 2500", 2_500, { stale: -5 }],
	];
	for (const [label, ageMs, options] of cases) {
		fs.mkdirSync(lockDir);
		age(lockDir, ageMs);
		trySync(`stale sync ${label}`, out, () => {
			const release = lockfile.lockSync(file, options);
			out.push(`stale sync ${label} took over: ${probed(lockDir)}`);
			release();
		});
		out.push(`stale sync ${label} after: ${exists(lockDir)}`);
		fs.rmSync(lockDir, { recursive: true, force: true });

		fs.mkdirSync(lockDir);
		age(lockDir, ageMs);
		await tryAsync(`stale async ${label}`, out, async () => {
			const release = await lockfile.lock(file, options);
			await release();
		});
		out.push(`stale check ${label}: ${lockfile.checkSync(file, options)} ${await lockfile.check(file, options)}`);
		fs.rmSync(lockDir, { recursive: true, force: true });
	}

	// A stale lock directory that is not empty cannot be removed.
	fs.mkdirSync(lockDir);
	fs.writeFileSync(path.join(lockDir, "junk"), "");
	age(lockDir, 60_000);
	trySync("stale non-empty sync", out, () => {
		lockfile.lockSync(file);
	});
	await tryAsync("stale non-empty async", out, async () => {
		await lockfile.lock(file);
	});
	out.push(`stale non-empty after: ${exists(lockDir)}`);
	fs.rmSync(lockDir, { recursive: true, force: true });

	// check() of a stale lock (stale is at least 2000).
	fs.mkdirSync(lockDir);
	age(lockDir, 2_500);
	out.push(`stale check 1000: ${lockfile.checkSync(file, { stale: 1000 })} ${await lockfile.check(file, { stale: 1000 })}`);
	out.push(`stale check 3000: ${lockfile.checkSync(file, { stale: 3000 })} ${await lockfile.check(file, { stale: 3000 })}`);
	out.push(`stale check undefined: ${lockfile.checkSync(file, { stale: undefined })}`);
	fs.rmSync(lockDir, { recursive: true, force: true });
}

type LockOptionsLike = Parameters<typeof lockfile.lockSync>[1];

async function pathScenarios(dir: string, out: string[]): Promise<void> {
	const target = path.join(dir, "target");
	fs.writeFileSync(target, "x");

	// Missing files: realpath fails (ENOENT, the lstat of the first missing component), realpath: false locks anyway.
	const missing = path.join(dir, "missing");
	trySync("path missing sync", out, () => {
		lockfile.lockSync(missing);
	});
	await tryAsync("path missing async", out, async () => {
		await lockfile.lock(missing);
	});
	trySync("path missing deep sync", out, () => {
		lockfile.lockSync(path.join(dir, "missing-dir", "deeper", "file"));
	});
	await tryAsync("path missing deep async", out, async () => {
		await lockfile.lock(path.join(dir, "missing-dir", "deeper", "file"));
	});
	trySync("path missing checkSync", out, () => {
		lockfile.checkSync(missing);
	});
	await tryAsync("path missing check", out, async () => {
		await lockfile.check(missing);
	});
	trySync("path missing unlockSync", out, () => {
		lockfile.unlockSync(missing);
	});
	out.push(`path missing check realpath false: ${lockfile.checkSync(missing, { realpath: false })}`);
	trySync("path missing realpath false", out, () => {
		const release = lockfile.lockSync(missing, { realpath: false });
		out.push(`path missing realpath false: ${exists(`${missing}.lock`)} ${exists(missing)}`);
		release();
	});
	trySync("path missing parent realpath false", out, () => {
		lockfile.lockSync(path.join(dir, "missing-dir", "file"), { realpath: false });
	});
	await tryAsync("path missing parent realpath false async", out, async () => {
		await lockfile.lock(path.join(dir, "missing-dir", "file"), { realpath: false });
	});
	trySync("path parent is a file", out, () => {
		lockfile.lockSync(path.join(target, "inner"), { realpath: false });
	});
	trySync("path parent is a file realpath", out, () => {
		lockfile.lockSync(path.join(target, "inner"));
	});

	// lockfilePath (trust-manager.ts: lock a directory, keep the lock next to a file inside it).
	const trustDir = path.join(dir, "trust");
	fs.mkdirSync(trustDir);
	const trustFile = path.join(trustDir, "trusted.json");
	const trustLock = `${trustFile}.lock`;
	// The "default path while held" step below locks trustDir again, which replaces this lock's entry in the module's
	// lock map (proper-lockfile@4.1.2 does the same), so this lock's update timer is never cleared. When the whole run
	// takes longer than the update interval (5 s, seen on windows-latest), that timer fires after the temp directory is
	// gone and reports ECOMPROMISED, which the default handler throws. Ignore it here, for the package and the adapter.
	const releaseTrust = lockfile.lockSync(trustDir, {
		realpath: false,
		lockfilePath: trustLock,
		onCompromised: () => {},
	});
	out.push(`path lockfilePath: ${exists(trustLock)} ${exists(`${trustDir}.lock`)}`);
	out.push(`path lockfilePath check: ${lockfile.checkSync(trustDir, { realpath: false, lockfilePath: trustLock })}`);
	out.push(`path lockfilePath check default path: ${lockfile.checkSync(trustDir, { realpath: false })}`);
	trySync("path lockfilePath double", out, () => {
		lockfile.lockSync(trustDir, { realpath: false, lockfilePath: trustLock });
	});
	trySync("path lockfilePath default path while held", out, () => {
		const release = lockfile.lockSync(trustDir, { realpath: false });
		out.push(`path lockfilePath default path: ${exists(`${trustDir}.lock`)}`);
		release();
	});
	trySync("path lockfilePath unlockSync", out, () => {
		lockfile.unlockSync(trustDir, { realpath: false, lockfilePath: trustLock });
	});
	out.push(`path lockfilePath unlocked: ${exists(trustLock)}`);
	trySync("path lockfilePath release after unlock", out, () => {
		releaseTrust();
	});
	const releaseEmpty = lockfile.lockSync(trustDir, { realpath: false, lockfilePath: "" });
	out.push(`path lockfilePath empty: ${exists(`${trustDir}.lock`)}`);
	releaseEmpty();
	await tryAsync("path lockfilePath async", out, async () => {
		const release = await lockfile.lock(trustDir, { realpath: false, lockfilePath: trustLock });
		out.push(`path lockfilePath async: ${exists(trustLock)} ${await lockfile.check(trustDir, { realpath: false, lockfilePath: trustLock })}`);
		await release();
		out.push(`path lockfilePath async released: ${exists(trustLock)}`);
	});

	if (IS_WINDOWS) {
		out.push("path symlinks: skipped on win32");
		return;
	}
	// Symlinks: realpath locks the target, realpath: false (or an explicitly undefined realpath) the link.
	const link = path.join(dir, "link");
	fs.symlinkSync(target, link);
	const releaseLink = lockfile.lockSync(link);
	out.push(`path symlink realpath: ${exists(`${target}.lock`)} ${exists(`${link}.lock`)}`);
	trySync("path symlink target while link held", out, () => {
		lockfile.lockSync(target);
	});
	await tryAsync("path symlink link async while held", out, async () => {
		await lockfile.lock(link);
	});
	out.push(`path symlink check: ${lockfile.checkSync(link)} ${lockfile.checkSync(link, { realpath: false })}`);
	trySync("path symlink unlockSync link realpath false", out, () => {
		lockfile.unlockSync(link, { realpath: false });
	});
	releaseLink();
	out.push(`path symlink released: ${exists(`${target}.lock`)}`);
	const releaseNoReal = lockfile.lockSync(link, { realpath: false });
	out.push(`path symlink realpath false: ${exists(`${target}.lock`)} ${exists(`${link}.lock`)}`);
	releaseNoReal();
	const releaseUndef = lockfile.lockSync(link, { realpath: undefined });
	out.push(`path symlink realpath undefined: ${exists(`${target}.lock`)} ${exists(`${link}.lock`)}`);
	releaseUndef();

	// Symlinked directory in the middle of the path, dangling links and loops.
	const realDir = path.join(dir, "real-dir");
	fs.mkdirSync(realDir);
	fs.writeFileSync(path.join(realDir, "f"), "");
	fs.symlinkSync(realDir, path.join(dir, "dir-link"));
	const releaseMid = lockfile.lockSync(path.join(dir, "dir-link", "f"));
	out.push(`path dir symlink: ${exists(path.join(realDir, "f.lock"))}`);
	releaseMid();
	trySync("path dir symlink missing", out, () => {
		lockfile.lockSync(path.join(dir, "dir-link", "nope", "f"));
	});
	fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "dangling"));
	trySync("path dangling", out, () => {
		lockfile.lockSync(path.join(dir, "dangling"));
	});
	await tryAsync("path dangling async", out, async () => {
		await lockfile.lock(path.join(dir, "dangling"));
	});
	fs.symlinkSync("loop-b", path.join(dir, "loop-a"));
	fs.symlinkSync("loop-a", path.join(dir, "loop-b"));
	trySync("path loop", out, () => {
		lockfile.lockSync(path.join(dir, "loop-a"));
	});
	fs.symlinkSync("target", path.join(dir, "relative-link"));
	const releaseRelLink = lockfile.lockSync(path.join(dir, "relative-link"));
	out.push(`path relative symlink: ${exists(`${target}.lock`)}`);
	releaseRelLink();
	const releaseDangling = lockfile.lockSync(path.join(dir, "dangling"), { realpath: false });
	out.push(`path dangling realpath false: ${exists(path.join(dir, "dangling.lock"))}`);
	releaseDangling();
}

async function optionScenarios(dir: string, out: string[]): Promise<void> {
	const file = path.join(dir, "options");
	fs.writeFileSync(file, "x");

	// Sync retries are refused before anything happens (adapter.js toSyncOptions).
	trySync("options lockSync retries 1", out, () => {
		lockfile.lockSync(file, { retries: 1 });
	});
	trySync("options lockSync retries object 2", out, () => {
		lockfile.lockSync(file, { retries: { retries: 2 } });
	});
	trySync("options lockSync retries object 0", out, () => {
		lockfile.lockSync(file, { retries: { retries: 0, minTimeout: 5 } })();
	});
	trySync("options lockSync retries -1", out, () => {
		lockfile.lockSync(file, { retries: -1 })();
	});
	trySync("options lockSync retries 0", out, () => {
		lockfile.lockSync(file, { retries: 0 })();
	});
	trySync("options lockSync retries object without count (free lock)", out, () => {
		lockfile.lockSync(file, { retries: { factor: 3 } })();
	});
	trySync("options unlockSync retries", out, () => {
		lockfile.unlockSync(file, { retries: 1 });
	});
	trySync("options checkSync retries", out, () => {
		lockfile.checkSync(file, { retries: { retries: 3 } });
	});

	// retry.js: minTimeout greater than maxTimeout.
	trySync("options minTimeout > maxTimeout sync", out, () => {
		lockfile.lockSync(file, { retries: { retries: 0, minTimeout: 10, maxTimeout: 5 } });
	});
	await tryAsync("options minTimeout > maxTimeout async", out, async () => {
		await lockfile.lock(file, { realpath: false, retries: { retries: 3, minTimeout: 10, maxTimeout: 5 } });
	});
	out.push(`options minTimeout > maxTimeout left: ${exists(`${file}.lock`)}`);

	// Retries with a lock that is held for the whole wait: retries + 1 attempts, then the most frequent error.
	const release = lockfile.lockSync(file);
	await tryAsync("options retries exhausted", out, async () => {
		await lockfile.lock(file, { retries: { retries: 2, factor: 1, minTimeout: 20, maxTimeout: 20 } });
	});
	await tryAsync("options retries randomized", out, async () => {
		await lockfile.lock(file, { retries: { retries: 3, randomize: true, factor: 1.5, minTimeout: 5, maxTimeout: 25 } });
	});
	await tryAsync("options retries maxRetryTime", out, async () => {
		await lockfile.lock(file, { retries: { retries: 10, factor: 1, minTimeout: 30, maxTimeout: 30, maxRetryTime: 70 } });
	});
	await tryAsync("options retries undefined count", out, async () => {
		await lockfile.lock(file, { retries: { retries: undefined, minTimeout: 5 } });
	});
	await tryAsync("options retries oauth-like", out, async () => {
		await lockfile.lock(file, {
			realpath: false,
			stale: 30_000,
			retries: { retries: 50 / 20, factor: 1, minTimeout: 20, maxTimeout: 20 },
			onCompromised: () => {},
		});
	});
	release();
}

async function retryUntilReleased(
	dir: string,
	name: string,
	holdMs: number,
	options: LockOptionsLike,
	out: string[],
): Promise<void> {
	const file = path.join(dir, name);
	fs.writeFileSync(file, "x");
	const holder = await lockfile.lock(file);
	setTimeout(() => {
		void holder();
	}, holdMs);
	await tryAsync(`timing ${name}`, out, async () => {
		const release = await lockfile.lock(file, options);
		out.push(`timing ${name} held: ${exists(`${file}.lock`)}`);
		await release();
	});
	out.push(`timing ${name} after: ${exists(`${file}.lock`)}`);
}

class Compromise {
	error: Error | null = null;
	calls = 0;
}

async function waitFor(compromise: Compromise, limitMs: number): Promise<void> {
	const start = Date.now();
	while (compromise.calls === 0 && Date.now() - start < limitMs) await sleep(25);
}

async function compromisedByRemoval(dir: string, out: string[], sync: boolean): Promise<void> {
	const name = sync ? "compromised-removed-sync" : "compromised-removed";
	const file = path.join(dir, name);
	fs.writeFileSync(file, "x");
	const compromise = new Compromise();
	const onCompromised = (error: Error): void => {
		compromise.calls++;
		compromise.error = error;
	};
	const options: LockOptionsLike = { stale: 2000, update: 1000, onCompromised };
	const releaseSync = sync ? lockfile.lockSync(file, options) : null;
	const releaseAsync = sync ? null : await lockfile.lock(file, options);
	fs.rmdirSync(`${file}.lock`);
	await waitFor(compromise, 4000);
	out.push(`timing ${name}: calls=${compromise.calls} ${describeError(compromise.error)}`);
	if (releaseSync) trySync(`timing ${name} release`, out, releaseSync);
	if (releaseAsync) await tryAsync(`timing ${name} release`, out, releaseAsync);
	out.push(`timing ${name} check: ${lockfile.checkSync(file)}`);
	// The compromised lock is no longer ours: it can be taken again.
	trySync(`timing ${name} relock`, out, () => {
		lockfile.lockSync(file)();
	});
}

async function compromisedByMtime(dir: string, out: string[]): Promise<void> {
	const file = path.join(dir, "compromised-mtime");
	fs.writeFileSync(file, "x");
	const compromise = new Compromise();
	const release = await lockfile.lock(file, {
		update: 1000,
		onCompromised: (error: Error): void => {
			compromise.calls++;
			compromise.error = error;
		},
	});
	age(`${file}.lock`, 500);
	await waitFor(compromise, 4000);
	out.push(`timing compromised-mtime: calls=${compromise.calls} ${describeError(compromise.error)}`);
	out.push(`timing compromised-mtime dir: ${exists(`${file}.lock`)}`);
	await tryAsync("timing compromised-mtime release", out, release);
	trySync("timing compromised-mtime unlockSync", out, () => {
		lockfile.unlockSync(file);
	});
	out.push(`timing compromised-mtime dir after: ${exists(`${file}.lock`)}`);
}

async function updateKeepsFresh(dir: string, out: string[], sync: boolean): Promise<void> {
	const name = sync ? "update-sync" : "update";
	const file = path.join(dir, name);
	fs.writeFileSync(file, "x");
	const compromise = new Compromise();
	const options: LockOptionsLike = {
		stale: 2000,
		update: 1000,
		onCompromised: (error: Error): void => {
			compromise.calls++;
			compromise.error = error;
		},
	};
	const releaseSync = sync ? lockfile.lockSync(file, options) : null;
	const releaseAsync = sync ? null : await lockfile.lock(file, options);
	const before = fs.statSync(`${file}.lock`).mtime.getTime();
	await sleep(2600);
	const after = fs.statSync(`${file}.lock`).mtime.getTime();
	// Past the stale threshold, but kept fresh by the update timer.
	out.push(`timing ${name}: advanced=${after > before} compromised=${compromise.calls}`);
	out.push(`timing ${name} check: ${lockfile.checkSync(file, { stale: 2000 })}`);
	trySync(`timing ${name} lock by another`, out, () => {
		lockfile.lockSync(file, { stale: 2000 });
	});
	if (releaseSync) trySync(`timing ${name} release`, out, releaseSync);
	if (releaseAsync) await tryAsync(`timing ${name} release`, out, releaseAsync);
	out.push(`timing ${name} after: ${exists(`${file}.lock`)}`);
}

async function timingScenarios(dir: string, out: string[]): Promise<void> {
	// Independent scenarios run concurrently; each writes its own lines, printed in a fixed order.
	const groups: string[][] = [];
	const group = (): string[] => {
		const lines: string[] = [];
		groups.push(lines);
		return lines;
	};
	await Promise.all([
		retryUntilReleased(
			dir,
			"retry-until-released",
			150,
			{ retries: { retries: 20, factor: 1, minTimeout: 40, maxTimeout: 40 } },
			group(),
		),
		retryUntilReleased(
			dir,
			"retry-forever",
			150,
			{ retries: { retries: 0, forever: true, factor: 1, minTimeout: 30, maxTimeout: 30 } },
			group(),
		),
		retryUntilReleased(dir, "retry-number", 100, { retries: 1 }, group()),
		retryUntilReleased(
			dir,
			"retry-unref",
			100,
			{ retries: { retries: 10, factor: 1, minTimeout: 25, maxTimeout: 25, unref: true } },
			group(),
		),
		retryUntilReleased(
			dir,
			"retry-exponential",
			100,
			{ retries: { retries: 6, factor: 2, minTimeout: 10, maxTimeout: 200 } },
			group(),
		),
		retryUntilReleased(
			dir,
			"retry-too-short",
			1500,
			{ retries: { retries: 2, factor: 1, minTimeout: 30, maxTimeout: 30 } },
			group(),
		),
		compromisedByRemoval(dir, group(), false),
		compromisedByRemoval(dir, group(), true),
		compromisedByMtime(dir, group()),
		updateKeepsFresh(dir, group(), false),
		updateKeepsFresh(dir, group(), true),
	]);
	for (const lines of groups) out.push(...lines);
}

// ---------------------------------------------------------------------------------------------------------------
// Exit cleanup: a child takes a lock and ends; afterwards the lock directory must be gone.

function childScenarios(dir: string, out: string[]): void {
	const selfJson = process.env.PLL_SELF;
	if (selfJson === undefined) {
		out.push("child: PLL_SELF not set");
		return;
	}
	const self = JSON.parse(selfJson) as string[];
	const modes = ["exit", "exit-code", "throw", "end", "end-async", "compromised-default"];
	if (!IS_WINDOWS) modes.push("signal-handled", "signal-unhandled");
	for (const mode of modes) {
		const file = path.join(dir, `child-${mode}`);
		fs.writeFileSync(file, "x");
		const result = spawnSync(self[0], [...self.slice(1), "--child", mode, file], {
			encoding: "utf8",
			env: process.env,
			stdio: "pipe",
		});
		const status = result.status === null ? `signal ${result.signal}` : `status ${result.status}`;
		out.push(`child ${mode}: ${result.stdout.trim()} | ${status} | lock dir ${exists(`${file}.lock`)}`);
		fs.rmSync(`${file}.lock`, { recursive: true, force: true });
	}
}

async function child(mode: string, file: string): Promise<void> {
	if (mode === "exit") {
		lockfile.lockSync(file);
		process.stdout.write(`locked ${exists(`${file}.lock`)}\n`);
		process.exit(0);
	}
	if (mode === "exit-code") {
		await lockfile.lock(file);
		process.stdout.write(`locked ${exists(`${file}.lock`)}\n`);
		process.exitCode = 3;
		return;
	}
	if (mode === "throw") {
		lockfile.lockSync(file, { realpath: false });
		process.stdout.write(`locked ${exists(`${file}.lock`)}\n`);
		throw new Error("child failure");
	}
	if (mode === "end") {
		lockfile.lockSync(file);
		process.stdout.write(`locked ${exists(`${file}.lock`)}\n`);
		return;
	}
	if (mode === "end-async") {
		// The update timer is unref'd: a held lock does not keep the process alive.
		await lockfile.lock(file, { update: 1000 });
		process.stdout.write(`locked ${exists(`${file}.lock`)}\n`);
		return;
	}
	if (mode === "compromised-default") {
		// The default onCompromised throws from the update timer: an uncaught exception.
		await lockfile.lock(file, { update: 1000 });
		process.stdout.write(`locked ${exists(`${file}.lock`)}\n`);
		fs.rmdirSync(`${file}.lock`);
		setTimeout(() => {
			process.stdout.write("not compromised\n");
		}, 5000);
		return;
	}
	if (mode === "signal-handled") {
		// A program that handles SIGTERM itself and exits: released by the exit hook.
		process.on("SIGTERM", () => {
			process.exit(7);
		});
		lockfile.lockSync(file);
		process.stdout.write(`locked ${exists(`${file}.lock`)}\n`);
		process.kill(process.pid, "SIGTERM");
		setTimeout(() => {
			process.stdout.write("not signalled\n");
		}, 5000);
		return;
	}
	if (mode === "signal-unhandled") {
		// No SIGTERM listener of its own: signal-exit releases and re-raises; the adapter cannot tell (see its header).
		lockfile.lockSync(file);
		process.stdout.write(`locked ${exists(`${file}.lock`)}\n`);
		process.kill(process.pid, "SIGTERM");
		setTimeout(() => {
			process.stdout.write("not signalled\n");
		}, 5000);
		return;
	}
	process.stdout.write(`unknown child mode ${mode}\n`);
}

// ---------------------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
	const childAt = process.argv.indexOf("--child");
	if (childAt >= 0) {
		await child(process.argv[childAt + 1] ?? "", process.argv[childAt + 2] ?? "");
		return;
	}

	const made = fs.mkdtempSync(path.join(os.tmpdir(), "pll-"));
	const root = fs.realpathSync(made);
	roots = [root, made];
	// The adapter's retry timeouts (compared with retry@0.12.0 under Node by the test; here for native vs Node).
	const out: string[] = retryDigest(retryTimeouts);
	try {
		await precisionScenarios(root, out);
		await basicScenarios(root, out);
		await staleScenarios(root, out);
		await pathScenarios(root, out);
		await optionScenarios(root, out);
		await timingScenarios(root, out);
		childScenarios(root, out);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
	process.stdout.write(`${out.join("\n")}\n`);
}

await main();
