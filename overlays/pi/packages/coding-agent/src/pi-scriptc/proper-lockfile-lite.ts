// pi-scriptc adapter for "proper-lockfile" (tsconfig paths map it here in the native profile).
//
// A port of proper-lockfile@4.1.2 (https://github.com/moxystudio/node-proper-lockfile: index.js, lib/lockfile.js,
// lib/adapter.js, lib/mtime-precision.js) and of the part of its dependency retry@0.12.0
// (https://github.com/tim-kos/node-retry: lib/retry.js, lib/retry_operation.js) that lock() uses.
//
// proper-lockfile, MIT License:
//
//   Copyright (c) 2018 Made With MOXY Lda <hello@moxy.studio>
//
// retry, MIT License:
//
//   Copyright (c) 2011:
//   Tim Koschützki (tim@debuggable.com)
//   Felix Geisendörfer (felix@debuggable.com)
//
// Both under these terms:
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in
//   all copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
//   THE SOFTWARE.
//
// Natively the package cannot run: retry and signal-exit are object-model Node islands (sloppy-mode `this`), and
// lockfile.js passes `fs` around as a value (`options.fs.mkdir(...)`), a runtime fence on the first lock. This port
// keeps lockfile.js's control flow, callbacks, order of file system calls, error codes, messages and properties, and
// changes only what scriptc refuses:
//
//   - `options.fs` (graceful-fs, or adapter.js's createSyncFs for the *Sync API) becomes a `sync` flag; the fs* helpers
//     below call fs.mkdir/stat/utimes/rmdir/realpath with a callback, or their *Sync form and then the callback, which
//     is what createSyncFs does. A custom `fs` option is not supported.
//   - `Object.assign(new Error(message), { code, file })` becomes the LockfileError/LockedError classes (same message,
//     own `code` and `file` properties; `error.constructor` is the class, not Error), and `Object.assign(err,
//     { code: 'ECOMPROMISED' })` on a file system error a write of its `code`.
//   - mtime-precision.js caches the precision on the fs object under a Symbol (defineProperty). graceful-fs is one
//     object, so lock() probes once per process; createSyncFs makes a new object per call, so lockSync() probes every
//     time. Here that is `asyncPrecision`, a module variable that only the async path reads and writes.
//   - the `locks` record keyed by file becomes a Map.
//   - `{ stale: 10000, ...options }` overrides a default with an explicitly undefined option; `has` keeps that.
//   - the RetryOperation keeps the fields lock() uses (no operation timeout, reset, try/start, wrap, or the `number[]`
//     form of the retries option). An explicitly undefined numeric retry option, which retry.js copies over the
//     default, is NaN here: every arithmetic and comparison the timeouts go through treats the two alike.
//   - fs.realpath (Node's JavaScript walk) names the path component that failed (`lstat '/a/missing'`), scriptc's names
//     the whole path; on a failure `realpathWalkError` repeats Node's walk to throw the error Node would.
//
// signal-exit's role -- release the held locks when the process exits -- is a process 'exit' listener here; it runs on
// a normal end, process.exit() and an uncaught exception (natively checked), in registration order rather than after
// every other 'exit' listener. signal-exit also listens to the fatal signals and, when its listeners are the only ones
// for that signal, releases and re-raises it. scriptc 0.5.2 has no process.listeners / listenerCount and no
// 'newListener' event (SC2020), so that condition cannot be evaluated; listening unconditionally would make every
// program that handles SIGTERM/SIGHUP itself (Pi's print, RPC and interactive modes count deliveries) receive the
// signal twice, or have its locks removed while it is still shutting down. So no signal is listened to: a process killed
// by a signal it does not handle leaves its lock directory behind, and the next locker takes it over once it is stale
// (`stale` ms without the update timer), which is what proper-lockfile does after SIGKILL.
//
// Surface: the default export `{ lock, lockSync, unlock, unlockSync, check, checkSync }` (index.js exports `lock`
// itself with these as properties; the default export here is not callable) and the same named exports.
import * as fs from "node:fs";
import * as path from "node:path";
import process from "node:process";

// ---------------------------------------------------------------------------------------------------------------
// Options and errors

export interface RetryOptions {
	retries?: number | undefined;
	factor?: number | undefined;
	minTimeout?: number | undefined;
	maxTimeout?: number | undefined;
	randomize?: boolean | undefined;
	forever?: boolean | undefined;
	unref?: boolean | undefined;
	maxRetryTime?: number | undefined;
}

export interface LockOptions {
	stale?: number | undefined; // default: 10000
	update?: number | null | undefined; // default: stale/2
	retries?: number | RetryOptions | undefined; // default: 0
	realpath?: boolean | undefined; // default: true
	onCompromised?: ((err: Error) => void) | undefined; // default: (err) => throw err
	lockfilePath?: string | undefined; // default: `${file}.lock`
}

// `retries` is not an unlock or check option; it is declared so that unlockSync and checkSync can refuse it with
// ESYNC as adapter.js's toSyncOptions does (natively a record passed as a narrower type loses the extra fields).
export interface UnlockOptions {
	realpath?: boolean | undefined; // default: true
	lockfilePath?: string | undefined; // default: `${file}.lock`
	retries?: number | RetryOptions | undefined;
}

export interface CheckOptions {
	stale?: number | undefined; // default: 10000
	realpath?: boolean | undefined; // default: true
	lockfilePath?: string | undefined; // default: `${file}.lock`
	retries?: number | RetryOptions | undefined;
}

/** `Object.assign(new Error(message), { code })`. */
class LockfileError extends Error implements NodeJS.ErrnoException {
	code: string;

	constructor(message: string, code: string) {
		super(message);
		this.code = code;
	}
}

/** `Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED', file })`. */
class LockedError extends LockfileError {
	file: string;

	constructor(file: string) {
		super("Lock file is already being held", "ELOCKED");
		this.file = file;
	}
}

type FsError = NodeJS.ErrnoException;
type ErrorCallback = (err: FsError | null) => void;
type MtimeCallback = (err: FsError | null, mtime: Date | null) => void;
type PathCallback = (err: FsError | null, resolved: string) => void;
type Precision = "s" | "ms";

interface NormalizedLockOptions {
	stale: number;
	update: number;
	realpath: boolean;
	retries: RetryOptions;
	onCompromised: ((err: Error) => void) | undefined;
	lockfilePath: string | undefined;
	/** createSyncFs: every file system call completes before its callback returns. */
	sync: boolean;
}

interface PathOptions {
	realpath: boolean;
	lockfilePath: string | undefined;
	sync: boolean;
}

function throwCompromised(err: Error): void {
	throw err;
}

// ---------------------------------------------------------------------------------------------------------------
// The file system calls of lockfile.js, through graceful-fs (callbacks) or createSyncFs (sync, then the callback)

function errorOf(error: unknown): FsError {
	return error as FsError;
}

function fsMkdir(sync: boolean, file: string, callback: ErrorCallback): void {
	if (!sync) {
		fs.mkdir(file, (err) => callback(err));
		return;
	}
	try {
		fs.mkdirSync(file);
	} catch (err) {
		callback(errorOf(err));
		return;
	}
	callback(null);
}

function fsRmdir(sync: boolean, file: string, callback: ErrorCallback): void {
	if (!sync) {
		fs.rmdir(file, (err) => callback(err));
		return;
	}
	try {
		fs.rmdirSync(file);
	} catch (err) {
		callback(errorOf(err));
		return;
	}
	callback(null);
}

function fsUtimes(sync: boolean, file: string, mtime: Date, callback: ErrorCallback): void {
	if (!sync) {
		fs.utimes(file, mtime, mtime, (err) => callback(err));
		return;
	}
	try {
		fs.utimesSync(file, mtime, mtime);
	} catch (err) {
		callback(errorOf(err));
		return;
	}
	callback(null);
}

/** fs.stat, reduced to the one field lockfile.js reads (`stat.mtime`). */
function fsStat(sync: boolean, file: string, callback: MtimeCallback): void {
	if (!sync) {
		fs.stat(file, (err, stat) => {
			if (err) {
				callback(err, null);
				return;
			}
			callback(null, stat.mtime);
		});
		return;
	}
	let mtime: Date;
	try {
		mtime = fs.statSync(file).mtime;
	} catch (err) {
		callback(errorOf(err), null);
		return;
	}
	callback(null, mtime);
}

function fsRealpath(sync: boolean, file: string, callback: PathCallback): void {
	if (!sync) {
		fs.realpath(file, (err, resolved) => {
			if (err) {
				callback(realpathWalkError(file, err), "");
				return;
			}
			callback(null, resolved);
		});
		return;
	}
	let resolved: string;
	try {
		resolved = fs.realpathSync(file);
	} catch (err) {
		callback(realpathWalkError(file, errorOf(err)), "");
		return;
	}
	callback(null, resolved);
}

// Node's fs.realpath / fs.realpathSync (lib/fs.js; both walk the path the same way, without the cache here), run only
// after a failure to find the error Node reports: the lstat of the first missing component, or the stat of a symlink
// whose target is missing or loops. scriptc's realpath fails with the same code but names the whole input path.
function splitRoot(str: string, isWindows: boolean): string {
	if (isWindows) {
		const match = /^(?:[a-zA-Z]:|[\\/]{2}[^\\/]+[\\/][^\\/]+)?[\\/]*/.exec(str);
		return match === null ? "" : match[0];
	}
	for (let i = 0; i < str.length; ++i) {
		if (str.charAt(i) !== "/") return str.slice(0, i);
	}
	return str;
}

function nextPart(p: string, i: number, isWindows: boolean): number {
	if (!isWindows) return p.indexOf("/", i);
	for (; i < p.length; ++i) {
		const ch = p.charAt(i);
		if (ch === "\\" || ch === "/") return i;
	}
	return -1;
}

function realpathWalkError(file: string, original: FsError): FsError {
	const isWindows = process.platform === "win32";
	let p = path.resolve(file);
	const knownHard = new Set<string>();
	try {
		let current = splitRoot(p, isWindows);
		let base = current;
		let pos = current.length;
		if (isWindows) {
			fs.lstatSync(base);
			knownHard.add(base);
		}
		// A bound on the links followed; Node's walk has none, and ends on ELOOP from stat.
		let links = 0;
		while (pos < p.length && links < 1000) {
			const result = nextPart(p, pos, isWindows);
			const previous = current;
			if (result === -1) {
				const last = p.slice(pos);
				current += last;
				base = previous + last;
				pos = p.length;
			} else {
				current += p.slice(pos, result + 1);
				base = previous + p.slice(pos, result);
				pos = result + 1;
			}
			if (knownHard.has(base)) continue;
			if (!fs.lstatSync(base).isSymbolicLink()) {
				knownHard.add(base);
				continue;
			}
			fs.statSync(base);
			const resolvedLink = path.resolve(previous, fs.readlinkSync(base));
			links++;
			p = path.resolve(resolvedLink, p.slice(pos));
			current = splitRoot(p, isWindows);
			base = current;
			pos = current.length;
			if (isWindows && !knownHard.has(base)) {
				fs.lstatSync(base);
				knownHard.add(base);
			}
		}
	} catch (err) {
		return errorOf(err);
	}
	return original;
}

// ---------------------------------------------------------------------------------------------------------------
// retry@0.12.0: retry.operation(options) as lock() calls it (lib/retry.js timeouts/createTimeout, RetryOperation)

interface TimeoutOptions {
	retries: number;
	factor: number;
	minTimeout: number;
	maxTimeout: number;
	randomize: boolean;
}

/** `for (var key in options) opts[key] = options[key]`: a present key wins, even when its value is undefined. */
function retryNumber(present: boolean, value: number | undefined, fallback: number): number {
	if (!present) return fallback;
	return value === undefined ? Number.NaN : value;
}

function createTimeout(attempt: number, opts: TimeoutOptions): number {
	const random = opts.randomize ? Math.random() + 1 : 1;

	let timeout = Math.round(random * opts.minTimeout * opts.factor ** attempt);
	timeout = Math.min(timeout, opts.maxTimeout);

	return timeout;
}

/** retry.timeouts(options); exported for test/proper-lockfile-lite.test.mjs, not part of proper-lockfile's API. */
export function retryTimeouts(options: RetryOptions): number[] {
	const opts: TimeoutOptions = {
		retries: retryNumber("retries" in options, options.retries, 10),
		factor: retryNumber("factor" in options, options.factor, 2),
		minTimeout: retryNumber("minTimeout" in options, options.minTimeout, 1 * 1000),
		maxTimeout: retryNumber("maxTimeout" in options, options.maxTimeout, Number.POSITIVE_INFINITY),
		randomize: "randomize" in options ? options.randomize === true : false,
	};

	if (opts.minTimeout > opts.maxTimeout) {
		throw new Error("minTimeout is greater than maxTimeout");
	}

	const timeouts: number[] = [];
	let i = 0;
	for (i = 0; i < opts.retries; i++) {
		timeouts.push(createTimeout(i, opts));
	}

	if (options.forever === true && !timeouts.length) {
		timeouts.push(createTimeout(i, opts));
	}

	// sort the array numerically ascending
	timeouts.sort((a: number, b: number): number => a - b);

	return timeouts;
}

class RetryOperation {
	private timeouts: number[];
	private readonly unref: boolean;
	private readonly maxRetryTime: number;
	private fn: ((attempts: number) => void) | null = null;
	private readonly errors: FsError[] = [];
	private attempts = 1;
	private operationStart = 0;
	private cachedTimeouts: number[] | null = null;

	constructor(timeouts: number[], options: RetryOptions) {
		this.timeouts = timeouts;
		this.unref = options.unref === true;
		this.maxRetryTime = options.maxRetryTime || Number.POSITIVE_INFINITY;

		if (options.forever === true) {
			this.cachedTimeouts = this.timeouts.slice(0);
		}
	}

	retry(err: FsError | null): boolean {
		if (!err) {
			return false;
		}
		const currentTime = Date.now();
		if (err && currentTime - this.operationStart >= this.maxRetryTime) {
			this.errors.unshift(new Error("RetryOperation timeout occurred"));
			return false;
		}

		this.errors.push(err);

		let timeout = this.timeouts.shift();
		if (timeout === undefined) {
			if (this.cachedTimeouts) {
				// retry forever, only keep last error
				this.errors.splice(this.errors.length - 1, this.errors.length);
				this.timeouts = this.cachedTimeouts.slice(0);
				timeout = this.timeouts.shift();
			} else {
				return false;
			}
		}

		const timer = setTimeout(() => {
			this.attempts++;
			const fn = this.fn;
			if (fn) fn(this.attempts);
		}, timeout);

		if (this.unref) {
			timer.unref();
		}

		return true;
	}

	attempt(fn: (attempts: number) => void): void {
		this.fn = fn;
		this.operationStart = Date.now();
		fn(this.attempts);
	}

	mainError(): FsError | null {
		if (this.errors.length === 0) {
			return null;
		}

		const counts = new Map<string, number>();
		let mainError: FsError | null = null;
		let mainErrorCount = 0;

		for (const error of this.errors) {
			const message = error.message;
			const count = (counts.get(message) ?? 0) + 1;

			counts.set(message, count);

			if (count >= mainErrorCount) {
				mainError = error;
				mainErrorCount = count;
			}
		}

		return mainError;
	}
}

// ---------------------------------------------------------------------------------------------------------------
// lib/mtime-precision.js

/** The precision cached on graceful-fs (the async path); createSyncFs objects never carry one. */
let asyncPrecision: Precision | null = null;

type ProbeCallback = (err: FsError | null, mtime: Date | null, precision: Precision) => void;

function probe(file: string, sync: boolean, callback: ProbeCallback): void {
	const cachedPrecision = sync ? null : asyncPrecision;

	if (cachedPrecision) {
		fsStat(sync, file, (err, mtime) => {
			/* istanbul ignore if */
			if (err) {
				callback(err, null, "ms");
				return;
			}

			callback(null, mtime, cachedPrecision);
		});
		return;
	}

	// Set mtime by ceiling Date.now() to seconds + 5ms so that it's "not on the second"
	const mtime = new Date(Math.ceil(Date.now() / 1000) * 1000 + 5);

	fsUtimes(sync, file, mtime, (err) => {
		/* istanbul ignore if */
		if (err) {
			callback(err, null, "ms");
			return;
		}

		fsStat(sync, file, (err, statMtime) => {
			/* istanbul ignore if */
			if (err || statMtime === null) {
				callback(err, null, "ms");
				return;
			}

			const precision: Precision = statMtime.getTime() % 1000 === 0 ? "s" : "ms";

			// Cache the precision in a non-enumerable way
			if (!sync) asyncPrecision = precision;

			callback(null, statMtime, precision);
		});
	});
}

function getMtime(precision: Precision): Date {
	let now = Date.now();

	if (precision === "s") {
		now = Math.ceil(now / 1000) * 1000;
	}

	return new Date(now);
}

// ---------------------------------------------------------------------------------------------------------------
// lib/lockfile.js

class HeldLock {
	updateTimeout: ReturnType<typeof setTimeout> | null = null;
	updateDelay: number | null = null;
	released = false;

	readonly lockfilePath: string;
	mtime: Date;
	readonly mtimePrecision: Precision;
	readonly options: NormalizedLockOptions;
	lastUpdate: number;

	constructor(
		lockfilePath: string,
		mtime: Date,
		mtimePrecision: Precision,
		options: NormalizedLockOptions,
		lastUpdate: number,
	) {
		this.lockfilePath = lockfilePath;
		this.mtime = mtime;
		this.mtimePrecision = mtimePrecision;
		this.options = options;
		this.lastUpdate = lastUpdate;
	}
}

const locks = new Map<string, HeldLock>();

function getLockFile(file: string, options: { lockfilePath: string | undefined }): string {
	return options.lockfilePath || `${file}.lock`;
}

function resolveCanonicalPath(file: string, options: PathOptions, callback: PathCallback): void {
	if (!options.realpath) {
		callback(null, path.resolve(file));
		return;
	}

	// Use realpath to resolve symlinks
	// It also resolves relative paths
	fsRealpath(options.sync, file, callback);
}

type AcquireCallback = (err: FsError | null, mtime: Date | null, precision: Precision) => void;

function acquireLock(file: string, options: NormalizedLockOptions, callback: AcquireCallback): void {
	const lockfilePath = getLockFile(file, options);

	// Use mkdir to create the lockfile (atomic operation)
	fsMkdir(options.sync, lockfilePath, (err) => {
		if (!err) {
			// At this point, we acquired the lock!
			// Probe the mtime precision
			probe(lockfilePath, options.sync, (err, mtime, mtimePrecision) => {
				// If it failed, try to remove the lock..
				/* istanbul ignore if */
				if (err) {
					fsRmdir(options.sync, lockfilePath, () => {});

					callback(err, null, "ms");
					return;
				}

				callback(null, mtime, mtimePrecision);
			});
			return;
		}

		// If error is not EEXIST then some other error occurred while locking
		if (err.code !== "EEXIST") {
			callback(err, null, "ms");
			return;
		}

		// Otherwise, check if lock is stale by analyzing the file mtime
		if (options.stale <= 0) {
			callback(new LockedError(file), null, "ms");
			return;
		}

		fsStat(options.sync, lockfilePath, (err, mtime) => {
			if (err || mtime === null) {
				// Retry if the lockfile has been removed (meanwhile)
				// Skip stale check to avoid recursiveness
				if (err && err.code === "ENOENT") {
					acquireLock(file, { ...options, stale: 0 }, callback);
					return;
				}

				callback(err, null, "ms");
				return;
			}

			if (!isLockStale(mtime, options.stale)) {
				callback(new LockedError(file), null, "ms");
				return;
			}

			// If it's stale, remove it and try again!
			// Skip stale check to avoid recursiveness
			removeLock(file, options, (err) => {
				if (err) {
					callback(err, null, "ms");
					return;
				}

				acquireLock(file, { ...options, stale: 0 }, callback);
			});
		});
	});
}

function isLockStale(mtime: Date, stale: number): boolean {
	return mtime.getTime() < Date.now() - stale;
}

function removeLock(file: string, options: PathOptions, callback: ErrorCallback): void {
	// Remove lockfile, ignoring ENOENT errors
	fsRmdir(options.sync, getLockFile(file, options), (err) => {
		if (err && err.code !== "ENOENT") {
			callback(err);
			return;
		}

		callback(null);
	});
}

function updateLock(file: string, options: NormalizedLockOptions): void {
	const lock = locks.get(file);

	// `locks[file].updateTimeout` when the lock is gone: only after an update error that is neither ENOENT nor over
	// the threshold, on a lock released while the timer's stat was running.
	if (lock === undefined) {
		throw new TypeError("Cannot read properties of undefined (reading 'updateTimeout')");
	}

	// Just for safety, should never happen
	/* istanbul ignore if */
	if (lock.updateTimeout) {
		return;
	}

	lock.updateDelay = lock.updateDelay || options.update;
	const timer = setTimeout(() => {
		lock.updateTimeout = null;

		// Stat the file to check if mtime is still ours
		// If it is, we can still recover from a system sleep or a busy event loop
		fsStat(options.sync, lock.lockfilePath, (err, statMtime) => {
			const isOverThreshold = lock.lastUpdate + options.stale < Date.now();

			// If it failed to update the lockfile, keep trying unless
			// the lockfile was deleted or we are over the threshold
			if (err || statMtime === null) {
				if ((err && err.code === "ENOENT") || isOverThreshold) {
					if (err) err.code = "ECOMPROMISED";
					setLockAsCompromised(file, lock, err ?? new LockfileError("stat failed", "ECOMPROMISED"));
					return;
				}

				lock.updateDelay = 1000;

				updateLock(file, options);
				return;
			}

			const isMtimeOurs = lock.mtime.getTime() === statMtime.getTime();

			if (!isMtimeOurs) {
				setLockAsCompromised(
					file,
					lock,
					new LockfileError("Unable to update lock within the stale threshold", "ECOMPROMISED"),
				);
				return;
			}

			const mtime = getMtime(lock.mtimePrecision);

			fsUtimes(options.sync, lock.lockfilePath, mtime, (err) => {
				const isOverThreshold = lock.lastUpdate + options.stale < Date.now();

				// Ignore if the lock was released
				if (lock.released) {
					return;
				}

				// If it failed to update the lockfile, keep trying unless
				// the lockfile was deleted or we are over the threshold
				if (err) {
					if (err.code === "ENOENT" || isOverThreshold) {
						err.code = "ECOMPROMISED";
						setLockAsCompromised(file, lock, err);
						return;
					}

					lock.updateDelay = 1000;

					updateLock(file, options);
					return;
				}

				// All ok, keep updating..
				lock.mtime = mtime;
				lock.lastUpdate = Date.now();
				lock.updateDelay = null;
				updateLock(file, options);
			});
		});
	}, lock.updateDelay);
	lock.updateTimeout = timer;

	// Unref the timer so that the nodejs process can exit freely
	// This is safe because all acquired locks will be automatically released
	// on process exit
	timer.unref();
}

function setLockAsCompromised(file: string, lock: HeldLock, err: FsError): void {
	// Signal the lock has been released
	lock.released = true;

	// Cancel lock mtime update
	// Just for safety, at this point updateTimeout should be null
	/* istanbul ignore if */
	if (lock.updateTimeout) {
		clearTimeout(lock.updateTimeout);
	}

	if (locks.get(file) === lock) {
		locks.delete(file);
	}

	const onCompromised = lock.options.onCompromised;
	if (onCompromised === undefined) {
		throw new TypeError("lock.options.onCompromised is not a function");
	}
	onCompromised(err);
}

type ReleaseWithCallback = (releasedCallback: ErrorCallback) => void;
type LockCallback = (err: FsError | null, release: ReleaseWithCallback | null) => void;

function normalizeLockOptions(options: LockOptions, sync: boolean): NormalizedLockOptions {
	// { stale: 10000, update: null, realpath: true, retries: 0, fs, onCompromised: (err) => { throw err; }, ...options }
	const staleOption = "stale" in options ? options.stale : 10000;
	const updateOption = "update" in options ? options.update : null;
	const retriesOption = ("retries" in options ? options.retries : 0) || 0;

	const retries: RetryOptions = typeof retriesOption === "number" ? { retries: retriesOption } : retriesOption;
	const stale = Math.max(staleOption || 0, 2000);
	let update = updateOption == null ? stale / 2 : updateOption || 0;
	update = Math.max(Math.min(update, stale / 2), 1000);

	return {
		stale,
		update,
		realpath: "realpath" in options ? options.realpath === true : true,
		retries,
		onCompromised: "onCompromised" in options ? options.onCompromised : throwCompromised,
		lockfilePath: options.lockfilePath,
		sync,
	};
}

function lockWithCallback(file: string, lockOptions: LockOptions, sync: boolean, callback: LockCallback): void {
	const options = normalizeLockOptions(lockOptions, sync);

	// Resolve to a canonical file path
	resolveCanonicalPath(file, options, (err, file) => {
		if (err) {
			callback(err, null);
			return;
		}

		// Attempt to acquire the lock
		const operation = new RetryOperation(retryTimeouts(options.retries), options.retries);

		operation.attempt(() => {
			acquireLock(file, options, (err, mtime, mtimePrecision) => {
				if (operation.retry(err)) {
					return;
				}

				if (err || mtime === null) {
					callback(operation.mainError(), null);
					return;
				}

				// We now own the lock
				const lock = new HeldLock(getLockFile(file, options), mtime, mtimePrecision, options, Date.now());
				locks.set(file, lock);

				// We must keep the lock fresh to avoid staleness
				updateLock(file, options);

				callback(null, (releasedCallback: ErrorCallback): void => {
					if (lock.released) {
						releasedCallback(new LockfileError("Lock is already released", "ERELEASED"));
						return;
					}

					// Not necessary to use realpath twice when unlocking
					unlockWithCallback(
						file,
						{ realpath: false, lockfilePath: options.lockfilePath, sync: options.sync },
						releasedCallback,
					);
				});
			});
		});
	});
}

function unlockWithCallback(file: string, options: PathOptions, callback: ErrorCallback): void {
	// Resolve to a canonical file path
	resolveCanonicalPath(file, options, (err, file) => {
		if (err) {
			callback(err);
			return;
		}

		// Skip if the lock is not acquired
		const lock = locks.get(file);

		if (!lock) {
			callback(new LockfileError("Lock is not acquired/owned by you", "ENOTACQUIRED"));
			return;
		}

		if (lock.updateTimeout) clearTimeout(lock.updateTimeout); // Cancel lock mtime update
		lock.released = true; // Signal the lock has been released
		locks.delete(file); // Delete from locks

		removeLock(file, options, callback);
	});
}

type CheckCallback = (err: FsError | null, locked: boolean) => void;

function checkWithCallback(file: string, checkOptions: CheckOptions, sync: boolean, callback: CheckCallback): void {
	const staleOption = "stale" in checkOptions ? checkOptions.stale : 10000;
	const stale = Math.max(staleOption || 0, 2000);
	const options: PathOptions = {
		realpath: "realpath" in checkOptions ? checkOptions.realpath === true : true,
		lockfilePath: checkOptions.lockfilePath,
		sync,
	};

	// Resolve to a canonical file path
	resolveCanonicalPath(file, options, (err, file) => {
		if (err) {
			callback(err, false);
			return;
		}

		// Check if lockfile exists
		fsStat(sync, getLockFile(file, options), (err, mtime) => {
			if (err || mtime === null) {
				// If does not exist, file is not locked. Otherwise, callback with error
				if (err && err.code === "ENOENT") callback(null, false);
				else callback(err, false);
				return;
			}

			// Otherwise, check if lock is stale by analyzing the file mtime
			callback(null, !isLockStale(mtime, stale));
		});
	});
}

function unlockPathOptions(options: UnlockOptions, sync: boolean): PathOptions {
	return {
		realpath: "realpath" in options ? options.realpath === true : true,
		lockfilePath: options.lockfilePath,
		sync,
	};
}

// Remove acquired locks on exit (signal-exit's onExit callback; see the header for the signals)
/* istanbul ignore next */
process.on("exit", () => {
	for (const [file, lock] of locks) {
		try {
			fs.rmdirSync(getLockFile(file, lock.options));
		} catch {
			/* Empty */
		}
	}
});

// ---------------------------------------------------------------------------------------------------------------
// lib/adapter.js and index.js

/** toSyncOptions: retries are not allowed because they require the flow to be async. */
function assertNoSyncRetries(options: { retries?: number | RetryOptions | undefined }): void {
	const retries = options.retries;
	if (
		(typeof retries === "number" && retries > 0) ||
		(retries && typeof retries !== "number" && typeof retries.retries === "number" && retries.retries > 0)
	) {
		throw new LockfileError("Cannot use retries with the sync api", "ESYNC");
	}
}

function releaseToPromise(release: ReleaseWithCallback): () => Promise<void> {
	return () =>
		new Promise<void>((resolve, reject) => {
			release((err) => {
				if (err) {
					reject(err);
				} else {
					resolve();
				}
			});
		});
}

export async function lock(file: string, options?: LockOptions): Promise<() => Promise<void>> {
	const release = await new Promise<ReleaseWithCallback>((resolve, reject) => {
		lockWithCallback(file, options ?? {}, false, (err, release) => {
			if (err || release === null) {
				reject(err);
			} else {
				resolve(release);
			}
		});
	});

	return releaseToPromise(release);
}

/** What a sync call's callback reported (toSync); a record, so the outcome is not a closure-assigned local. */
class SyncOutcome {
	error: FsError | null = null;
	release: ReleaseWithCallback | null = null;
	locked = false;
}

export function lockSync(file: string, options?: LockOptions): () => void {
	const lockOptions: LockOptions = options ?? {};
	assertNoSyncRetries(lockOptions);

	const outcome = new SyncOutcome();
	lockWithCallback(file, lockOptions, true, (err, release) => {
		outcome.error = err;
		outcome.release = release;
	});
	const error = outcome.error;
	if (error) {
		throw error;
	}
	const release = outcome.release;
	if (release === null) {
		throw new Error("proper-lockfile-lite: lockSync did not complete synchronously");
	}

	return (): void => {
		const released = new SyncOutcome();
		release((err) => {
			released.error = err;
		});
		const releaseError = released.error;
		if (releaseError) {
			throw releaseError;
		}
	};
}

export function unlock(file: string, options?: UnlockOptions): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		unlockWithCallback(file, unlockPathOptions(options ?? {}, false), (err) => {
			if (err) {
				reject(err);
			} else {
				resolve();
			}
		});
	});
}

export function unlockSync(file: string, options?: UnlockOptions): void {
	const unlockOptions: UnlockOptions = options ?? {};
	assertNoSyncRetries(unlockOptions);

	const outcome = new SyncOutcome();
	unlockWithCallback(file, unlockPathOptions(unlockOptions, true), (err) => {
		outcome.error = err;
	});
	const error = outcome.error;
	if (error) {
		throw error;
	}
}

export function check(file: string, options?: CheckOptions): Promise<boolean> {
	return new Promise<boolean>((resolve, reject) => {
		checkWithCallback(file, options ?? {}, false, (err, locked) => {
			if (err) {
				reject(err);
			} else {
				resolve(locked);
			}
		});
	});
}

export function checkSync(file: string, options?: CheckOptions): boolean {
	const checkOptions: CheckOptions = options ?? {};
	assertNoSyncRetries(checkOptions);

	const outcome = new SyncOutcome();
	checkWithCallback(file, checkOptions, true, (err, locked) => {
		outcome.error = err;
		outcome.locked = locked;
	});
	const error = outcome.error;
	if (error) {
		throw error;
	}
	return outcome.locked;
}

const lockfile = { lock, lockSync, unlock, unlockSync, check, checkSync };

export default lockfile;
