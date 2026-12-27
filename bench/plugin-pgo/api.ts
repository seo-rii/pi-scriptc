// Type-only view of the Pi API used by the two original plugins in this benchmark.
export interface Tool {
	name: string;
	label: string;
	description: string;
	parameters: unknown;
	execute(id: string, params: { text: string }): Promise<unknown>;
}
export interface Event {
	systemPrompt: string;
	toolName: string;
	input: { path: string };
}
export type Hook = (event: Event, ctx: {
	hasUI: boolean;
	ui: { notify(message: string, level: string): void };
}) => Promise<unknown>;
export interface ExtensionAPI {
	registerTool(def: Tool): void;
	on(event: "before_agent_start" | "tool_call", handler: Hook): void;
}
