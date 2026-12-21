// pi-scriptc adapter for "@silvia-odwyer/photon-node" (tsconfig paths map it here). The real package is
// CommonJS + WASM loaded through fs.readFileSync, and values typed from it are Node-island values for scriptc.
// The worker starts a separate Node process when an image needs Photon. These declarations keep
// the upstream code type-safe without importing the actual WASM module into the native binary.

const UNAVAILABLE = "Photon must be called through the packaged image helper";

export const SamplingFilter = {
	Nearest: 1,
	Triangle: 2,
	CatmullRom: 3,
	Gaussian: 4,
	Lanczos3: 5,
} as const;
export type SamplingFilter = (typeof SamplingFilter)[keyof typeof SamplingFilter];

export class PhotonImage {
	constructor(_rawPixels: Uint8Array, _width: number, _height: number) {
		throw new Error(UNAVAILABLE);
	}

	static new_from_byteslice(_vec: Uint8Array): PhotonImage {
		throw new Error(UNAVAILABLE);
	}

	get_width(): number {
		throw new Error(UNAVAILABLE);
	}

	get_height(): number {
		throw new Error(UNAVAILABLE);
	}

	get_raw_pixels(): Uint8Array {
		throw new Error(UNAVAILABLE);
	}

	get_bytes(): Uint8Array {
		throw new Error(UNAVAILABLE);
	}

	get_bytes_jpeg(_quality: number): Uint8Array {
		throw new Error(UNAVAILABLE);
	}

	free(): void {}
}

export function fliph(_image: PhotonImage): void {
	throw new Error(UNAVAILABLE);
}

export function flipv(_image: PhotonImage): void {
	throw new Error(UNAVAILABLE);
}

export function resize(_image: PhotonImage, _width: number, _height: number, _filter: SamplingFilter): PhotonImage {
	throw new Error(UNAVAILABLE);
}
