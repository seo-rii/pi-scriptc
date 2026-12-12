// pi-native entry point (scriptc build src/worker/cli.ts). See main.ts.
import { main } from "./main.ts";

void main(process.argv.slice(2));
