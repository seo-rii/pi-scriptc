// scriptc 0.5.2 runtime divergence: spawnSync options whose value is undefined (an explicit `cwd: undefined`, or
// `o.cwd` read from an absent optional field) compile, but throw natively:
//   TypeError: undefined is not representable in a string slot   (cwd)
//   TypeError: undefined is not representable in the target union (timeout)
// Node treats undefined as "not given". Run with mode a, b or c:
//   scriptc build test/scriptc-repros/spawnsync-undefined-option.ts -o /tmp/repro && /tmp/repro a
// Node prints `a true`; native throws. Found while porting Pi's utils/child-process.ts (patch 0019 avoids it).
import { spawnSync } from "node:child_process";
interface O { cwd?: string; timeout?: number }
const o: O = process.argv[3] ? { cwd: process.argv[3] } : {};
const mode = process.argv[2] ?? "a";
if (mode === "a") {
	const r = spawnSync("pwd", [], { encoding: "utf-8", cwd: undefined, stdio: ["ignore", "pipe", "pipe"] });
	console.log("a", r.stdout.trim().length > 0);
} else if (mode === "b") {
	const r = spawnSync("pwd", [], { encoding: "utf-8", cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"] });
	console.log("b", r.stdout.trim().length > 0);
} else {
	const r = spawnSync("pwd", [], { encoding: "utf-8", timeout: o.timeout, stdio: ["ignore", "pipe", "pipe"] });
	console.log("c", r.stdout.trim().length > 0);
}
