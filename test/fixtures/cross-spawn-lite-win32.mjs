// Child process for test/cross-spawn-lite.test.mjs: runs the cross-spawn-lite corpus with process.platform set to
// "win32", so that cross-spawn (parse.js, enoent.js), which and isexe take their Windows paths (they read the platform
// when they load, so it is set before any of them is loaded; path-key reads it per call). The adapter reads it at load
// too (`parse`, `verifyENOENTSync`); `parseFor(..., true)` is the forced form the native entry uses. The `path` module
// keeps the host's flavor, on both sides.
//
//   node test/fixtures/cross-spawn-lite-win32.mjs <adapter bundle> <corpus bundle> <cross-spawn package dir> <root>
//
// Prints one JSON object: { platform, real: string[], lite: string[], forced: string[] }.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

Object.defineProperty(process, "platform", { value: "win32" });

const [adapterPath, corpusPath, realDir, root] = process.argv.slice(2);
const real = createRequire(pathToFileURL(realDir).href)(realDir);
const adapter = await import(pathToFileURL(adapterPath).href);
const corpus = await import(pathToFileURL(corpusPath).href);

process.stdout.write(
	JSON.stringify({
		platform: process.platform,
		real: corpus.digest(root, real._parse, real._enoent.verifyENOENTSync),
		lite: corpus.digest(root, adapter.parse, adapter.verifyENOENTSync),
		forced: corpus.digest(
			root,
			(command, args, options) => adapter.parseFor(command, args, options, true),
			(status, parsed) => adapter.verifyENOENTSyncFor(status, parsed, true),
		),
	}),
);
