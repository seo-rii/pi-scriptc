// expect: build-fails SC2013
// C12b CommonJS through createRequire: a builtin and a CJS-only npm package (`ms`) loaded with require(). Under Node
// both load. scriptc 0.5.2 lowers require("<literal builtin>") but refuses require() of an npm package (SC2013:
// not part of the compiled module graph). C12 covers the Node-island case proper (SC8005).
import { createRequire } from "node:module";

function emit(step: string, data: unknown): void {
	console.log(JSON.stringify({ step, data }));
}

const require = createRequire(import.meta.url);

function main(): void {
	// A builtin through require and a CommonJS package from node_modules (`ms`, CJS only).
	const path = require("node:path") as { posix: { join(...parts: string[]): string } };
	const ms = require("ms") as (value: string) => number;
	const resolvedIsAbsolute = require.resolve("ms").startsWith("/");
	emit("cjs", { join: path.posix.join("a", "..", "b", "c"), twoHours: ms("2h"), resolvedIsAbsolute, cacheIsObject: typeof require.cache === "object" });
}

main();
