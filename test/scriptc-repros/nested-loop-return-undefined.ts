// scriptc 0.5.2 miscompile: a function declared `string | undefined` that returns a string from inside a NESTED loop
// and `undefined` after it throws natively when it reaches the final `return undefined`:
//   Uncaught TypeError: undefined is not representable in the target union (a value narrowed or asserted past it still held it)
// In a bigger program the same shape surfaced at compile time instead, at callers that combine two such results with
// `||`: SC2003 "union conversion has no unambiguous layout mapping: expected 'string | undefined', got 'number | string'".
// A single loop works. Node prints `none x.b`.
//   scriptc build test/scriptc-repros/nested-loop-return-undefined.ts -o /tmp/repro && /tmp/repro
// Found while porting cross-spawn's which.sync (cross-spawn-lite returns "" for "not found" instead).
function find(items: string[], exts: string[]): string | undefined {
	for (let i = 0; i < items.length; i++) {
		for (let j = 0; j < exts.length; j++) {
			const cur = items[i] + exts[j];
			if (cur === "x.b") return cur;
		}
	}
	return undefined;
}
console.log(find(["a"], [".a"]) ?? "none", find(["a", "x"], [".a", ".b"]) ?? "none");
