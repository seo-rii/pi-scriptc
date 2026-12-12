// expect: identical
// C07 schema validator: union, optional, additional properties, error paths, using the real `typebox` package
// the way Pi does (Type builders, `Compile` from typebox/compile, `Value` from typebox/value).
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";

function canon(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map((x) => canon(x)).join(",")}]`;
	if (v !== null && typeof v === "object") {
		const rec = v as Record<string, unknown>;
		const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(rec[k])}`).join(",")}}`;
	}
	if (v === undefined) return '"<undefined>"';
	return JSON.stringify(v);
}
function emit(step: string, data: unknown): void {
	console.log(`{"step":${JSON.stringify(step)},"data":${canon(data)}}`);
}

// Shaped like a Pi tool parameter schema.
const EditParams = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		mode: Type.Union([Type.Literal("replace"), Type.Literal("append")]),
		edits: Type.Array(
			Type.Object({ oldText: Type.String(), newText: Type.String(), line: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }),
			{ minItems: 1 },
		),
		timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
		target: Type.Optional(Type.Union([Type.String(), Type.Object({ file: Type.String() })])),
		flags: Type.Optional(Type.Record(Type.String(), Type.Boolean())),
	},
	{ additionalProperties: false },
);

const cases: Array<[string, unknown]> = [
	["valid-min", { path: "a.ts", mode: "replace", edits: [{ oldText: "x", newText: "y" }] }],
	["valid-full", { path: "a.ts", mode: "append", edits: [{ oldText: "", newText: "y", line: 3 }], timeout: 1.5, target: { file: "b" }, flags: { dry: true } }],
	["missing-required", { mode: "replace", edits: [{ oldText: "x", newText: "y" }] }],
	["bad-literal", { path: "a.ts", mode: "delete", edits: [{ oldText: "x", newText: "y" }] }],
	["extra-top", { path: "a.ts", mode: "replace", edits: [{ oldText: "x", newText: "y" }], extra: 1 }],
	["extra-nested", { path: "a.ts", mode: "replace", edits: [{ oldText: "x", newText: "y", junk: true }] }],
	["nested-type", { path: "a.ts", mode: "replace", edits: [{ oldText: 1, newText: "y", line: 0 }] }],
	["empty-array", { path: "", mode: "replace", edits: [] }],
	["optional-undefined", { path: "a.ts", mode: "replace", edits: [{ oldText: "x", newText: "y" }], timeout: undefined }],
	["optional-null", { path: "a.ts", mode: "replace", edits: [{ oldText: "x", newText: "y" }], timeout: null }],
	["union-miss", { path: "a.ts", mode: "replace", edits: [{ oldText: "x", newText: "y" }], target: { dir: "b" } }],
	["record-bad", { path: "a.ts", mode: "replace", edits: [{ oldText: "x", newText: "y" }], flags: { dry: "yes" } }],
	["float-line", { path: "a.ts", mode: "replace", edits: [{ oldText: "x", newText: "y", line: 1.5 }] }],
	["not-object", "a.ts"],
	["null", null],
];

interface ErrorShape { keyword: string; instancePath: string; schemaPath: string; message: string; params: unknown }
function shapeErrors(errors: ReadonlyArray<ErrorShape>): unknown[] {
	return errors.map((e) => ({ keyword: e.keyword, instancePath: e.instancePath, schemaPath: e.schemaPath, message: e.message, params: e.params }));
}

function main(): void {
	const compiled = Compile(EditParams);
	// Whether typebox generated a JIT function (`new Function`) is an engine detail, so it goes to stderr, not the diff.
	console.error(`accelerated=${String(compiled.IsAccelerated())}`);
	for (const [name, value] of cases) {
		const valueCheck = Value.Check(EditParams, value);
		const compiledCheck = compiled.Check(value);
		emit("check", { name, valueCheck, compiledCheck });
		if (!valueCheck) emit("value-errors", { name, errors: shapeErrors(Value.Errors(EditParams, value)) });
		if (!compiledCheck) emit("compiled-errors", { name, errors: shapeErrors(compiled.Errors(value)) });
	}

	// Parse throws on invalid input; Clean drops unknown properties; Default fills declared defaults.
	let parseError = "none";
	try {
		compiled.Parse({ path: "a" });
	} catch (e) {
		parseError = e instanceof Error ? e.name : "non-error";
	}
	const WithDefault = Type.Object({ limit: Type.Number({ default: 10 }), name: Type.Optional(Type.String()) });
	emit("helpers", {
		parseError,
		clean: Value.Clean(EditParams, { path: "a", mode: "replace", edits: [{ oldText: "", newText: "", junk: 1 }], extra: 2 }),
		defaulted: Value.Default(WithDefault, {}),
		created: Value.Create(WithDefault),
		equal: Value.Equal({ a: [1, 2] }, { a: [1, 2] }),
	});

	// Schema objects are plain JSON Schema data.
	emit("schema-shape", {
		json: JSON.parse(JSON.stringify(Type.Object({ a: Type.Optional(Type.String()), b: Type.Union([Type.Literal(1), Type.Null()]) }))) as unknown,
	});
}

main();
