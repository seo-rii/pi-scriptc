import type { ThemeSnapshot } from "pi-src/coding-agent/src/pi-scriptc/ext-host-protocol.ts";
import type { Theme } from "pi-src/coding-agent/src/pi-scriptc/plugin-views.ts";

let shown: ThemeSnapshot | undefined;
let styles: Record<string, string> = {};

/** Style `text` as the worker's theme styles a `\0`. */
function apply(token: string, text: string): string {
	const style = styles[token];
	if (style === undefined) throw new Error(`Unknown theme color: ${token}`);
	const at = style.indexOf("\0");
	return style.slice(0, at) + text + style.slice(at + 1);
}

const theme: Theme = {
	get name() {
		return shown?.name;
	},
	fg: apply,
	bg: apply,
	bold: (text) => apply("bold", text),
	italic: (text) => apply("italic", text),
	underline: (text) => apply("underline", text),
	inverse: (text) => apply("inverse", text),
	strikethrough: (text) => apply("strikethrough", text),
};

/** ctx.ui.theme: the worker's theme, by the escape sequences it sent. */
export function sentTheme(snapshot: ThemeSnapshot | undefined): Theme {
	if (snapshot !== shown) {
		shown = snapshot;
		styles = snapshot?.styles ?? {};
	}
	return theme;
}
