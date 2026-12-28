// scriptc 0.5.2 and 0.6.0 refuse execFile without a callback: SC1090, "execFile callbacks take (error), ...".
//   scriptc build test/scriptc-repros/execfile-no-callback.ts -o /tmp/repro               Node prints "started".
// Seen in Pi's example extension notify.ts.
import { execFile } from "node:child_process";
execFile("/bin/echo", ["-n", "hi"]);
console.log("started");
