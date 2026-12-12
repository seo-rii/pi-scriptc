// Loaded at run time by C12 through jiti, the way Pi's extension loader loads an extension file.
export const name = "c12-plugin";
export default function factory(input: { values: number[] }): { sum: number; tag: string } {
	return { sum: input.values.reduce((a, b) => a + b, 0), tag: `${name}:${input.values.length}` };
}
