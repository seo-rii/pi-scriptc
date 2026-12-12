// pi-scriptc adapter for "cross-spawn" (tsconfig paths map it here in the native profile).
//
// A port of cross-spawn@7.1.2 (https://github.com/moxystudio/node-cross-spawn): index.js, lib/parse.js,
// lib/enoent.js, lib/util/resolveCommand.js, lib/util/escape.js and lib/util/readShebang.js, with the parts of its
// dependencies they use: which@2.0.2 (whichSync), isexe@2.0.0 (windows.js sync), path-key@3.1.1,
// shebang-command@2.0.0 and shebang-regex@3.0.0.
//
//   cross-spawn: MIT License, Copyright (c) 2018 Made With MOXY Lda <hello@moxy.studio>
//   path-key, shebang-regex: MIT License, Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (sindresorhus.com)
//   shebang-command: MIT License, Copyright (c) Kevin Mårtensson <kevinmartensson@gmail.com> (github.com/kevva)
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
//   documentation files (the "Software"), to deal in the Software without restriction, including without limitation
//   the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
//   to permit persons to whom the Software is furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all copies or substantial portions
//   of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
//   THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
//   CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
//   IN THE SOFTWARE.
//
//   which, isexe: The ISC License, Copyright (c) Isaac Z. Schlueter and Contributors
//
//   Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby
//   granted, provided that the above copyright notice and this permission notice appear in all copies.
//
//   THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING
//   ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL,
//   DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
//   WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE
//   USE OR PERFORMANCE OF THIS SOFTWARE.
//
// Pi uses cross-spawn only on Windows, through utils/child-process.ts: `crossSpawn(command, args, options)` in
// spawnProcess and `crossSpawn.sync(command, args, options)` in spawnProcessSync (options typed by patch 0019). scriptc
// compiles the package only as a gap island whose Windows path throws at run time (spawnSync with options that are
// not an inline literal, assignments through `Object.assign`, `process.chdir` read as a value, isexe's callback
// results converted to unknown). This port keeps the parse step (the part that decides what runs) line for line and
// changes only the shapes scriptc refuses:
//
//   - `process.chdir(options.cwd)` around `which` becomes an explicit lookup directory: the directory the chdir would
//     have entered (resolved, and its real path where the OS's getcwd reports one), or the current directory when
//     the chdir would have failed; relative candidates are stat'ed under it. The returned paths are the same strings.
//   - `Object.assign` (options clone, the ENOENT error) becomes a field copy and an Error subclass with the same own
//     enumerable fields in the same order (its constructor is named differently; `name` is still "Error").
//   - the platform is a parameter of the internal functions (`parseFor` etc.), so tests can force the win32 path on
//     another OS; the exported surface reads `process.platform` once at load, like the package.
//   - the spawn itself: scriptc refuses `windowsVerbatimArguments` (and Node's typings in scriptc do not have it), so
//     the cmd.exe line cross-spawn builds is run with `shell: true` and an empty argument list, which is Node's own
//     verbatim `<comspec> /d /s /c "<line>"`. The difference is the missing `/e:on /v:off` switches: command
//     extensions on and delayed expansion off are cmd.exe's defaults, and only a registry override changes them.
//     spawnSync gets an inline literal options object (patch 0019's rules: env never undefined, stdio a 3-tuple).
//     Unverified on Windows: in scriptc 0.5.2's runtime source (scr_child.c, scr_spawn_sync_core_ext) the Windows
//     spawnSync shell form passes `/d /s /c <line>` through libuv's quote_cmd_arg instead of verbatim, which would
//     backslash-escape the quotes of the line; the async shell form (scr_child_shell_cmdline) is verbatim like Node.
//
// Not ported: the ENOENT conversion of the *results* (enoent.js hookChildProcess re-emits "exit" with code 1 as
// "error", and spawnSync's `result.error = result.error || verifyENOENTSync(...)`). scriptc's ChildProcess has no
// `emit`, its SpawnSyncReturns is read-only and cannot be built or spread (SC2020), so on Windows a command that cmd.exe
// cannot find reports exit status 1 (and cmd.exe's message on stderr) instead of a "spawn(Sync) <cmd> ENOENT" error.
// verifyENOENT/verifyENOENTSync/notFoundError themselves are ported and exported. Also not ported: which's `all` and
// `nothrow` options and the async which/isexe (cross-spawn uses the sync ones), process.chdir.disabled / worker
// threads without chdir, a URL `cwd` (cross-spawn's path.resolve throws for one; here it is read as absent), and
// spawn's options other than cwd, env, stdio, detached, windowsHide, timeout, killSignal and signal on the cmd.exe path.
import { type ChildProcess, spawn as nodeSpawn, spawnSync as nodeSpawnSync, type SpawnOptions, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import process from "node:process";

const isWin = process.platform === "win32";
// The OS whose chdir/getcwd and path syntax apply to the lookup directory: the path flavor, which (unlike
// process.platform and os.platform()) follows the real OS when the tests force or emulate win32.
const osIsWindows = path.sep === "\\";

export interface CrossSpawnParseOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	shell?: boolean | string;
	/** cross-spawn's hidden option (used by its tests): run through cmd.exe even for an executable. */
	forceShell?: boolean;
	windowsVerbatimArguments?: boolean;
}

export interface CrossSpawnOriginal {
	command: string;
	args: string[];
}

export interface CrossSpawnParsed {
	command: string;
	args: string[];
	options: CrossSpawnParseOptions;
	file: string | undefined;
	original: CrossSpawnOriginal;
}

// ---- shebang-regex@3.0.0, shebang-command@2.0.0 ----

const shebangRegex = /^#!(.*)/;

function shebangCommand(string: string): string | undefined {
	const match = shebangRegex.exec(string);

	if (!match) {
		return undefined;
	}

	const parts = match[0].replace(/#! ?/, "").split(" ");
	const shebangPath = parts[0];
	const argument: string | undefined = parts.length > 1 ? parts[1] : undefined;
	const binary = shebangPath.split("/").pop() ?? "";

	if (binary === "env") {
		return argument;
	}

	return argument ? `${binary} ${argument}` : binary;
}

// ---- lib/util/readShebang.js ----

function readShebang(command: string): string | undefined {
	// Read the first 150 bytes from the file
	const size = 150;
	const buffer = Buffer.alloc(size);

	let fd: number | undefined;

	try {
		fd = fs.openSync(command, "r");
		fs.readSync(fd, buffer, 0, size, 0);
	} catch {
		/* Empty */
	} finally {
		// Always close the file descriptor, even if reading failed
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				/* Empty */
			}
		}
	}

	// Attempt to extract shebang (undefined is returned if not a shebang)
	return shebangCommand(buffer.toString());
}

// ---- path-key@3.1.1 ----

function getPathKey(env: NodeJS.ProcessEnv, win: boolean): string {
	if (!win) {
		return "PATH";
	}

	return (
		Object.keys(env)
			.reverse()
			.find((key: string): boolean => key.toUpperCase() === "PATH") || "Path"
	);
}

// ---- isexe@2.0.0 (windows.js, sync) ----

function checkPathExt(file: string, pathExt: string | undefined): boolean {
	const pathext = pathExt !== undefined ? pathExt : process.env.PATHEXT;

	if (!pathext) {
		return true;
	}

	const exts = pathext.split(";");
	if (exts.indexOf("") !== -1) {
		return true;
	}
	for (let i = 0; i < exts.length; i++) {
		const p = exts[i].toLowerCase();
		if (p && file.slice(-p.length).toLowerCase() === p) {
			return true;
		}
	}
	return false;
}

// The path a relative candidate names when the process's directory is `lookupCwd` (what process.chdir did in
// resolveCommand.js). Plain relative paths are joined as strings, so trailing separators and `..` reach the OS as
// written; on Windows a root-relative path takes the lookup directory's root and a drive-relative path on the same
// drive its directory.
function statPathIn(file: string, lookupCwd: string | undefined): string {
	if (lookupCwd === undefined) return file;
	if (osIsWindows) {
		if (/^[\\/](?![\\/])/.test(file) || file === "\\" || file === "/") {
			return path.parse(lookupCwd).root.replace(/[\\/]$/, "") + file;
		}
		const drive = /^([A-Za-z]):(?![\\/])/.exec(file);
		if (drive) {
			const sameDrive = lookupCwd.slice(0, 2).toUpperCase() === `${drive[1].toUpperCase()}:`;
			return sameDrive ? joinRelative(lookupCwd, file.slice(2)) : file;
		}
	}
	return path.isAbsolute(file) ? file : joinRelative(lookupCwd, file);
}

function joinRelative(dir: string, file: string): string {
	if (file === "") return dir;
	return dir.endsWith(path.sep) || (osIsWindows && dir.endsWith("/")) ? dir + file : dir + path.sep + file;
}

function isexeSync(file: string, pathExt: string, lookupCwd: string | undefined): boolean {
	// isexe.sync throws for a missing file (unless EACCES); which.sync catches everything, so a failed stat is "no".
	try {
		const stat = fs.statSync(statPathIn(file, lookupCwd));
		if (!stat.isSymbolicLink() && !stat.isFile()) {
			return false;
		}
		return checkPathExt(file, pathExt);
	} catch {
		return false;
	}
}

// ---- which@2.0.2 (whichSync, Windows: cross-spawn calls it only there) ----

// Returns "" where which.sync throws its not-found error (a found path is never empty). A `string | undefined` result
// returned from inside the nested loop is miscompiled by scriptc 0.5.2 (test/scriptc-repros/nested-loop-return-undefined.ts).
function whichSync(
	cmd: string,
	optPath: string | undefined,
	optPathExt: string | undefined,
	cwd: string,
	lookupCwd: string | undefined,
): string {
	const colon = ";";

	// If it has a slash, then we don't bother searching the pathenv.
	// just check the file itself, and that's it.
	const pathEnv: string[] =
		/\//.test(cmd) || /\\/.test(cmd)
			? [""]
			: [
					// windows always checks the cwd first
					cwd,
					...(optPath || process.env.PATH || "").split(colon),
				];
	const pathExtExe = optPathExt || process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM";
	const pathExt = pathExtExe.split(colon);

	if (cmd.indexOf(".") !== -1 && pathExt[0] !== "") pathExt.unshift("");

	for (let i = 0; i < pathEnv.length; i++) {
		const ppRaw = pathEnv[i];
		const pathPart = /^".*"$/.test(ppRaw) ? ppRaw.slice(1, -1) : ppRaw;

		const pCmd = path.join(pathPart, cmd);
		const p = !pathPart && /^\.[\\/]/.test(cmd) ? cmd.slice(0, 2) + pCmd : pCmd;

		for (let j = 0; j < pathExt.length; j++) {
			const cur = p + pathExt[j];
			if (isexeSync(cur, pathExtExe, lookupCwd)) {
				return cur;
			}
		}
	}

	return "";
}

// ---- lib/util/resolveCommand.js ----

// Returns the child's PATHEXT, which cmd.exe will use to find the command
function getPathExt(env: NodeJS.ProcessEnv): string | undefined {
	const key = Object.keys(env).find((name: string): boolean => name.toUpperCase() === "PATHEXT");

	return key ? env[key] : undefined;
}

// The directory process.chdir(dir) would enter, as process.cwd() would then report it, or undefined when the chdir
// would throw (cross-spawn ignores that and searches from the current directory).
function chdirTarget(dir: string): string | undefined {
	if (dir === "") return undefined;
	try {
		const target = path.resolve(dir);
		if (!fs.statSync(target).isDirectory()) return undefined;
		// POSIX getcwd reports the physical directory; Windows keeps the path it was given.
		return osIsWindows ? target : fs.realpathSync(target);
	} catch {
		return undefined;
	}
}

function resolveCommandAttempt(
	command: string,
	options: CrossSpawnParseOptions,
	withoutPathExt: boolean,
	win: boolean,
): string | undefined {
	const env = options.env || process.env;
	const customCwd = options.cwd;
	const hasCustomCwd = customCwd !== undefined;

	// If a custom `cwd` was specified, cross-spawn changes the process cwd because `which` does stat calls but does
	// not support a custom cwd. Here the lookup directory is passed down instead.
	const lookupCwd = hasCustomCwd ? chdirTarget(customCwd) : undefined;
	const cwd = lookupCwd ?? process.cwd();

	const resolved = whichSync(
		command,
		env[getPathKey(env, win)],
		withoutPathExt ? path.delimiter : getPathExt(env),
		cwd,
		lookupCwd,
	);

	// If we successfully resolved, ensure that an absolute path is returned
	// Note that when a custom `cwd` was used, we need to resolve to an absolute path based on it
	if (!resolved) return undefined;
	return path.resolve(customCwd !== undefined ? customCwd : "", resolved);
}

function resolveCommand(command: string, options: CrossSpawnParseOptions, win: boolean): string | undefined {
	return resolveCommandAttempt(command, options, false, win) || resolveCommandAttempt(command, options, true, win);
}

// ---- lib/util/escape.js ----

// See http://www.robvanderwoude.com/escapechars.php
// Note that % is not included because escaping it with ^ doesn't prevent %VAR% expansion if
// a variable named `VAR^` exists, see `escapePercent()` below
const metaCharsRegExp = /([()\][!^"`<>&|;, *?])/g;

// cmd.exe treats CR and LF as command separators and there's no way to escape them
// Allowing them would enable command injection, so we reject them instead
const lineBreakRegExp = /[\r\n]/;

function assertNoLineBreaks(arg: string): void {
	if (lineBreakRegExp.test(arg)) {
		throw new TypeError("The command and its arguments cannot contain line breaks when executed through cmd.exe");
	}
}

// %VAR% is expanded even inside double quotes or when escaped with ^, so we replace % with %%cd:~,%
// The latter is an empty substring of the %cd% dynamic variable, which interrupts the expansion
// This must be done after escaping meta chars, as the replacement must not be escaped itself
function escapePercent(arg: string): string {
	return arg.replace(/%/g, "%%cd:~,%");
}

// Quotes an argument so that it's parsed back verbatim by programs following the Microsoft C runtime rules,
// where backslashes are only special when they precede a double quote
// Algorithm below is based on https://qntm.org/cmd, but implemented with a loop instead of regular expressions,
// which runs in linear time and correctly handles any number of backslashes
function quoteArgument(arg: string, escapedQuote: string): string {
	let quoted = '"';
	let backslashes = 0;

	for (const char of arg) {
		if (char === "\\") {
			backslashes += 1;
			continue;
		}

		if (char === '"') {
			// Sequence of backslashes followed by a double quote:
			// double up all the backslashes and escape the double quote
			quoted += "\\".repeat(backslashes * 2) + escapedQuote;
		} else {
			// All other backslashes occur literally
			quoted += "\\".repeat(backslashes) + char;
		}

		backslashes = 0;
	}

	// Sequence of backslashes followed by the end of the string (which will become a double quote):
	// double up all the backslashes
	return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}

function escapeCommand(arg: string): string {
	assertNoLineBreaks(arg);

	// Quote the command, so that cmd.exe treats it as a single name
	// Otherwise cmd.exe would end the name at the first space, tab, `,`, `;` or `=`, even if escaped with ^,
	// and run whatever it finds with that name, e.g. a batch file, with the rest as extra arguments
	// Command names can't contain double quotes, see `parse.js`, and meta chars are literal inside quotes
	return `"${escapePercent(arg)}"`;
}

function escapeArgument(value: string): string {
	// Convert to string
	let arg = `${value}`;

	assertNoLineBreaks(arg);

	// Quote the whole thing, escaping double quotes with a backslash
	arg = quoteArgument(arg, '\\"');

	// Escape meta chars and neutralize %VAR% expansion
	arg = escapePercent(arg.replace(metaCharsRegExp, "^$1"));

	return arg;
}

// Batch files (.bat and .cmd) usually proxy their arguments with %* or read them with "%~1",
// which makes cmd.exe parse them a second time, after ^ escapes have already been consumed
// Instead of escaping meta chars with ^, we rely on double quotes, which keep meta chars literal in both parses
// This is the same approach taken by Rust after BatBadBut (CVE-2024-24576)

function escapeBatchCommand(arg: string): string {
	assertNoLineBreaks(arg);

	// Command names can't contain double quotes, so we just need to quote it
	return `"${escapePercent(arg)}"`;
}

function escapeBatchArgument(value: string): string {
	// Convert to string
	const arg = `${value}`;

	assertNoLineBreaks(arg);

	// Quote the whole thing, escaping double quotes by doubling them, which keeps cmd.exe's quoting balanced
	return escapePercent(quoteArgument(arg, '""'));
}

// ---- lib/parse.js ----

const isExecutableRegExp = /\.(?:com|exe)$/i;
const isBatchFileRegExp = /\.(?:bat|cmd)$/i;
// Windows strips trailing dots and spaces from file names, so `cmd.exe` runs `foo.bat ` as `foo.bat`
// Other trailing whitespace, such as tabs, is treated the same way to be safe
// See CVE-2024-36138 for the equivalent Node.js vulnerability
const trailingDotsAndSpacesRegExp = /[.\s]+$/;

function detectShebang(parsed: CrossSpawnParsed, win: boolean): string | undefined {
	parsed.file = resolveCommand(parsed.command, parsed.options, win);

	const file = parsed.file;
	const shebang = file ? readShebang(file) : undefined;

	if (file && shebang) {
		parsed.args.unshift(file);
		parsed.command = shebang;

		return resolveCommand(parsed.command, parsed.options, win);
	}

	return parsed.file;
}

function isBatchFile(parsed: CrossSpawnParsed, commandFile: string | undefined, win: boolean): boolean {
	if (commandFile) {
		return isBatchFileRegExp.test(commandFile.replace(trailingDotsAndSpacesRegExp, ""));
	}

	// The command couldn't be resolved, but cmd.exe might still find a batch file after stripping
	// trailing dots and spaces, e.g.: `foo ` might run `foo.bat`
	const command = parsed.command.replace(trailingDotsAndSpacesRegExp, "");
	const file = command !== parsed.command ? resolveCommand(command, parsed.options, win) : undefined;

	return isBatchFileRegExp.test(file || command);
}

function parseNonShell(parsed: CrossSpawnParsed, win: boolean): CrossSpawnParsed {
	if (!win) {
		return parsed;
	}

	// Windows file names can't contain double quotes, and cmd.exe ignores them in command names, so remove them
	// Otherwise a quoted command, e.g. `"foo.bat"`, wouldn't be found and could be run as a batch file without
	// being detected as one
	parsed.command = parsed.command.replace(/"/g, "");

	// Detect & add support for shebangs
	const commandFile = detectShebang(parsed, win);

	// We don't need a shell if the command filename is an executable
	const needsShell = !(commandFile !== undefined && isExecutableRegExp.test(commandFile));

	// If a shell is required, use cmd.exe and take care of escaping everything correctly
	// Note that `forceShell` is an hidden option used only in tests
	if (parsed.options.forceShell || needsShell) {
		// Normalize posix paths into OS compatible paths (e.g.: foo/bar -> foo\bar)
		// This is necessary otherwise it will always fail with ENOENT in those cases
		parsed.command = path.normalize(parsed.command);

		// Escape command & arguments
		// Batch files need a different escaping strategy, see `lib/util/escape.js` for more information
		if (isBatchFile(parsed, commandFile, win)) {
			// Run the batch file by its resolved path, if it was found, otherwise as written
			// When a batch file is run through a quoted name found in PATH, e.g. `"gradle"`, cmd.exe sets `%~dp0` to
			// the current directory instead of the batch file's directory, which breaks batch files that use it to
			// find their own files, such as Gradle's
			parsed.command = escapeBatchCommand(commandFile ? path.normalize(commandFile) : parsed.command);
			parsed.args = parsed.args.map((arg: string): string => escapeBatchArgument(arg));
		} else {
			parsed.command = escapeCommand(parsed.command);
			parsed.args = parsed.args.map((arg: string): string => escapeArgument(arg));
		}

		const shellCommand = [parsed.command].concat(parsed.args).join(" ");

		// Enable command extensions with /e:on, needed by the %cd:~,% trick, as they might be disabled in the registry
		// Disable delayed expansion with /v:off, otherwise !VAR! would be expanded if enabled in the registry
		parsed.args = ["/d", "/e:on", "/v:off", "/s", "/c", `"${shellCommand}"`];
		parsed.command = process.env.comspec || "cmd.exe";
		parsed.options.windowsVerbatimArguments = true; // Tell node's spawn that the arguments are already escaped
	}

	return parsed;
}

/** cross-spawn's `_parse` with the platform as a parameter (internal: tests force win32 on another OS). */
export function parseFor(
	command: string,
	args: readonly string[] | undefined | null,
	options: CrossSpawnParseOptions | undefined,
	win: boolean,
): CrossSpawnParsed {
	// Normalize arguments, similar to nodejs
	const argsCopy: string[] = args ? args.slice(0) : []; // Clone array to avoid changing the original
	// Clone object to avoid changing the original
	const optionsCopy: CrossSpawnParseOptions = {
		cwd: options?.cwd,
		env: options?.env,
		shell: options?.shell,
		forceShell: options?.forceShell,
		windowsVerbatimArguments: options?.windowsVerbatimArguments,
	};

	// Build our parsed object
	const parsed: CrossSpawnParsed = {
		command,
		args: argsCopy,
		options: optionsCopy,
		file: undefined,
		original: {
			command,
			args: argsCopy,
		},
	};

	// Delegate further parsing to shell or non-shell
	return optionsCopy.shell ? parsed : parseNonShell(parsed, win);
}

/** cross-spawn's `_parse` (lib/parse.js). */
export function parse(
	command: string,
	args?: readonly string[] | null,
	options?: CrossSpawnParseOptions,
): CrossSpawnParsed {
	return parseFor(command, args, options, isWin);
}

// ---- lib/enoent.js ----

/** The error enoent.js builds with Object.assign: same message and own enumerable fields, in the same order. */
export class CrossSpawnNotFoundError extends Error {
	code: string;
	errno: string;
	syscall: string;
	path: string;
	spawnargs: string[];

	constructor(original: CrossSpawnOriginal, syscall: string) {
		super(`${syscall} ${original.command} ENOENT`);
		this.code = "ENOENT";
		this.errno = "ENOENT";
		this.syscall = `${syscall} ${original.command}`;
		this.path = original.command;
		this.spawnargs = original.args;
	}
}

export function notFoundError(original: CrossSpawnOriginal, syscall: string): CrossSpawnNotFoundError {
	return new CrossSpawnNotFoundError(original, syscall);
}

/** enoent.js verifyENOENT with the platform as a parameter (internal). */
export function verifyENOENTFor(
	status: number | null,
	parsed: CrossSpawnParsed,
	win: boolean,
): CrossSpawnNotFoundError | null {
	if (win && status === 1 && !parsed.file) {
		return notFoundError(parsed.original, "spawn");
	}

	return null;
}

/** enoent.js verifyENOENTSync with the platform as a parameter (internal). */
export function verifyENOENTSyncFor(
	status: number | null,
	parsed: CrossSpawnParsed,
	win: boolean,
): CrossSpawnNotFoundError | null {
	if (win && status === 1 && !parsed.file) {
		return notFoundError(parsed.original, "spawnSync");
	}

	return null;
}

export function verifyENOENT(status: number | null, parsed: CrossSpawnParsed): CrossSpawnNotFoundError | null {
	return verifyENOENTFor(status, parsed, isWin);
}

export function verifyENOENTSync(status: number | null, parsed: CrossSpawnParsed): CrossSpawnNotFoundError | null {
	return verifyENOENTSyncFor(status, parsed, isWin);
}

// ---- index.js ----

// The cmd.exe line parseNonShell built (the last argument without its outer quotes): Node's `shell: true` runs it as
// `<comspec> /d /s /c "<line>"` with verbatim arguments.
function cmdLine(parsed: CrossSpawnParsed): string | undefined {
	if (parsed.options.windowsVerbatimArguments !== true || parsed.args.length !== 6) return undefined;
	const quoted = parsed.args[5];
	return quoted.slice(1, -1);
}

type SyncStdio = "pipe" | "ignore" | "inherit";

/** The options Pi's spawnProcessSync passes (utils/child-process.ts SpawnProcessSyncOptions). */
export interface CrossSpawnSyncOptions {
	encoding: BufferEncoding;
	env?: NodeJS.ProcessEnv;
	stdio?: SyncStdio | [SyncStdio, SyncStdio, SyncStdio];
}

/** index.js spawnSync with the platform as a parameter (internal). */
export function spawnSyncFor(
	command: string,
	args: readonly string[],
	options: CrossSpawnSyncOptions,
	win: boolean,
): SpawnSyncReturns<string> {
	// Parse the arguments
	const parsed = parseFor(command, args, { env: options.env }, win);
	// Node's defaults spelled out (as in child-process.ts): no stdio is "pipe", one value applies to all three
	// streams, and no env is process.env.
	const stdio = options.stdio ?? "pipe";
	const [stdin, stdout, stderr] = typeof stdio === "string" ? [stdio, stdio, stdio] : stdio;
	const env = options.env ?? process.env;
	const line = cmdLine(parsed);

	// Spawn the child process
	if (line !== undefined) {
		return nodeSpawnSync(line, [], {
			encoding: options.encoding,
			env,
			stdio: [stdin, stdout, stderr],
			shell: true,
		});
	}
	return nodeSpawnSync(parsed.command, parsed.args, {
		encoding: options.encoding,
		env,
		stdio: [stdin, stdout, stderr],
	});
}

/** index.js spawn with the platform as a parameter (internal). */
export function spawnFor(command: string, args: readonly string[], options: SpawnOptions, win: boolean): ChildProcess {
	// Parse the arguments
	const cwd = options.cwd;
	const parsed = parseFor(
		command,
		args,
		{ cwd: typeof cwd === "string" ? cwd : undefined, env: options.env, shell: options.shell },
		win,
	);
	const line = cmdLine(parsed);

	// Spawn the child process
	if (line !== undefined) {
		const shellOptions: SpawnOptions = {
			cwd: options.cwd,
			env: options.env,
			stdio: options.stdio,
			detached: options.detached,
			windowsHide: options.windowsHide,
			timeout: options.timeout,
			killSignal: options.killSignal,
			signal: options.signal,
			shell: true,
		};
		return nodeSpawn(line, [], shellOptions);
	}
	return nodeSpawn(parsed.command, parsed.args, options);
}

function spawnSync(command: string, args: readonly string[], options: CrossSpawnSyncOptions): SpawnSyncReturns<string> {
	return spawnSyncFor(command, args, options, isWin);
}

function crossSpawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
	return spawnFor(command, args, options, isWin);
}
crossSpawn.sync = spawnSync;

export default crossSpawn;
