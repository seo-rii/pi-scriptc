// Fixed corpus for cross-spawn-lite (overlays/pi/packages/coding-agent/src/pi-scriptc/cross-spawn-lite.ts), the native
// port of cross-spawn@7.1.2's Windows parse step. `digest(root, parse, verify)` runs every case through the given
// `_parse` and `verifyENOENTSync` and returns one stable text line per case (the fixture root written as $ROOT), so
// the real package (with process.platform emulated as win32), the adapter under Node and the adapter compiled by
// scriptc (with the platform forced) can be compared line by line (test/cross-spawn-lite.test.mjs,
// test/fixtures/cross-spawn-lite-win32.mjs, test/fixtures/cross-spawn-lite-native.ts).
//
// The cases name files of the fixture tree test/cross-spawn-lite.test.mjs creates under `root` (see FIXTURE_FILES
// there); the process runs in `${root}/cwd` with PATH=`${root}/sys` and no PATHEXT. No randomness.
import type {
	CrossSpawnNotFoundError,
	CrossSpawnParsed,
	CrossSpawnParseOptions,
} from "../../.stage/pi/packages/coding-agent/src/pi-scriptc/cross-spawn-lite.ts";

export type ParseFn = (
	command: string,
	args: string[],
	options: CrossSpawnParseOptions | undefined,
) => CrossSpawnParsed;
export type VerifyFn = (status: number | null, parsed: CrossSpawnParsed) => CrossSpawnNotFoundError | null;

export interface Case {
	label: string;
	command: string;
	args: string[];
	options: CrossSpawnParseOptions | undefined;
}

type Env = { [key: string]: string | undefined };

// Commands: PATH and PATHEXT lookup, case, shebangs (env, absolute, with arguments, none, malformed), batch files,
// cmd shims, names with spaces and cmd.exe metacharacters, quotes in the name, trailing dots and spaces, relative and
// absolute paths with either separator, directories, missing files, line breaks.
export function commands(root: string): string[] {
	return [
		"tool",
		"tool.exe",
		"tool.cmd",
		"TOOL",
		"Tool.Cmd",
		"both",
		"npm",
		"node",
		"plain",
		"script",
		"script2",
		"script3",
		"script4",
		"script5",
		"script6",
		"script7",
		"script7.cmd",
		"envonly",
		"my tool",
		"my tool.cmd",
		"a&b",
		"per%cent",
		"paren(1)",
		"UPPER",
		"upper.cmd",
		"dotted.name",
		"dotted",
		"x",
		"x.com",
		"dir",
		"dir.exe",
		"missing",
		"missing.exe",
		"missing.cmd",
		"missing.bat ",
		"trail.bat ",
		"trail.bat.",
		"trail. ",
		"trail.\t",
		"trail..",
		'"tool"',
		'"my tool"',
		'"npm".cmd',
		'to"ol',
		"local",
		"./local",
		".\\local.cmd",
		"./localscript",
		"sub/tool",
		"sub\\tool.bat",
		"sub/deep",
		"sub/../local",
		"../bin/tool",
		"../bin/tool.cmd",
		`${root}/bin/tool.cmd`,
		`${root}/bin/script`,
		`${root}/bin/tool`,
		`${root}/bin/my tool.cmd`,
		`${root}/bin//npm.cmd`,
		"shim",
		"shim.ps1",
		"only2",
		"q",
		"sysonly",
		"relonly",
		"",
		"bad-utf8",
		"longshebang",
		"noeol",
		"crlf",
		"ünï",
		"tool.js",
		"foo/",
		"./",
		"run",
		"a\nb",
		"x\r",
	];
}

// Arguments: spaces, quotes, backslashes before quotes and at the end, %VAR%, every cmd.exe metacharacter, empty
// arguments, tabs, non-ASCII, and line breaks (which make cmd.exe escaping throw).
export const ARG_SETS: string[][] = [
	[],
	["a"],
	["a b"],
	["", ""],
	[""],
	[" "],
	['he said "hi"'],
	['"'],
	['""'],
	["back\\slash"],
	["trail\\"],
	["trail\\\\"],
	['\\"'],
	['\\\\"x'],
	['a"b\\"c'],
	["%PATH%"],
	["%%"],
	["%"],
	["^&|<>()"],
	["!bang!"],
	["a;b,c=d"],
	["tab\there"],
	["*?"],
	["`x`"],
	["[x]{y}"],
	["uni ñ 𝒳"],
	["--flag=value with space", "-x", "C:\\Program Files\\x"],
	["^"],
	["& calc"],
	['" & calc & "'],
	["%cd:~,%"],
	["line\nbreak"],
	["cr\r"],
];

function env(path: string[], pathExt?: string): Env {
	const result: Env = { Path: path.join(";") };
	if (pathExt !== undefined) result.PATHEXT = pathExt;
	return result;
}

export function mainPath(root: string): string[] {
	return [
		`${root}/bin`,
		`${root}/bin2`,
		`"${root}/quoted dir"`,
		`${root}/node_modules/.bin`,
		"",
		"rel-bin",
	];
}

interface OptionsCase {
	label: string;
	options: CrossSpawnParseOptions | undefined;
}

export function optionCases(root: string): OptionsCase[] {
	const path = mainPath(root);
	// Lower case, so that a case-sensitive file system (the tests run on Linux too) finds the fixture's files.
	const main = env(path, ".com;.exe;.bat;.cmd");
	return [
		{ label: "none", options: undefined },
		{ label: "env", options: { env: main } },
		{ label: "cwd", options: { env: main, cwd: `${root}/cwd` } },
		{ label: "cwd=bin2", options: { env: main, cwd: `${root}/bin2` } },
		{ label: "cwd=rel", options: { env: main, cwd: "sub" } },
		{ label: "cwd=rel-up", options: { env: main, cwd: "../bin" } },
		{ label: "cwd=missing", options: { env: main, cwd: `${root}/nope` } },
		{ label: "cwd=file", options: { env: main, cwd: `${root}/afile` } },
		{ label: "cwd=empty", options: { env: main, cwd: "" } },
		{ label: "cwd=link", options: { env: main, cwd: `${root}/link-cwd` } },
		{ label: "cwd=slash", options: { env: main, cwd: `${root}/bin/` } },
		{ label: "shell", options: { env: main, shell: true } },
		{ label: "shell=str", options: { env: main, shell: "bash" } },
		{ label: "shell=empty", options: { env: main, shell: "" } },
		{ label: "force", options: { env: main, forceShell: true } },
		{ label: "wva=false", options: { env: main, windowsVerbatimArguments: false } },
		{ label: "E-lower", options: { env: { path: path.join(";"), pathext: ".cmd;.exe" } } },
		{ label: "E-dupes1", options: { env: { Path: `${root}/bin2`, PATH: `${root}/bin` } } },
		{ label: "E-dupes2", options: { env: { PATH: `${root}/bin2`, Path: `${root}/bin`, PATHEXT: ".exe" } } },
		{ label: "E-nopath", options: { env: { PATHEXT: ".cmd;.exe" } } },
		{ label: "E-emptypath", options: { env: { Path: "", PATHEXT: ".bat;.cmd" } } },
		{ label: "E-pathext-unset", options: { env: env(path) } },
		{ label: "E-pathext-vbs", options: { env: env(path, ".com;.exe;.bat;.cmd;.vbs;.js") } },
		{ label: "E-pathext-upper", options: { env: env(path, ".COM;.EXE;.BAT;.CMD") } },
		{ label: "E-pathext-cmdexe", options: { env: env(path, ".cmd;.exe") } },
		{ label: "E-pathext-emptyitem", options: { env: env(path, ";.cmd") } },
		// An empty PATHEXT item accepts any file (isexe), so extensionless shebang scripts are found; .exe resolves
		// `node` to an executable.
		{ label: "E-pathext-emptyfirst", options: { env: env(path, ";.exe;.cmd") } },
		{ label: "E-pathext-emptyfirst+cwd", options: { env: env(path, ";.exe;.cmd"), cwd: `${root}/bin2` } },
		{ label: "E-pathext-empty", options: { env: env(path, "") } },
		{ label: "E-pathext-bat", options: { env: env(path, ".bat") } },
		{ label: "E-pathext-cmdfirst", options: { env: env(path, ".cmd;.exe") } },
		{ label: "E-pathext-exefirst", options: { env: env(path, ".exe;.cmd;.js") } },
		{ label: "E-pathext-dup", options: { env: { Path: path.join(";"), PATHEXT: ".exe", Pathext: ".cmd" } } },
	];
}

export function cases(root: string): Case[] {
	const out: Case[] = [];
	const options = optionCases(root);
	// Every command under every options case, with arguments that need quoting.
	for (const command of commands(root)) {
		for (const option of options) {
			out.push({ label: option.label, command, args: ["a b", 'q"t', "%X%"], options: option.options });
		}
	}
	// Every argument set through each escaping strategy: an executable (no shell), a batch file found in PATH, a
	// command that needs cmd.exe, a missing command, a shebang script run by a batch file, a forced shell, and a
	// name with trailing spaces that cmd.exe would run as a batch file.
	const argCommands = ["tool.exe", "tool.cmd", "plain", "missing", "my tool", "script7", "trail.bat ", "shim", "node"];
	const argOptions: OptionsCase[] = options.filter(
		(option: OptionsCase): boolean => option.label === "env" || option.label === "force" || option.label === "cwd",
	);
	for (const command of argCommands) {
		for (const option of argOptions) {
			for (const args of ARG_SETS) {
				out.push({ label: option.label, command, args, options: option.options });
			}
		}
	}
	return out;
}

function describeError(error: unknown): string {
	if (error instanceof Error) return `${error.name}: ${error.message}`;
	return `thrown ${String(error)}`;
}

function show(value: string | undefined): string {
	return value === undefined ? "<undefined>" : value;
}

function showFlag(value: boolean | string | undefined): string {
	if (value === undefined) return "<undefined>";
	if (typeof value === "string") return JSON.stringify(value);
	return value ? "true" : "false";
}

export function digest(root: string, parse: ParseFn, verify: VerifyFn): string[] {
	const lines: string[] = [];
	const all = cases(root);
	for (let index = 0; index < all.length; index++) {
		const item = all[index];
		const input = JSON.stringify([item.command, item.args, item.label]);
		let parsed: CrossSpawnParsed;
		try {
			parsed = parse(item.command, item.args, item.options);
		} catch (error) {
			lines.push(`P${index} ${input} => ${describeError(error)}`);
			continue;
		}
		const options = parsed.options;
		lines.push(
			`P${index} ${input} => ${JSON.stringify([
				parsed.command,
				parsed.args,
				show(parsed.file),
				parsed.original.command,
				parsed.original.args,
				show(options.cwd),
				showFlag(options.shell),
				showFlag(options.forceShell),
				showFlag(options.windowsVerbatimArguments),
				options.env === undefined ? "env:undefined" : "env:set",
			])}`,
		);
		const statuses: (number | null)[] = [null, 0, 1, 2];
		const verdicts: string[] = [];
		for (const status of statuses) {
			const error = verify(status, parsed);
			if (error === null) {
				verdicts.push("null");
				continue;
			}
			verdicts.push(
				JSON.stringify([
					error instanceof Error,
					error.name,
					error.message,
					error.code,
					error.errno,
					error.syscall,
					error.path,
					error.spawnargs,
				]),
			);
		}
		lines.push(`V${index} ${verdicts.join(" ")}`);
	}
	const rootText = JSON.stringify(root).slice(1, -1);
	return lines.map((line: string): string => line.split(rootText).join("$ROOT"));
}
