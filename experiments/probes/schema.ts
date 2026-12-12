import { compile } from "@earendil-works/pi-schema";
const schema = { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] };
const v = compile(schema, { coerce: true });
const r = v.parse({ a: "1", b: 2 });
console.log(JSON.stringify(r));
const r2 = v.parse({ a: "x" });
console.log(JSON.stringify(r2));
