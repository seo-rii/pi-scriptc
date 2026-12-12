// pi-scriptc adapter for "@silvia-odwyer/photon-node" (tsconfig paths map it here). The real package is
// CommonJS + WASM loaded through fs.readFileSync, and values typed from it are Node-island values for scriptc.
// Image processing is outside this build profile: utils/photon.ts (overlay) never loads a module, so nothing here
// runs. This file only restates the members Pi's image code touches, with the package's signatures, so that code
// type-checks and compiles without the package. Every operation throws if it is ever reached.

const UNAVAILABLE = "Image processing (Photon) is not included in the pi-scriptc native build profile";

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
