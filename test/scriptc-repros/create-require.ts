// scriptc 0.5.2 and 0.6.0 have no module.createRequire: SC2020. Upstream PR #2629 discusses a loader for it.
//   scriptc build test/scriptc-repros/create-require.ts -o /tmp/repro                     Node prints "function".
// Seen in Pi's example extension doom-overlay.
import { createRequire } from "node:module";
const load = createRequire(process.cwd() + "/index.js");
console.log(typeof load);
