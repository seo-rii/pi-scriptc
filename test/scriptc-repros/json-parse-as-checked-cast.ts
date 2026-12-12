// scriptc 0.5.2: `JSON.parse(text) as T` is a checked conversion in a native build. When the parsed value does not
// match T it throws `TypeError: expected <type> at $.<path>, got <type>`; under Node the assertion is erased and the
// value passes through unchanged. Seen with an absent required field, null in a `?:` field, a wrong primitive and an
// array where an object is declared. (A wrong string literal, "other" for "message", was not rejected.)
//   scriptc build test/scriptc-repros/json-parse-as-checked-cast.ts -o /tmp/repro && /tmp/repro
// Node prints four "ok" lines; native prints four "TypeError" lines.
// Found by probes/c05-json-assertions.ts; probes/c08-utf8-sse.ts shows it inside Pi's parseToolCallArguments
// (`parseJsonWithRepair<T>`), where "[1]" yields "expected null | object at $, got array" instead of Pi's own
// "Tool arguments must be a JSON object".
interface Entry { id: string; parentId: string | null; usage?: { input: number } }
for (const text of ['{"id":"a"}', '{"id":"b","parentId":null,"usage":null}', '{"id":"c","parentId":7}', "[1]"]) {
	try {
		const e = JSON.parse(text) as Entry;
		console.log("ok", String(e.id));
	} catch (err) {
		console.log(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
	}
}
