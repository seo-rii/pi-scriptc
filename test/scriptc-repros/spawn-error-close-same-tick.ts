// scriptc 0.5.2: when spawn() fails (ENOENT), Node emits 'error' and later, on another tick, 'close' (code -2).
// A native build emits both before the promise continuation of the 'error' handler runs.
//   scriptc build test/scriptc-repros/spawn-error-close-same-tick.ts -o /tmp/repro && /tmp/repro
// Node prints `closeSeenByContinuation=false`; native prints `closeSeenByContinuation=true`. Both see close:-2 later.
// Found by probes/c09-child-process.ts.
import { spawn } from "node:child_process";

async function main(): Promise<void> {
	const child = spawn("definitely-not-a-command-xyz", [], { stdio: ["ignore", "pipe", "pipe"] });
	const closes: string[] = [];
	child.on("close", (code: number | null) => closes.push(`close:${code}`));
	await new Promise<void>((resolve) => child.on("error", () => resolve()));
	console.log(`closeSeenByContinuation=${closes.length > 0}`);
	await new Promise((r) => setTimeout(r, 50));
	console.log(closes.join(","));
}
void main();
