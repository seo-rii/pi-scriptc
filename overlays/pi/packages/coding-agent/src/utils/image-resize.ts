// Pi normally decodes every image with Photon, even if the result is the original file.
// The worker can check dimensions and encoded size first without loading Node or WASM.
import { getImageDimensions } from "pi-src/tui/src/terminal-image.ts";
import { getExifOrientation } from "./exif-orientation.ts";
import { DEFAULT_OPTIONS, type ImageResizeOptions, type ResizedImage } from "./image-resize-core.ts";
import { detectSupportedImageMimeType } from "./mime.ts";
import { runImageHost } from "./photon.ts";

export type { ImageResizeOptions, ResizedImage } from "./image-resize-core.ts";

export async function resizeImage(
	inputBytes: Uint8Array,
	mimeType: string,
	options?: ImageResizeOptions,
): Promise<ResizedImage | null> {
	if (detectSupportedImageMimeType(inputBytes) !== mimeType) return null;
	const maxBytes = options?.maxBytes ?? DEFAULT_OPTIONS.maxBytes;
	const maxWidth = options?.maxWidth ?? DEFAULT_OPTIONS.maxWidth;
	const maxHeight = options?.maxHeight ?? DEFAULT_OPTIONS.maxHeight;
	if (Math.ceil(inputBytes.byteLength / 3) * 4 < maxBytes) {
		const data = Buffer.from(inputBytes).toString("base64");
		const size = getImageDimensions(data, mimeType);
		if (size && size.widthPx > 0 && size.heightPx > 0) {
			// EXIF orientations 5 through 8 swap the display axes.
			const swap = getExifOrientation(inputBytes) >= 5;
			const width = swap ? size.heightPx : size.widthPx;
			const height = swap ? size.widthPx : size.heightPx;
			if (width <= maxWidth && height <= maxHeight) {
				return { data, mimeType, originalWidth: width, originalHeight: height, width, height, wasResized: false };
			}
		}
	}

	const reply = await runImageHost(inputBytes, mimeType, options);
	if (!reply) return null;
	try {
		const result = JSON.parse(reply) as ResizedImage;
		if (result.data.length >= maxBytes || result.width > maxWidth || result.height > maxHeight) return null;
		return result;
	} catch {
		return null;
	}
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
