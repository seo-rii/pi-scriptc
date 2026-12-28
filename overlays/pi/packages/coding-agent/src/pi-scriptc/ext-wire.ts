/**
 * Wire normalization for the dynamic extension host (src/ext-host/host.ts) and its native bridge (ext-sidecar.ts).
 *
 * In-process, Pi calls an untyped (JS) extension's functions directly and tolerates loose values: a handler that
 * returns `true`, a result member set to null, a tool result without `content` (agent-loop normalizes
 * `content ?? []`), a command completion without a label. Across the sidecar these values arrive as JSON and the
 * native build checks every cast against the declared type, so the same values would throw there (Node never checks
 * a cast). The host therefore sends values already in the shape Pi's types declare, choosing the reading Pi itself
 * gives the loose value, and the native side runs the same functions again on what it receives, because the wire is
 * input it does not control.
 *
 * Every function takes JSON (the output of JSON.parse or the host's toJson) and builds a new value member by member;
 * none of them casts a whole object.
 */

import { isRecord } from "./ext-host-protocol.ts";

/**
 * Handler results: for every event but before_provider_request (whose result is the replacement payload, any value),
 * Pi reads the result's members (`result.block`, `result.messages`, `msg.content ?? []`). A value that is not an
 * object has no members, so it reads as no result; a member that is null reads as absent (Pi tests `??`, `== null` or
 * truthiness on them).
 */
export function normalizeHandlerValue(event: string, value: unknown): unknown {
	if (value === undefined || value === null) return null;
	if (event === "before_provider_request") return value;
	if (!isRecord(value)) return null;
	return withoutNullMembers(value);
}

/** The members of a compaction's `preparation.fileOps`, which are Sets in Pi and arrays on the wire. */
function mapFileOps(event: string, value: unknown, map: (member: unknown) => unknown): unknown {
	if (event !== "session_before_compact" || !isRecord(value)) return value;
	const preparation = value.preparation;
	if (!isRecord(preparation) || !isRecord(preparation.fileOps)) return value;
	const fileOps: Record<string, unknown> = {};
	for (const key of Object.keys(preparation.fileOps)) fileOps[key] = map(preparation.fileOps[key]);
	const mapped: Record<string, unknown> = {};
	for (const key of Object.keys(preparation)) mapped[key] = key === "fileOps" ? fileOps : preparation[key];
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(value)) out[key] = key === "preparation" ? mapped : value[key];
	return out;
}

/** An event as it is sent. Everything but the Sets of a compaction already has a JSON form. */
export function eventToWire(event: string, value: unknown): unknown {
	return mapFileOps(event, value, (member) => (member instanceof Set ? Array.from(member) : member));
}

/** The event `eventToWire` was given. */
export function eventFromWire(event: string, value: unknown): unknown {
	return mapFileOps(event, value, (member) => {
		if (!Array.isArray(member)) return member;
		const paths = new Set<string>();
		for (const path of member) if (typeof path === "string") paths.add(path);
		return paths;
	});
}

/** A copy of a record without its null or undefined members. */
export function withoutNullMembers(value: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(value)) {
		const member = value[key];
		if (member !== null && member !== undefined) out[key] = member;
	}
	return out;
}

/**
 * Tool results and partial updates: `content` is always an array (upstream agent-loop gives an untyped tool's missing
 * content `[]`), other null members are left out.
 */
export function normalizeToolResult(value: unknown): Record<string, unknown> {
	const record = isRecord(value) ? value : {};
	const out: Record<string, unknown> = { content: Array.isArray(record.content) ? record.content : [] };
	for (const key of Object.keys(record)) {
		if (key === "content") continue;
		const member = record[key];
		if (member !== null && member !== undefined) out[key] = member;
	}
	return out;
}

export interface WireCompletion {
	value: string;
	label: string;
	description?: string;
}

/** Command argument completions: items need a string value; a missing label shows the value, as the editor does. */
export function normalizeCompletions(value: unknown): WireCompletion[] | null {
	if (!Array.isArray(value)) return null;
	const items: WireCompletion[] = [];
	for (const item of value) {
		if (!isRecord(item) || typeof item.value !== "string") continue;
		const completion: WireCompletion = {
			value: item.value,
			label: typeof item.label === "string" ? item.label : item.value,
		};
		if (typeof item.description === "string") completion.description = item.description;
		items.push(completion);
	}
	return items;
}

/** A string member, or the fallback when it is missing or not a string. */
export function stringOr(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}
