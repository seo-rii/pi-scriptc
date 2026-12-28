// scriptc 0.5.2 and 0.6.0 do not type `data.toString().split("\n")` when `data` is the `any` of a stream listener:
// SC1090, "method calls like 'lines.pop'". `(data: Buffer) =>` compiles.
//   scriptc build test/scriptc-repros/pop-any-lines.ts -o /tmp/repro                      Node prints one, two.
// Seen in Pi's example extension subagent.
import { spawn } from "node:child_process";
let buffer = "";
const child = spawn("/bin/echo", ["one\ntwo"]);
child.stdout?.on("data", (data) => {
	const lines = data.toString().split("\n");
	lines[0] = buffer + lines[0];
	buffer = lines.pop() || "";
	for (const line of lines) console.log(line);
});
