// The native runtime cannot load Photon's CommonJS/WASM package. Keep Pi's synchronous
// terminal transcoder off and use the packaged Node helper for asynchronous image work.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageResizeOptions } from "./image-resize-core.ts";

export type { PhotonImage as PhotonImageType } from "@silvia-odwyer/photon-node";

export async function loadPhoton(): Promise<typeof import("@silvia-odwyer/photon-node") | null> {
	return null;
}

/** The input travels over stdin. The helper replies with ASCII (base64 or a JSON ResizedImage). */
export async function runImageHost(
	input: Uint8Array,
	operation: string,
	options?: ImageResizeOptions,
): Promise<string> {
	// scripts/build-worker.mjs --variant sets this at compile time.
	if (process.env.PI_SCRIPTC_NODE_HOSTS === "0") {
		process.stderr.write("This build cannot resize or convert images. Use the standard pi-native build.\n");
		return "";
	}
	const native = process.env.PI_SCRIPTC_NATIVE === "1";
	// Only execute code installed next to this artifact, never in PI_PACKAGE_DIR or the project.
	const dir = native ? dirname(process.execPath) : dirname(fileURLToPath(import.meta.url));
	const script = join(dir, "pi-package", "dist", "image-host.cjs");
	const node = process.env.PI_SCRIPTC_NODE || (native ? "node" : process.execPath);
	const args = [script, operation, options ? JSON.stringify(options) : "{}"];
	const child = spawn(node, args, { stdio: ["pipe", "pipe", "ignore"] });
	return new Promise((resolve) => {
		const chunks: string[] = [];
		const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
		child.stdout.on("data", (chunk: Buffer) => {
			chunks.push(chunk.toString("utf8"));
		});
		child.stdin.on("error", () => {}); // Child can exit before consuming all input.
		child.on("error", () => {
			clearTimeout(timer);
			process.stderr.write("Image resizing and conversion require Node. Check PI_SCRIPTC_NODE.\n");
			resolve("");
		});
		child.on("close", (code: number | null) => {
			clearTimeout(timer);
			resolve(code === 0 ? chunks.join("") : "");
		});
		child.stdin.end(input);
	});
}

export async function convertWithHost(bytes: Uint8Array): Promise<Uint8Array | null> {
	const data = await runImageHost(bytes, "convert");
	return data ? Buffer.from(data, "base64") : null;
}
