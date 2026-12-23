// pi-native entry point (scriptc build src/worker/cli.ts). See main.ts.
// package-dir.ts must stay the first import: it sets PI_PACKAGE_DIR before Pi's config module reads package.json.
import "./package-dir.ts";
import { main } from "./main.ts";
import { terminalUI } from "./terminal.ts";
import { STATIC_EXTENSIONS } from "../../extensions/registry.ts";

void main(process.argv.slice(2), STATIC_EXTENSIONS, false, terminalUI);
