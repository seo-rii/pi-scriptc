// pi-scriptc adapter for "chalk" (tsconfig paths map it here). chalk builds its style chain by mutating function
// prototypes, which scriptc can only run as a Node island. Pi calls ten styles as plain functions
// (chalk.red(text), const color = chalk.yellow), never chained, so this module provides exactly those, with chalk
// 6.0.0's escaping (re-open after nested closes, close/re-open around line breaks) and its stdout colour-level
// detection (vendor/supports-color) so output matches byte for byte.
import os from "node:os";
import process from "node:process";
import tty from "node:tty";

function hasFlag(flag: string, argv: string[] = process.argv): boolean {
	const prefix = flag.startsWith("-") ? "" : flag.length === 1 ? "-" : "--";
	const position = argv.indexOf(prefix + flag);
	const terminatorPosition = argv.indexOf("--");
	return position !== -1 && (terminatorPosition === -1 || position < terminatorPosition);
}

function hasNumericForceColor(): boolean {
	const value = process.env.FORCE_COLOR;
	return value !== undefined && /^\d+$/.test(value);
}

function envForceColor(): number | undefined {
	const value = process.env.FORCE_COLOR;
	if (value === undefined) return undefined;
	if (value === "false") return 0;
	if (value === "true" || value.length === 0) return 1;
	if (!hasNumericForceColor()) return undefined;
	return Math.min(Number.parseInt(value, 10), 3);
}

function detectStdoutLevel(): number {
	const env = process.env;
	let flagForceColor: number | undefined;
	if (hasFlag("no-color") || hasFlag("no-colors") || hasFlag("color=false") || hasFlag("color=never")) {
		flagForceColor = 0;
	} else if (hasFlag("color") || hasFlag("colors") || hasFlag("color=true") || hasFlag("color=always")) {
		flagForceColor = 1;
	}
	const noFlagForceColor = envForceColor();
	if (noFlagForceColor !== undefined) flagForceColor = noFlagForceColor;
	const forceColor = flagForceColor;
	if (forceColor === 0) return 0;
	if (hasFlag("color=16m") || hasFlag("color=full") || hasFlag("color=truecolor")) return 3;
	if (hasFlag("color=256")) return 2;
	if (forceColor !== undefined && hasNumericForceColor()) return forceColor;
	if (env.TF_BUILD !== undefined && env.AGENT_NAME !== undefined) return 1;
	if (!tty.isatty(1) && forceColor === undefined) return 0;
	const min = forceColor ?? 0;
	if (env.TERM === "dumb") return min;
	if (process.platform === "win32") {
		const osRelease = os.release().split(".");
		if (Number(osRelease[0]) >= 10 && Number(osRelease[2]) >= 10_586) {
			return Number(osRelease[2]) >= 14_931 ? 3 : 2;
		}
		return 1;
	}
	if (env.CI !== undefined) {
		if (env.GITHUB_ACTIONS !== undefined || env.GITEA_ACTIONS !== undefined || env.CIRCLECI !== undefined) return 3;
		if (
			env.TRAVIS !== undefined ||
			env.APPVEYOR !== undefined ||
			env.GITLAB_CI !== undefined ||
			env.BUILDKITE !== undefined ||
			env.DRONE !== undefined ||
			env.CI_NAME === "codeship"
		) {
			return 1;
		}
		return min;
	}
	const teamCity = env.TEAMCITY_VERSION;
	if (teamCity !== undefined) return /^(?:9\.0*[1-9]\d*\.|\d{2,}\.)/.test(teamCity) ? 1 : 0;
	if (env.COLORTERM === "truecolor") return 3;
	if (env.TERM === "xterm-kitty" || env.TERM === "xterm-ghostty" || env.TERM === "wezterm") return 3;
	const termProgram = env.TERM_PROGRAM;
	if (termProgram !== undefined) {
		const version = Number.parseInt((env.TERM_PROGRAM_VERSION || "").split(".", 1)[0], 10);
		if (termProgram === "iTerm.app") return version >= 3 ? 3 : 2;
		if (termProgram === "Apple_Terminal") return 2;
	}
	const term = env.TERM ?? "";
	if (/-256(?:color)?$/i.test(term)) return 2;
	if (/^screen|^xterm|^vt100|^vt220|^rxvt|color|ansi|cygwin|linux/i.test(term)) return 1;
	if (env.COLORTERM !== undefined) return 1;
	return min;
}

function stringReplaceAll(text: string, substring: string, postfix: string): string {
	let index = text.indexOf(substring);
	if (index === -1) return text;
	const substringLength = substring.length;
	let endIndex = 0;
	let result = "";
	do {
		result += text.slice(endIndex, index) + substring + postfix;
		endIndex = index + substringLength;
		index = text.indexOf(substring, endIndex);
	} while (index !== -1);
	return result + text.slice(endIndex);
}

function stringEncaseCRLFWithFirstIndex(text: string, prefix: string, postfix: string, firstIndex: number): string {
	let index = firstIndex;
	let endIndex = 0;
	let result = "";
	do {
		const gotCR = text[index - 1] === "\r";
		result += text.slice(endIndex, gotCR ? index - 1 : index) + prefix + (gotCR ? "\r\n" : "\n") + postfix;
		endIndex = index + 1;
		index = text.indexOf("\n", endIndex);
	} while (index !== -1);
	return result + text.slice(endIndex);
}

export type ChalkStyle = (...text: unknown[]) => string;

function style(state: { level: number }, openCode: number, closeCode: number): ChalkStyle {
	const open = `\u001B[${openCode}m`;
	const close = `\u001B[${closeCode}m`;
	return (...text: unknown[]): string => {
		let value = text.length === 1 ? `${text[0]}` : text.map((part) => `${part}`).join(" ");
		if (state.level <= 0 || !value) return value;
		if (value.includes("\u001B")) value = stringReplaceAll(value, close, open);
		const lfIndex = value.indexOf("\n");
		if (lfIndex !== -1) value = stringEncaseCRLFWithFirstIndex(value, close, open, lfIndex);
		return open + value + close;
	};
}

export interface ChalkLite {
	bold: ChalkStyle;
	dim: ChalkStyle;
	italic: ChalkStyle;
	underline: ChalkStyle;
	inverse: ChalkStyle;
	strikethrough: ChalkStyle;
	red: ChalkStyle;
	green: ChalkStyle;
	yellow: ChalkStyle;
	cyan: ChalkStyle;
}

const state = { level: detectStdoutLevel() };

// Pi never reads or sets chalk.level, so the detected level is fixed at load.
const chalk: ChalkLite = {
	bold: style(state, 1, 22),
	dim: style(state, 2, 22),
	italic: style(state, 3, 23),
	underline: style(state, 4, 24),
	inverse: style(state, 7, 27),
	strikethrough: style(state, 9, 29),
	red: style(state, 31, 39),
	green: style(state, 32, 39),
	yellow: style(state, 33, 39),
	cyan: style(state, 36, 39),
};

export default chalk;
