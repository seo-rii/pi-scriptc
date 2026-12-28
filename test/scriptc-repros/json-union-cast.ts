// scriptc 0.5.2 and 0.6.0 refuse a cast from a recursive JSON union to a record: SC2003, "union conversion has no
// unambiguous layout mapping". The same cast from `unknown` compiles and is checked at run time. Extensions read tool
// details and session entries this way.
//   scriptc build test/scriptc-repros/json-union-cast.ts -o /tmp/repro && /tmp/repro      Node prints 1.
// scripts/plugin-analysis.mjs passes such values through a function that returns `unknown`.
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
interface Details { todos: { id: number; text: string }[] }
const stored: { details?: JsonValue } = JSON.parse('{"details":{"todos":[{"id":1,"text":"a"}]}}');
const details = stored.details as Details | undefined;
console.log(details?.todos.length);
