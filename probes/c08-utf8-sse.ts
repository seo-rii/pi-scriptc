// expect: diverges Pi parseToolCallArguments("[1]") error text: native checked cast in parseJsonWithRepair<T> reports "expected null | object at $, got array"
// C08 UTF-8 and SSE boundaries: multibyte characters split across chunks (TextDecoder stream:true), Pi's own
// SseDecoder fed at every split point, partial JSON through Pi's parseStreamingJson, last chunk without newline.
import { parseStreamingJson, parseToolCallArguments } from "@earendil-works/pi-ai/utils/json-parse";
import { type ServerSentEvent, SseDecoder } from "@earendil-works/pi-ai/utils/sse";

function canon(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map((x) => canon(x)).join(",")}]`;
	if (v !== null && typeof v === "object") {
		const rec = v as Record<string, unknown>;
		const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(rec[k])}`).join(",")}}`;
	}
	if (v === undefined) return '"<undefined>"';
	return JSON.stringify(v);
}
function emit(step: string, data: unknown): void {
	console.log(`{"step":${JSON.stringify(step)},"data":${canon(data)}}`);
}

const encoder = new TextEncoder();
const sample = "aé한😀z"; // 1 + 2 + 3 + 4 + 1 bytes

function decodeSplit(bytes: Uint8Array, cut: number): string {
	const d = new TextDecoder();
	return d.decode(bytes.subarray(0, cut), { stream: true }) + d.decode(bytes.subarray(cut), { stream: true }) + d.decode();
}

function sseEvents(chunks: Uint8Array[]): ServerSentEvent[] {
	const dec = new SseDecoder();
	const out: ServerSentEvent[] = [];
	for (const c of chunks) out.push(...dec.push(c));
	out.push(...dec.end());
	return out;
}
function shape(events: ServerSentEvent[]): unknown {
	return events.map((e) => ({ event: e.event, data: e.data }));
}

async function main(): Promise<void> {
	// 1. every split point of a mixed-width string
	const bytes = encoder.encode(sample);
	const splits: string[] = [];
	for (let cut = 0; cut <= bytes.length; cut++) splits.push(decodeSplit(bytes, cut) === sample ? "ok" : `bad@${cut}`);
	emit("split-points", { len: bytes.length, splits });

	// 2. one byte per chunk; without stream:true each chunk decodes on its own
	const perByte = new TextDecoder();
	let streamed = "";
	for (const b of bytes) streamed += perByte.decode(new Uint8Array([b]), { stream: true });
	streamed += perByte.decode();
	let naive = "";
	for (const b of bytes) naive += new TextDecoder().decode(new Uint8Array([b]));
	emit("per-byte", { streamed, naiveCodes: Array.from(naive).map((c) => c.codePointAt(0) ?? -1) });

	// 3. truncated tail flushed at end, invalid bytes, fatal mode, BOM
	const tail = new TextDecoder();
	const partial = tail.decode(bytes.subarray(0, 8), { stream: true });
	const flushed = tail.decode();
	let fatal = "none";
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([0x61, 0xff, 0x62]));
		fatal = "no-throw";
	} catch (e) {
		fatal = e instanceof TypeError ? "TypeError" : e instanceof Error ? e.name : "?";
	}
	const lossy = new TextDecoder().decode(new Uint8Array([0x61, 0xff, 0xc3, 0x62]));
	const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
	emit("edge", {
		partial,
		flushedCodes: Array.from(flushed).map((c) => c.codePointAt(0) ?? -1),
		fatal,
		lossyCodes: Array.from(lossy).map((c) => c.codePointAt(0) ?? -1),
		bomDefault: new TextDecoder().decode(bom).length,
		bomKept: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bom).length,
		encodeLoneSurrogate: Array.from(encoder.encode("\ud800")),
	});

	// 4. Pi's SseDecoder: same stream split at every byte gives the same events
	const stream = 'event: delta\r\ndata: {"t":"한"}\r\n\r\n: comment\ndata: line1\ndata: line2\n\ndata: {"t":"😀"}\rdata: x\r\rdata: last-no-newline';
	const sseBytes = encoder.encode(stream);
	const whole = shape(sseEvents([sseBytes]));
	const mismatches: number[] = [];
	for (let cut = 0; cut <= sseBytes.length; cut++) {
		const parts = shape(sseEvents([sseBytes.subarray(0, cut), sseBytes.subarray(cut)]));
		if (canon(parts) !== canon(whole)) mismatches.push(cut);
	}
	const oneByte = shape(sseEvents(Array.from(sseBytes).map((b) => new Uint8Array([b]))));
	emit("sse", { whole, mismatches, oneByteSame: canon(oneByte) === canon(whole) });

	// 5. streamed tool-call arguments: prefixes parsed as partial JSON
	const args = '{"path":"src/한.ts","edits":[{"old":"a\\"b","new":"😀"}],"n":12.5,"ok":true}';
	const prefixes: unknown[] = [];
	for (const n of [0, 1, 9, 15, 22, 30, 41, 52, 60, args.length]) prefixes.push({ n, value: parseStreamingJson(args.slice(0, n)) });
	emit("partial-json", prefixes);
	emit("tool-args", {
		ok: parseToolCallArguments(args).arguments,
		empty: parseToolCallArguments("  ").arguments,
		rawNewline: parseToolCallArguments('{"text":"a\nb"}').arguments,
		badEscape: parseToolCallArguments('{"p":"C:\\dir"}').arguments,
		notObject: parseToolCallArguments("[1]").argumentsError !== undefined,
		truncated: parseToolCallArguments('{"a":').argumentsError !== undefined,
	});
	// The text of a JSON.parse failure reaches the model through argumentsError; compare its first line.
	const firstLine = (s: string | undefined): string => (s ?? "").split("\n")[0];
	emit("tool-args-error-text", {
		notObject: firstLine(parseToolCallArguments("[1]").argumentsError),
		truncated: firstLine(parseToolCallArguments('{"a":').argumentsError),
		garbage: firstLine(parseToolCallArguments("{oops}").argumentsError),
	});

	// 6. web stream with TextDecoderStream, chunks split inside a character, no trailing newline
	const chunks = [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6)];
	const rs = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const c of chunks) controller.enqueue(c);
			controller.close();
		},
	});
	const reader = rs.pipeThrough(new TextDecoderStream()).getReader();
	const pieces: string[] = [];
	for (;;) {
		const r = await reader.read();
		if (r.done) break;
		pieces.push(r.value);
	}
	emit("decoder-stream", { joined: pieces.join("") === sample, pieceCount: pieces.length });
}

main().catch((e) => emit("fatal", e instanceof Error ? `${e.name}:${e.message}` : String(e)));
