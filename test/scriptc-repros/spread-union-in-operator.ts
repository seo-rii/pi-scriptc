// scriptc 0.5.2 runtime divergence: `{ ...base, ...over } as U`, where U is a union of record types without a literal
// discriminant and `over` carries a field of another arm. The field survives in JSON.stringify natively, but
// `"z" in value` is false natively and true in Node.
//   scriptc build test/scriptc-repros/spread-union-in-operator.ts -o /tmp/repro && /tmp/repro
// Node prints `... 5` on the second line; native prints `... noz`. Seen while porting provider-composer.ts (patch 0019);
// A grep of the staged sources found no `in` check on compat objects.
interface A { x?: boolean; y?: string }
interface B { x?: boolean; z?: number }
interface P { x?: boolean; y?: string; z?: number; w?: string }
type U = A | B;
function merge(base: U | undefined, over: U | P | undefined): U | undefined {
	if (!over) return base;
	const merged = { ...base, ...over } as NonNullable<U>;
	return merged;
}
function parse(s: string): P | undefined {
	return s ? (JSON.parse(s) as P) : undefined;
}
const p = parse(process.argv[2] ?? '{"x":true,"w":"k"}');
const r = merge(undefined, p);
console.log(JSON.stringify(r));
const r2 = merge(r, parse('{"z":5,"y":"q"}'));
console.log(JSON.stringify(r2), r2 && "z" in r2 ? r2.z : "noz");
