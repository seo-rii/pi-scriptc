// expect: diverges JSON.parse(text) as T is a checked cast natively: absent required field, null in an optional field and wrong primitive types throw TypeError (Node passes them through)
// C05 JSON and type assertions: absent legacy fields, null, invalid JSON handling.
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

// A persisted session entry whose older versions lacked fields or stored null.
interface Usage { input: number; output: number; cacheRead?: number }
interface Entry {
	type: "message";
	id: string;
	parentId: string | null;
	usage?: Usage;
	legacyModel?: string;
	tags: string[] | null;
}

const lines = [
	'{"type":"message","id":"a","parentId":null,"tags":["x"],"usage":{"input":1,"output":2,"cacheRead":3}}',
	'{"type":"message","id":"b","parentId":"a","tags":null}',
	'{"type":"message","id":"c","parentId":"b","tags":[],"legacyModel":"old-model","usage":{"input":5,"output":0}}',
	'{"type":"message","id":"d","tags":[],"extra":{"nested":[1,null,true]}}',
	'{"type":"message","id":"e","parentId":"d","tags":[],"usage":null}',
	'{"type":"message","id":"dup","id":"dup2","parentId":null,"tags":[]}',
	'{"type":"message","id":"f","parentId":null,"tags":"not-an-array"}',
	'{"type":"message","id":"g","parentId":7,"tags":[]}',
	'{"type":"other","id":"h","parentId":null,"tags":[]}',
	'{"id":"i","parentId":null,"tags":[],"usage":{"input":"1","output":2}}',
	'{"type":"message","id":"j","parentId":null,"tags":[],"extra":1}',
	'{"type":"message","id":"k","parentId":null,"tags":[],"usage":{"input":"1","output":2}}',
];

function describe(e: Entry): unknown {
	return {
		id: e.id,
		parentIsNull: e.parentId === null,
		parentIsUndefined: e.parentId === undefined,
		parentInObj: "parentId" in e,
		parentOr: e.parentId ?? "root",
		hasUsage: e.usage !== undefined,
		usageNull: (e.usage as Usage | null | undefined) === null,
		cacheRead: e.usage?.cacheRead ?? 0,
		totalTokens: (e.usage?.input ?? 0) + (e.usage?.output ?? 0),
		outputOr: e.usage?.output || -1,
		outputNullish: e.usage?.output ?? -1,
		legacy: e.legacyModel ?? "none",
		legacyIn: "legacyModel" in e,
		tagsLen: e.tags?.length ?? -1,
		keyCount: Object.keys(e).length,
		hasExtra: Object.prototype.hasOwnProperty.call(e, "extra"),
	};
}

function tryParse(text: string): unknown {
	try {
		const v: unknown = JSON.parse(text);
		return { ok: true, type: v === null ? "null" : Array.isArray(v) ? "array" : typeof v, value: v };
	} catch (e) {
		return { ok: false, name: e instanceof Error ? e.name : "?", isSyntaxError: e instanceof SyntaxError };
	}
}

function main(): void {
	// Each line is parsed and asserted on its own, so one failure does not hide the others.
	for (const line of lines) {
		try {
			emit("entry", describe(JSON.parse(line) as Entry));
		} catch (e) {
			emit("entry-error", { line, name: e instanceof Error ? e.name : "?", message: e instanceof Error ? e.message : String(e) });
		}
	}
	// The same lines read as `unknown` and narrowed by hand: no assertion involved.
	for (const line of lines) {
		const raw: unknown = JSON.parse(line);
		const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
		emit("unknown-entry", { id: String(rec.id), parentType: rec.parentId === null ? "null" : typeof rec.parentId, tagsIsArray: Array.isArray(rec.tags), usageType: rec.usage === null ? "null" : typeof rec.usage });
	}

	// round-trip: undefined dropped, null kept, undefined in arrays -> null, NaN/Infinity -> null
	const withUndef: Partial<Entry> & { n?: number } = { id: "x", parentId: null, legacyModel: undefined, n: NaN };
	emit("stringify-undefined", JSON.stringify(withUndef, ["id", "legacyModel", "n", "parentId"]));
	emit("stringify-array", JSON.stringify([undefined, null, Infinity, -0, 1e21, 0.1 + 0.2]));
	emit("stringify-nested", JSON.stringify({ a: [1, { b: null }] }, null, 2));
	emit("stringify-toJSON", JSON.stringify({ when: { toJSON: () => "custom" } }));
	emit("stringify-top", [JSON.stringify(undefined) === undefined, JSON.stringify(null), JSON.stringify("é \n")]);

	// invalid / edge JSON
	const inputs = ["", "{", '{"a":1,}', "[1,2", "undefined", "NaN", "'x'", '{"a":01}', "null", "1e400", '"\\ud800"', " 42 ", '{"__proto__":{"polluted":1}}', "[]", "true"];
	for (const t of inputs) emit("parse", { input: t, result: tryParse(t) });

	// __proto__ from JSON is an own data property, not a prototype change
	const proto = JSON.parse('{"__proto__":{"polluted":1}}') as Record<string, unknown>;
	emit("proto-key", { own: Object.prototype.hasOwnProperty.call(proto, "__proto__"), keys: Object.keys(proto), polluted: ({} as Record<string, unknown>).polluted === undefined });

	// reviver drops and transforms
	const revived = JSON.parse('{"a":1,"b":"drop","c":{"d":2}}', (key, value: unknown) => {
		if (value === "drop") return undefined;
		if (typeof value === "number") return value * 10;
		return value;
	}) as Record<string, unknown>;
	emit("reviver", { revived, hasB: "b" in revived });

	// numbers and big integers
	const big = JSON.parse('{"n":9007199254740993,"f":1.0,"e":-1.5e-7}') as Record<string, number>;
	emit("numbers", { n: String(big.n), f: String(big.f), e: String(big.e), isInt: Number.isInteger(big.f) });
}

main();
