// pi-scriptc native profile: "pi-scriptc-tui-terminal" without StdinBuffer and ProcessTerminal.
//
// The headless worker (print, json, rpc) never creates an interactive terminal. Leaving the real classes out
// matters natively: StdinBuffer is an EventEmitter whose "data" event carries a string, and scriptc requires one
// argument tuple per event name across the whole program, so its mere presence conflicts with the Uint8Array
// "data" events of streams (docs/scriptc-findings.md). The stand-ins keep the types, and throw if constructed.
import type { ProgramStatus } from "../program-status.ts";
import type { Terminal } from "../terminal.ts";

export type { StdinBufferEventMap, StdinBufferOptions } from "../stdin-buffer.ts";
export type { Terminal } from "../terminal.ts";

const UNAVAILABLE = "The interactive terminal is not part of the pi-scriptc native profile";

export function isAppleTerminalSession(): boolean {
	return process.platform === "darwin" && process.env.TERM_PROGRAM === "Apple_Terminal";
}

export class StdinBuffer {
	constructor() {
		throw new Error(`${UNAVAILABLE} (StdinBuffer)`);
	}
}

export class ProcessTerminal implements Terminal {
	constructor() {
		throw new Error(`${UNAVAILABLE} (ProcessTerminal)`);
	}
	start(_onInput: (data: string) => void, _onResize: () => void): void {
		throw new Error(UNAVAILABLE);
	}
	stop(): void {
		throw new Error(UNAVAILABLE);
	}
	drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {
		return Promise.reject(new Error(UNAVAILABLE));
	}
	write(_data: string): void {
		throw new Error(UNAVAILABLE);
	}
	get columns(): number {
		return 80;
	}
	get rows(): number {
		return 24;
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(_lines: number): void {
		throw new Error(UNAVAILABLE);
	}
	hideCursor(): void {
		throw new Error(UNAVAILABLE);
	}
	showCursor(): void {
		throw new Error(UNAVAILABLE);
	}
	clearLine(): void {
		throw new Error(UNAVAILABLE);
	}
	clearFromCursor(): void {
		throw new Error(UNAVAILABLE);
	}
	clearScreen(): void {
		throw new Error(UNAVAILABLE);
	}
	setTitle(_title: string): void {
		throw new Error(UNAVAILABLE);
	}
	setProgress(_active: boolean): void {
		throw new Error(UNAVAILABLE);
	}
	setProgramStatus(_status: ProgramStatus): void {
		throw new Error(UNAVAILABLE);
	}
}
