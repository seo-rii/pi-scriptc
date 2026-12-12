// expect: diverges spawn ENOENT: native emits close in the same tick as error (Node on a later tick)
// C09 child process: exit vs close ordering, stdout/stderr, exit codes, signal kill on timeout, process-group kill
// of a grandchild (the pattern Pi's bash tool uses: detached spawn + kill(-pid)), spawn errors, stdin.
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";

function canon(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map((x) => canon(x)).join(",")}]`;
	if (v !== null && typeof v === "object") {
		const rec = v as Record<string, unknown>;
		const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(rec[k])}`).join(",")}}`;
	}
	if (v === undefined) return '"<undefined>"';
	return JSON.stringify(v);
}
function emit(step: string, data: unknown): void {
	console.log(`{"step":${JSON.stringify(step)},"data":${canon(data)}}`);
}
function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}
// A killed orphan can stay a zombie when nothing reaps it (container init), and kill(pid, 0) succeeds on zombies,
// so on Linux a zombie counts as dead.
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform !== "linux") return true;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
	} catch {
		return false;
	}
}

interface RunResult { events: string[]; stdout: string; stderr: string; code: number | null; signal: string | null; closeAfterExit: boolean }

function watch(child: ChildProcess): Promise<RunResult> {
	return new Promise((resolve) => {
		const events: string[] = [];
		let stdout = "";
		let stderr = "";
		let exited = false;
		child.stdout?.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
		child.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
		child.on("error", (e: Error & { code?: string }) => {
			events.push(`error:${e.code ?? e.name}`);
			resolve({ events, stdout, stderr, code: null, signal: null, closeAfterExit: false });
		});
		child.on("exit", () => {
			exited = true;
			if (!events.includes("exit")) events.push("exit");
		});
		child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
			events.push("close");
			resolve({ events, stdout, stderr, code, signal, closeAfterExit: exited });
		});
	});
}

async function main(): Promise<void> {
	if (process.platform === "win32") {
		emit("skip", "posix shell and process groups required");
		return;
	}

	// 1. stdout + stderr + exit code
	const r1 = await watch(spawn("sh", ["-c", "printf 'out1\\n'; printf 'err1\\n' >&2; printf '한글\\n'; exit 3"], { stdio: ["ignore", "pipe", "pipe"] }));
	emit("basic", r1);

	// 2. large output arrives completely before close
	const r2 = await watch(spawn("sh", ["-c", "i=0; while [ $i -lt 2000 ]; do echo line$i; i=$((i+1)); done"], { stdio: ["ignore", "pipe", "pipe"] }));
	const lines = r2.stdout.split("\n");
	emit("large", { code: r2.code, lineCount: lines.length, last: lines[lines.length - 2], closeAfterExit: r2.closeAfterExit });

	// 3. stdin piped through cat
	const cat = spawn("cat", [], { stdio: ["pipe", "pipe", "pipe"] });
	const catDone = watch(cat);
	cat.stdin?.write("first ");
	cat.stdin?.end("second");
	emit("stdin", await catDone);

	// 4. timeout kill with SIGTERM
	const slow = spawn("sleep", ["5"], { stdio: ["ignore", "pipe", "pipe"] });
	const slowDone = watch(slow);
	const timer = setTimeout(() => slow.kill("SIGTERM"), 50);
	const r4 = await slowDone;
	clearTimeout(timer);
	emit("timeout-kill", { ...r4, killed: slow.killed, signalCode: slow.signalCode, exitCode: slow.exitCode });

	// 5. grandchild: kill only the shell vs kill the whole process group
	for (const mode of ["shell-only", "group"]) {
		const sh = spawn("sh", ["-c", "sleep 30 & echo $!; wait"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
		const done = watch(sh);
		const grandPid = await new Promise<number>((resolve) => sh.stdout?.once("data", (d: Buffer) => resolve(Number(d.toString().trim()))));
		const pid = sh.pid ?? 0;
		if (mode === "group") process.kill(-pid, "SIGKILL");
		else process.kill(pid, "SIGKILL");
		// In shell-only mode the orphaned sleep keeps the stdout pipe open, so close waits; do not await it then.
		const exitInfo = await new Promise<string>((resolve) => {
			if (sh.exitCode !== null || sh.signalCode !== null) resolve(`${sh.signalCode}`);
			else sh.once("exit", (_c: number | null, s: string | null) => resolve(`${s}`));
		});
		await sleep(100);
		const grandAlive = alive(grandPid);
		if (grandAlive) process.kill(grandPid, "SIGKILL");
		const r = await done;
		emit("grandchild", { mode, exitSignal: exitInfo, grandAliveAfter: grandAlive, closeSignal: r.signal, events: r.events });
	}

	// 6. spawn errors and non-existent cwd: 'error' first, then (Node: on a later tick) 'close' with code -2.
	for (const [name, cmd, cwd] of [["enoent", "definitely-not-a-command-xyz", undefined], ["bad-cwd", "sh", "/definitely/not/a/dir"]]) {
		const child = spawn(cmd ?? "sh", ["-c", "true"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
		const closes: string[] = [];
		child.on("close", (code: number | null, signal: string | null) => closes.push(`close:${code}:${signal}`));
		const r = await watch(child);
		const closeSeenByContinuation = closes.length > 0;
		await sleep(50);
		emit(name ?? "?", { events: r.events, closes, exitCode: child.exitCode, closeSeenByContinuation });
	}

	// 7. exit code of a signal-killed shell child seen through the shell
	emit("shell-reports-signal", await watch(spawn("sh", ["-c", "sh -c 'kill -9 $$'; echo status=$?"], { stdio: ["ignore", "pipe", "pipe"] })));
}

main().catch((e) => emit("fatal", e instanceof Error ? `${e.name}:${e.message}` : String(e)));
