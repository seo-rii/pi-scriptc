/**
 * word-count: a static (compiled-in) extension shipped with pi-scriptc as the E1 example.
 *
 * Registers a `word_count` tool and appends one line to the system prompt in before_agent_start. Imports Pi's
 * extension API as types only, so compiling it in does not pull Pi's whole public API into the binary.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function wordCountExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "word_count",
		label: "Word count",
		description: "Count the words, lines and characters of a text",
		parameters: Type.Object({
			text: Type.String({ description: "Text to measure" }),
		}),
		async execute(_toolCallId, params) {
			const text = params.text;
			const words = text.split(/\s+/).filter((word) => word.length > 0).length;
			const lines = text.length === 0 ? 0 : text.split("\n").length;
			return {
				content: [{ type: "text", text: `${words} words, ${lines} lines, ${text.length} characters` }],
				details: { words, lines, characters: text.length },
			};
		},
	});

	pi.on("before_agent_start", async (event) => {
		return { systemPrompt: `${event.systemPrompt}\n\nThe word_count tool counts words exactly; prefer it to estimating.` };
	});
}
