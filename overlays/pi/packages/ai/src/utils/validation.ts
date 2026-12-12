// pi-scriptc overlay: replaces packages/ai/src/utils/validation.ts.
//
// Same contract as the original: one compiled validator per schema object, arguments are structuredClone'd,
// coerced with pi-schema's Coercer, checked with the compiled check, and explained with pi-schema's Explainer.
// The original goes through pi-schema's generic `Validator<T>`/`CoercingValidator<T>` classes, whose generic
// base and `JsonSchema`-typed fields scriptc 0.5.2 cannot lower (SC1090). This overlay drives the same internal
// building blocks (Compiler, Coercer, Explainer) directly, so the validation semantics stay pi-schema's own.
import { Coercer } from "../../../schema/src/coerce.ts";
import { Compiler, RESTART } from "../../../schema/src/compiler.ts";
import { Explainer } from "../../../schema/src/explain.ts";
import type { CompileOptions, ValidationError } from "../../../schema/src/types.ts";
import { formats } from "../../../schema/src/formats/index.ts";
import type { Tool, ToolCall } from "../types.ts";

type CheckFn = (value: unknown) => boolean;

class NativeCoercingValidator {
	private readonly schemaHolder: unknown[];
	private readonly checkFn: CheckFn;
	private readonly compilerInstance: Compiler;
	private coercer: Coercer | undefined = undefined;
	private explainer: Explainer | undefined = undefined;

	constructor(schema: unknown) {
		this.schemaHolder = [schema];
		this.compilerInstance = makeCompiler(schema);
		this.checkFn = this.compilerInstance.root();
	}

	private schema(): unknown {
		return this.schemaHolder[0];
	}

	errors(value: unknown): ValidationError[] {
		if (this.checkFn(value)) return [];
		if (this.explainer === undefined) {
			this.explainer = new Explainer(makeCompiler(this.schema()), this.schema());
		}
		return this.explainer.errors(value);
	}

	coerce(value: unknown): unknown {
		if (this.coercer === undefined) {
			this.coercer = new Coercer(makeCompiler(this.schema()), this.schema());
		}
		return this.coercer.coerce(value);
	}
}

const OPTIONS: CompileOptions = { formats, coerce: true, unresolvedRefs: "reject" };

function makeCompiler(schema: unknown): Compiler {
	const plain = new Compiler(schema as object, OPTIONS, false);
	try {
		plain.root();
		return plain;
	} catch (error) {
		if (error !== RESTART) throw error;
		return new Compiler(schema as object, OPTIONS, true);
	}
}

// One compiled validator per schema object: tool schemas are long-lived, so the WeakMap drops entries with their tools.
const validatorCache = new WeakMap<object, NativeCoercingValidator>();

function getValidator(schema: Tool["parameters"]): NativeCoercingValidator {
	const cached = validatorCache.get(schema);
	if (cached) return cached;
	const validator = new NativeCoercingValidator(schema);
	validatorCache.set(schema, validator);
	return validator;
}

function formatValidationPath(pointer: string): string {
	if (pointer === "") return "root";
	return pointer
		.slice(1)
		.split("/")
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
		.join(".");
}

export function validateToolCall(tools: Tool[], toolCall: ToolCall): any {
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		throw new Error(`Tool "${toolCall.name}" not found`);
	}
	return validateToolArguments(tool, toolCall);
}

export function validateToolArguments(tool: Tool, toolCall: ToolCall): any {
	if (toolCall.argumentsError) {
		throw new Error(`Invalid arguments for tool "${toolCall.name}": ${toolCall.argumentsError}`);
	}
	const validator = getValidator(tool.parameters);
	const coerced = validator.coerce(structuredClone(toolCall.arguments));
	const errorList = validator.errors(coerced);
	if (errorList.length === 0) {
		return coerced;
	}
	const errors = errorList.map((error) => `  - ${formatValidationPath(error.path)}: ${error.message}`).join("\n");
	const errorMessage = `Validation failed for tool "${toolCall.name}":\n${errors}\n\nReceived arguments:\n${JSON.stringify(toolCall.arguments, null, 2)}`;
	throw new Error(errorMessage);
}
