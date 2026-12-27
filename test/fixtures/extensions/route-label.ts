// Offline PGO fixture. Keep the tool, hook and inputs independent of the measured plugins.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function routeLabel(pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event) => ({
		systemPrompt: event.systemPrompt + "\nUse route_label for the departure board.",
	}));
	pi.registerTool({
		name: "route_label",
		label: "Route label",
		description: "Format the destination and platform on a departure board.",
		parameters: Type.Object({ destination: Type.String(), platform: Type.Number() }),
		async execute(_id, { destination, platform }) {
			return {
				content: [{ type: "text", text: `${destination} · Platform ${platform}` }],
				details: { destination, platform },
			};
		},
	});
}
