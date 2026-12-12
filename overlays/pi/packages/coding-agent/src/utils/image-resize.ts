/**
 * pi-scriptc overlay of Pi's image resize entry (packages/coding-agent/src/utils/image-resize.ts).
 *
 * The original runs Photon in a node:worker_threads Worker, falling back to in-process resizing when the worker
 * cannot load. A native build has no worker threads, and this profile has no Photon (see utils/photon.ts), so
 * resizing always takes the in-process path, which resolves to null without Photon, as the original does when
 * Photon is unavailable.
 */
import { type ImageResizeOptions, type ResizedImage, resizeImageInProcess } from "./image-resize-core.ts";

export type { ImageResizeOptions, ResizedImage } from "./image-resize-core.ts";

/** Resize an image to fit within the specified max dimensions and encoded file size (in-process). */
export async function resizeImage(
	inputBytes: Uint8Array,
	mimeType: string,
	options?: ImageResizeOptions,
): Promise<ResizedImage | null> {
	return resizeImageInProcess(inputBytes, mimeType, options);
}

/**
 * Format a dimension note for resized images.
 * This helps the model understand the coordinate mapping.
 */
export function formatDimensionNote(result: ResizedImage): string | undefined {
	if (!result.wasResized) {
		return undefined;
	}

	const scale = result.originalWidth / result.width;
	return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}
