// Native check for cross-spawn-lite: runs test/fixtures/cross-spawn-lite-corpus.ts through the adapter's parse step
// with the platform forced to win32 (scriptc cannot emulate process.platform), then runs the batch file `run` of the
// fixture through the cmd.exe path (sync and async; on a POSIX host Node's `shell: true` is /bin/sh, which runs the
// polyglot run.cmd as a shell script) and a few commands through the host platform's path. test/cross-spawn-lite.test.mjs
// creates the fixture tree, bundles this entry for Node, builds it with scriptc and compares the outputs byte for byte;
// the parse lines must also equal the real package's under an emulated win32 (test/fixtures/cross-spawn-lite-win32.mjs).
//
// Run in `${root}/cwd` with PATH=`${root}/sys`:
//   export PATH="$PWD/toolchain/node_modules/.bin:$PATH"
//   scriptc build test/fixtures/cross-spawn-lite-native.ts -o out/cross-spawn-lite/cross-spawn-lite-native
import * as path from "node:path";
import {
	type CrossSpawnParsed,
	type CrossSpawnParseOptions,
	parseFor,
	spawnFor,
	spawnSyncFor,
	verifyENOENTSyncFor,
} from "../../.stage/pi/packages/coding-agent/src/pi-scriptc/cross-spawn-lite.ts";
import { digest } from "./cross-spawn-lite-corpus.ts";

const root = path.dirname(process.cwd());
const rootText = JSON.stringify(root).slice(1, -1);
const relative = (line: string): string => line.split(rootText).join("$ROOT");

const lines = digest(
	root,
	(command: string, args: string[], options: CrossSpawnParseOptions | undefined): CrossSpawnParsed =>
		parseFor(command, args, options, true),
	(status: number | null, parsed: CrossSpawnParsed) => verifyENOENTSyncFor(status, parsed, true),
);

// Only `Path`: the forced win32 lookup takes the last PATH-like key. Node's POSIX shell is the absolute /bin/sh.
// PATHEXT in lower case for a case-sensitive file system.
const runEnv: NodeJS.ProcessEnv = { Path: `${root}/bin`, PATHEXT: ".exe;.cmd" };

// The cmd.exe path, sync: the parsed line runs with shell: true.
const sync = spawnSyncFor("run", ["a b", "c"], { encoding: "utf8", env: runEnv, stdio: "pipe" }, true);
lines.push(relative(`SYNC-CMD ${JSON.stringify([sync.status, sync.stdout, sync.stderr, sync.error ? sync.error.message : "-"])}`));
const syncTuple = spawnSyncFor(
	"run",
	["tuple"],
	{ encoding: "utf8", env: runEnv, stdio: ["ignore", "pipe", "pipe"] },
	true,
);
lines.push(relative(`SYNC-CMD-TUPLE ${JSON.stringify([syncTuple.status, syncTuple.stdout])}`));

// The host platform's path (POSIX here: the command runs as given).
const host = spawnSyncFor("/bin/sh", ["-c", 'printf "%s|" "$0" "$1"', "x y", "z"], { encoding: "utf8" }, false);
lines.push(`SYNC-HOST ${JSON.stringify([host.status, host.stdout, host.error ? host.error.message : "-"])}`);
const status = spawnSyncFor("/bin/sh", ["-c", "exit 3"], { encoding: "utf8", stdio: "ignore" }, false);
lines.push(`SYNC-HOST-STATUS ${JSON.stringify([status.status, status.signal])}`);
const missing = spawnSyncFor("cross-spawn-lite-missing-command", [], { encoding: "utf8" }, false);
lines.push(`SYNC-HOST-MISSING ${JSON.stringify([missing.status, missing.error ? missing.error.message : "-"])}`);

// The cmd.exe path, async.
const child = spawnFor("run", ["x y", "z"], { env: runEnv, stdio: ["ignore", "pipe", "pipe"] }, true);
let output = "";
child.stdout?.on("data", (chunk: Buffer) => {
	output += chunk.toString();
});
child.on("close", (code: number | null) => {
	lines.push(relative(`ASYNC-CMD ${JSON.stringify([code, output])}`));
	process.stdout.write(`${lines.join("\n")}\n`);
});
