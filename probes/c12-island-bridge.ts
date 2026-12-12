// expect: build-fails SC8005
// C12 island bridge: code that needs a Node island. Pi's extension loader imports extension files at run time with
// jiti; scriptc classifies `jiti` as an island module (it runs in Node.js). The repository's native profile has
// islands off and no libnode pack, so the native build is expected to refuse with SC8005. Under Node the module
// loads and the values crossing the boundary (arguments, return object, Promise, function identity) are printed.
import { createJiti } from "jiti";

function emit(step: string, data: unknown): void {
	console.log(JSON.stringify({ step, data }));
}

interface PluginModule {
	name: string;
	default: (input: { values: number[] }) => { sum: number; tag: string };
}

async function main(): Promise<void> {
	// tryNative: the esbuild bundle of jiti cannot lazy-load its Babel transform (dist/babel.cjs), so the Node build
	// lets jiti use Node's own import, which strips the plugin's types (Node 24).
	const jiti = createJiti(import.meta.url, { moduleCache: true, tryNative: true });
	// compare.sh runs from the repository root, so this path is the same for both builds.
	const file = `${process.cwd()}/probes/c12-lib/plugin.ts`;
	const first = (await jiti.import(file)) as PluginModule;
	const second = (await jiti.import(file)) as PluginModule;
	const result = first.default({ values: [1, 2, 3] });
	emit("island-import", {
		name: first.name,
		result,
		sameModule: first === second,
		sameFactory: first.default === second.default,
		resultIsPlainObject: Object.getPrototypeOf(result) === Object.prototype,
	});
}

main().catch((e) => emit("fatal", e instanceof Error ? `${e.name}:${e.message}` : String(e)));
