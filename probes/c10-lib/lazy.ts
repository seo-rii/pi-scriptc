// Loaded only through a bounded dynamic import in C10.
import { next } from "./counter.ts";
import { record } from "./trace.ts";

record("lazy:evaluated");
export const lazyValue = "lazy";
export function bump(): number {
	return next();
}
export default function hello(name: string): string {
	return `hello ${name}`;
}
