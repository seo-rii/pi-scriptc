/// <reference path="../../probes/webassembly-globals.d.ts" />
// scriptc 0.5.2: WebAssembly.Memory objects have no grow() in a native build (typeof grow === "undefined", calling
// it throws "TypeError: mem.grow is not a function"). Under Node it prints "function 1 131072".
//   scriptc build test/scriptc-repros/wasm-memory-grow-missing.ts -o /tmp/repro && /tmp/repro
// Found by probes/c11b-wasm.ts (an exported memory of an instantiated module behaves the same).
// The reference above only gives tsc the WebAssembly types (lib ES2024 + @types/node have none). With it scriptc
// warns SC6104 (Memory held as a checked-dynamic value); probes/c11b-wasm.ts has no reference, builds without that
// warning, and shows the same missing grow().
const mem = new WebAssembly.Memory({ initial: 1, maximum: 4 });
console.log(typeof mem.grow, mem.grow(1), mem.buffer.byteLength);
