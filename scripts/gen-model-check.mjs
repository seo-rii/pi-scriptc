// TypeBox emits a standalone ESM check. The worker uses it for valid configurations
// and still uses the full schema to explain validation errors.
import { rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

export async function generateModelCheck(stage, paths) {
	// Resolve the same pinned packages as the schema, independent of any root installation.
	const requireFromPi = createRequire(join(stage, "package.json"));
	const { build } = requireFromPi("esbuild");
	const { Code } = await import(pathToFileURL(requireFromPi.resolve("typebox/compile")).href);
	const { Type, StringKey } = await import(pathToFileURL(requireFromPi.resolve("typebox")).href);
	const src = join(stage, "packages", "coding-agent", "src");
	const bundle = join(stage, "models-schema.mjs");
	// Import only the schema. The filesystem reader, its utilities and our checker
	// (which does not exist yet) are unused and must have no side effects here.
	await build({
		stdin: { contents: 'export { ModelsConfigSchema } from "./core/model-config.ts";', resolveDir: src },
		outfile: bundle,
		tsconfigRaw: { compilerOptions: { paths } },
		platform: "node",
		format: "esm",
		bundle: true,
		plugins: [{
			name: "model-schema-only",
			setup(builder) {
				builder.onResolve({ filter: /^\.\.\/(utils\/|pi-scriptc\/model-check\.ts$)/ }, (args) => {
					if (args.importer === join(src, "core", "model-config.ts")) {
						return { path: args.path, external: true, sideEffects: false };
					}
				});
			},
		}],
	});
	const { ModelsConfigSchema } = await import(pathToFileURL(bundle).href);
	rmSync(bundle);
	// TypeBox otherwise inlines the same large field checks for each location. Give
	// identical fields a shared reference in the compiler input only. Properties
	// with different constraints and the runtime schema for diagnostics stay intact.
	const schema = structuredClone(ModelsConfigSchema);
	const provider = schema.properties.providers.patternProperties[StringKey].properties;
	const model = provider.models.items.properties;
	const override = provider.modelOverrides.patternProperties[StringKey].properties;
	const context = {};
	for (const key of Object.keys(model)) {
		const matches = [provider, model, override].filter(
			(fields) => Object.hasOwn(fields, key) && isDeepStrictEqual(fields[key], model[key]),
		);
		if (matches.length < 2) continue;
		const name = `Shared_${key}`;
		context[name] = model[key];
		for (const fields of matches) fields[key] = Type.Ref(name);
	}
	const validator = Code(context, schema);
	// TypeBox supplies the key patterns separately. Fail the stage on unknown values
	// so a change in the schema or TypeBox version surfaces at build time.
	const variables = validator.External.variables.map((v) => {
		if (!(v instanceof RegExp)) throw new Error("Unsupported external in the TypeBox models.json validator");
		return v.toString();
	});
	const output = join(src, "pi-scriptc", "model-check.ts");
	writeFileSync(output, `${validator.Code}\nSetExternal({ variables: [${variables.join(", ")}] });\n`);
	return output;
}
