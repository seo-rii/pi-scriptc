// scriptc 0.5.2 and 0.6.0 refuse an import() whose module is only known at run time: SC1090. This is what a runtime
// loader for separately compiled modules would need. See docs/scriptc-findings.md, section 8.
//   scriptc build test/scriptc-repros/computed-import.ts -o /tmp/repro
const path = process.argv[2]!;
const module = (await import(path)) as { default: () => string };
console.log(module.default());
