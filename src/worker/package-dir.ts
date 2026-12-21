// Where Pi finds its package files (package.json for name and version, README/docs/examples named in the system
// prompt, themes, export templates). Pi's config module reads package.json when it is first evaluated, so this module
// is the worker's first import: ES modules evaluate in import order.
//
// Pi locates the package by walking up from its own source file. That fails for both worker artifacts: the Node
// bundle finds this repository's package.json (name "pi-scriptc", no version), and the native binary carries the
// build machine's .stage path, which does not exist anywhere else. Pi's own Bun binary solves the same problem by
// reading the files next to the executable; the worker does the same with a pi-package/ directory beside each
// artifact (scripts/build-worker.mjs writes it). PI_PACKAGE_DIR, Pi's own override, still wins when set.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const artifactDir =
	process.env.PI_SCRIPTC_NATIVE === "1" ? dirname(process.execPath) : dirname(fileURLToPath(import.meta.url));
if (!process.env.PI_PACKAGE_DIR) {
	process.env.PI_PACKAGE_DIR = join(artifactDir, "pi-package");
}
