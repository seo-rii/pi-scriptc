// Shared evaluation log for C10, so the probe can print module evaluation order.
export const evaluation: string[] = [];
export function record(event: string): void {
	evaluation.push(event);
}
record("trace:evaluated");
