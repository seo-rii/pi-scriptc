import type { Theme } from "pi-src/coding-agent/src/pi-scriptc/plugin-views.ts";

/** Styles that leave the text as it is: this process draws nothing, and the worker styles the text it receives. */
export const plainTheme: Theme = {
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
	italic: (text) => text,
	underline: (text) => text,
	inverse: (text) => text,
	strikethrough: (text) => text,
};
