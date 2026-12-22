// scriptc assigns one payload type per EventEmitter event across the entire
// program. Reserve "data" for network byte streams and give decoded keys
// their own channel. The Node extension host keeps the public "data" event.
import type { getNativePlatformHelper as loadHelper, NativeClipboard } from "../native-platform.ts";

export type { NativeClipboard } from "../native-platform.ts";
export const TERMINAL_KEY_EVENT = "tuiKey";

// Pi probes optional Node addons for clipboard and modifier state. A compiled
// worker has no .node loader. Use the terminal protocols and Pi's fallbacks.
export function getNativePlatformHelper(): ReturnType<typeof loadHelper> {
	return undefined;
}

export function getNativeClipboard(): NativeClipboard | undefined {
	return undefined;
}
