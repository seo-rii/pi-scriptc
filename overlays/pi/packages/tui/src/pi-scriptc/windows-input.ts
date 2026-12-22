// The Windows build binds this declaration to pi_read_keys using scriptc FFI.
declare function piReadKeys(out: Uint8Array): number;

function sequence(code: number, vk: number, state: number): string {
	const shift = (state & 16) !== 0;
	const ctrl = (state & 12) !== 0;
	const alt = (state & 3) !== 0;
	const modifier = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
	// Some consoles report only the virtual key for Escape (UnicodeChar is zero).
	if (vk === 27) return alt ? "\x1b\x1b" : "\x1b";
	if (vk === 9) return shift ? "\x1b[Z" : "\t";
	if (code === 10) return "\n";
	if (vk === 13) return modifier === 1 ? "\r" : "\x1b[13;" + modifier + "u";
	if (vk === 8) return (alt ? "\x1b" : "") + (ctrl ? "\x08" : "\x7f");
	// AltGr produces a printable character with both Control and Alt set.
	if (code) return (alt && !ctrl ? "\x1b" : "") + String.fromCharCode(code);
	if (ctrl && !alt && vk >= 65 && vk <= 90) return String.fromCharCode(vk - 64);
	// End, Home, Left, Up, Right, Down.
	if (vk >= 35 && vk <= 40) return "\x1b[" + (modifier === 1 ? "" : "1;" + modifier) + "FHDACB"[vk - 35];
	const key = vk === 45 ? 2 : vk === 46 ? 3 : vk === 33 ? 5 : vk === 34 ? 6 :
		vk >= 112 && vk <= 123 ? [11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 23, 24][vk - 112] : undefined;
	if (key) return "\x1b[" + key + (modifier === 1 ? "" : ";" + modifier) + "~";
	return "";
}

// Each record from pi_read_keys contains a UTF-16 code unit, a virtual key,
// modifier bits and a repeat count. Carry a split surrogate into the next read.
export function decodeConsoleInput(buffer: Uint8Array, length: number, previous: string) {
	let text = previous;
	let resize = false;
	for (let i = 0; i < length; i += 6) {
		const state = buffer[i + 3]!;
		if (state === 255) {
			resize = true;
			continue;
		}
		const code = buffer[i]! + 256 * buffer[i + 1]!;
		const repeats = buffer[i + 4]! + 256 * buffer[i + 5]!;
		text += sequence(code, buffer[i + 2]!, state).repeat(repeats || 1);
	}
	const last = text.charCodeAt(text.length - 1);
	const split = last >= 0xd800 && last <= 0xdbff;
	const pending = split ? text.slice(-1) : "";
	if (split) text = text.slice(0, -1);
	return { text, resize, pending };
}

export function startConsoleInput(
	onData: (s: string) => void,
	onResize: () => void,
	onDisconnect: () => void,
): (() => void) | undefined {
	if (process.env.PI_SCRIPTC_WINDOWS_CONSOLE !== "1" || process.platform !== "win32" ||
		process.env.PI_SCRIPTC_NATIVE !== "1") return undefined;
	if (piReadKeys(new Uint8Array(0)) < 0) return undefined;
	const buffer = new Uint8Array(128 * 6);
	let pending = "";
	const timer = setInterval(() => {
		// One batch per tick bounds input work so rendering can make progress.
		const n = piReadKeys(buffer);
		if (n < 0) {
			clearInterval(timer);
			onDisconnect();
			return;
		}
		if (n === 0) return;
		const batch = decodeConsoleInput(buffer, n, pending);
		pending = batch.pending;
		if (batch.resize) onResize();
		if (batch.text) onData(batch.text);
	}, 16);
	return () => clearInterval(timer);
}
