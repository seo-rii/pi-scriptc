// scriptc 0.5.2: async iteration over FileHandle.createReadStream() never yields and never ends in a native build;
// the event loop drains and the process exits 0 with the loop still pending. Under Node it prints the byte count.
//   scriptc build test/scriptc-repros/filehandle-readstream-hang.ts -o /tmp/repro && /tmp/repro package.json
import { open } from "node:fs/promises";

async function main(): Promise<void> {
	const handle = await open(process.argv[2] ?? "package.json", "r");
	let total = 0;
	try {
		for await (const chunk of handle.createReadStream({ autoClose: false })) total += (chunk as Uint8Array).length;
	} finally {
		await handle.close();
	}
	console.log("bytes", total);
}
void main();
