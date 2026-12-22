// scriptc 0.5.2: EventEmitter event signatures are program-wide per event name. A class that is only imported
// (never instantiated, never reached) and emits "data" with a string conflicts with the Uint8Array "data" events of
// the compiler's undici shim. The build fails with SC2020 "the event 'data' with conflicting argument types", reported
// at the shim (shims/undici/core/readable.ts), never at the class that causes it.
//   scriptc build test/scriptc-repros/event-name-signature-program-wide.ts -o /tmp/repro   -> SC2020 at the shim
// In Pi: tui's StdinBuffer through the @earendil-works/pi-tui barrel (patch 0020 gives its keys a separate event in the native profile).
import { EventEmitter } from "node:events";
import * as undici from "undici";

export class Buf extends EventEmitter<{ data: [string] }> {
	feed(s: string): void {
		this.emit("data", s);
	}
}

async function main(): Promise<void> {
	if (process.argv[2] === "fetch") {
		const res = await undici.request("http://127.0.0.1:1/");
		console.log(res.statusCode);
	}
	console.log("ok");
}
void main();
