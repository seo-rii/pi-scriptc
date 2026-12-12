// Module state for the C10 singleton check: evaluated once however often and however it is imported.
import { record } from "./trace.ts";

record("counter:evaluated");
let count = 0;
export const created = { tag: "singleton" };
export function next(): number {
	count++;
	return count;
}
export class Token {
	readonly id: number;
	constructor(id: number) {
		this.id = id;
	}
}
