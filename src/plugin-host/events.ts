import { isRecord } from "pi-src/coding-agent/src/pi-scriptc/ext-host-protocol.ts";

function same(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Apply what a handler changed (`before` to `after`) to the event as it came over the wire (`raw`). The typed copy the
 * handler worked on lacks the members its declared type does not name, and sending it back would delete them.
 */
export function mergeEventChange(raw: unknown, before: unknown, after: unknown): unknown {
	if (!isRecord(raw) || !isRecord(before) || !isRecord(after)) return after;
	const merged: Record<string, unknown> = {};
	for (const key of Object.keys(raw)) {
		if (after[key] === undefined && before[key] !== undefined) continue;
		merged[key] = raw[key];
	}
	for (const key of Object.keys(after)) {
		if (same(before[key], after[key])) continue;
		merged[key] = mergeEventChange(raw[key], before[key], after[key]);
	}
	return merged;
}
