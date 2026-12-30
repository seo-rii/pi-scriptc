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
	await build({
		stdin: { contents: 'export { ModelsConfigSchema } from "./core/model-config-schema.ts";', resolveDir: src },
		outfile: bundle,
		tsconfigRaw: { compilerOptions: { paths } },
		platform: "node",
		format: "esm",
		bundle: true,
	});
	const { ModelsConfigSchema } = await import(pathToFileURL(bundle).href);
	rmSync(bundle);
	// TypeBox otherwise inlines the same large field checks for each location. Give
	// identical fields a shared reference in the compiler input only. Properties
	// with different constraints and the runtime schema for diagnostics stay intact.
	const schema = structuredClone(ModelsConfigSchema);
	const provider = schema.properties.providers.patternProperties[StringKey].properties;
	const definitions = provider.models.items.anyOf.map((item) => item.properties);
	const overrides = ["modelOverrides", "imageModelOverrides", "classifierModelOverrides"].map(
		(key) => provider[key].patternProperties[StringKey].properties,
	);
	const groups = [provider, ...definitions, ...overrides];
	const context = {};
	for (const key of new Set(groups.flatMap(Object.keys))) {
		const bySchema = [];
		for (const fields of groups) {
			if (!Object.hasOwn(fields, key)) continue;
			const matches = bySchema.find(([first]) => isDeepStrictEqual(first[key], fields[key]));
			if (matches) matches.push(fields);
			else bySchema.push([fields]);
		}
		for (const matches of bySchema) {
			if (matches.length < 2) continue;
			const name = `Shared_${key}_${Object.keys(context).length}`;
			context[name] = matches[0][key];
			for (const fields of matches) fields[key] = Type.Ref(name);
		}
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
