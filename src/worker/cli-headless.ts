// pi-native entry point of the variants without a terminal (scripts/variants.mjs). The same as cli.ts otherwise.
import "./package-dir.ts";
import { main } from "./main.ts";
import { STATIC_EXTENSIONS } from "../../extensions/registry.ts";

void main(process.argv.slice(2), STATIC_EXTENSIONS, false);
