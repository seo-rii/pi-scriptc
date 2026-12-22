import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeConsoleInput } from "../overlays/pi/packages/tui/src/pi-scriptc/windows-input.ts";

// Byte layout of KEY_EVENT_RECORD after pi_read_keys packs a batch.
function record(code, key = 0, state = 0, repeat = 1) {
	return [code & 255, code >> 8, key, state, repeat & 255, repeat >> 8];
}

function decode(...records) {
	const data = new Uint8Array(records.flat());
	return decodeConsoleInput(data, data.length, "");
}

test("Windows preserves Korean text, AltGr, pasted newlines and split surrogate pairs", () => {
	const first = decode(record(0xd55c), record(0xae00), record(64, 81, 9), record(10, 13, 8), record(0xd83d));
	assert.deepEqual(first, { text: "한글@\n", pending: "\ud83d", resize: false });
	const tail = new Uint8Array([...record(0xde00), ...record(13, 13)]);
	assert.deepEqual(decodeConsoleInput(tail, tail.length, first.pending), { text: "😀\r", pending: "", resize: false });
});

test("Windows handles control keys even when the console reports only the virtual key", () => {
	const keys = decode(
		record(0, 27), record(0, 68, 8), record(3, 67, 8), record(0, 8),
		record(0, 9, 16), record(0, 13, 16), record(0, 13, 2), record(0, 16, 16),
	);
	assert.equal(keys.text, "\x1b\x04\x03\x7f\x1b[Z\x1b[13;2u\x1b[13;3u");
});

test("Windows maps navigation, repeats and resize without reading stale events", () => {
	const data = new Uint8Array([
		...record(0, 37, 8), ...record(0, 46), ...record(0, 38, 0, 2), ...record(0, 0, 255),
		...record(120, 88, 0, 257), ...record(13, 13),
	]);
	assert.deepEqual(decodeConsoleInput(data, data.length - 6, ""), {
		text: "\x1b[1;5D\x1b[3~\x1b[A\x1b[A" + "x".repeat(257), pending: "", resize: true,
	});
});
