// pi-scriptc: line events from a child process's stdout, for the grep and find tools (patch 0011). They used
// readline.createInterface({ input: child.stdout }), which scriptc cannot lower for a child stream. This keeps
// the part of readline's contract those tools rely on: UTF-8 decoding across chunk boundaries, a line ends at
// "\n", "\r\n" or a lone "\r" (readline's default; a "\r\n" split across chunks counts once), the unterminated
// rest is emitted at end of stream, and close() stops further 'line' events.
import type { Readable } from "node:stream";

export type LineListener = (line: string) => void;

export class StreamLineReader {
	private buffer = "";
	private sawCarriageReturn = false;
	private closed = false;
	private readonly listeners: LineListener[] = [];

	constructor(stream: Readable | null) {
		if (!stream) return;
		stream.setEncoding("utf8");
		stream.on("data", (chunk: string) => {
			this.push(chunk);
		});
		stream.on("end", () => {
			this.finish();
		});
	}

	on(event: "line", listener: LineListener): StreamLineReader {
		if (event === "line") this.listeners.push(listener);
		return this;
	}

	close(): void {
		this.closed = true;
		this.listeners.length = 0;
	}

	private emit(line: string): void {
		if (this.closed) return;
		for (const listener of [...this.listeners]) {
			listener(line);
			if (this.closed) return;
		}
	}

	private push(chunk: string): void {
		if (this.closed) return;
		let text = chunk;
		// The "\n" of a "\r\n" that straddles two chunks: the line already ended at the "\r".
		if (this.sawCarriageReturn && text.startsWith("\n")) text = text.slice(1);
		this.sawCarriageReturn = false;
		let start = 0;
		for (let i = 0; i < text.length; i++) {
			const char = text[i];
			if (char !== "\n" && char !== "\r") continue;
			this.emit(this.buffer + text.slice(start, i));
			this.buffer = "";
			if (this.closed) return;
			if (char === "\r") {
				if (i + 1 < text.length) {
					if (text[i + 1] === "\n") i++;
				} else {
					this.sawCarriageReturn = true;
				}
			}
			start = i + 1;
		}
		this.buffer += text.slice(start);
	}

	private finish(): void {
		if (this.buffer.length > 0) {
			const rest = this.buffer;
			this.buffer = "";
			this.emit(rest);
		}
	}
}

export function createLineReader(stream: Readable | null): StreamLineReader {
	return new StreamLineReader(stream);
}
