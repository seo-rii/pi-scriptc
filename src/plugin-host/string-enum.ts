import { type TUnsafe, Type } from "typebox";

/** A string enum as `{ type: "string", enum: [...] }`, which every provider accepts, typed for TypeBox's `Static`. */
export function StringEnum<T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
	const schema: { type: string; enum: string[]; description?: string; default?: string } = { type: "string", enum: values.slice() };
	if (options?.description) schema.description = options.description;
	if (options?.default) schema.default = options.default;
	return Type.Unsafe<T[number]>(schema);
}
