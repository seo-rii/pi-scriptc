/**
 * pi-scriptc overlay of Pi's Photon wrapper (packages/coding-agent/src/utils/photon.ts).
 *
 * The original loads @silvia-odwyer/photon-node (CommonJS + WASM) through createRequire and temporarily patches
 * fs.readFileSync, so scriptc can only run it as a Node island. Image processing is outside this build profile:
 * loadPhoton() resolves to null, the same value the original returns when Photon fails to load, and every caller
 * already handles it (images are passed through unresized, conversion reports that it is unavailable).
 */

// Re-export types from the main package
export type { PhotonImage as PhotonImageType } from "@silvia-odwyer/photon-node";

/** Photon is not part of this build profile; always resolves to null. */
export async function loadPhoton(): Promise<typeof import("@silvia-odwyer/photon-node") | null> {
	return null;
}
