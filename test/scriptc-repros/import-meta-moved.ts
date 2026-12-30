// scriptc 0.5.2 and 0.6.0 compile import.meta.url to the location of the source on the build machine. In an executable
// that was moved, files beside it are not found that way.
//   scriptc build test/scriptc-repros/import-meta-moved.ts -o /tmp/elsewhere/repro && /tmp/elsewhere/repro
// It prints the path of data.txt beside this source. The plugin builder replaces import.meta.url in extensions with the
// location of the plugin (src/plugin-host/source.ts).
import { fileURLToPath } from "node:url";
console.log(fileURLToPath(new URL("./data.txt", import.meta.url)));
