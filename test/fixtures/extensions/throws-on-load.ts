import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "never_registered",
		label: "Never",
		description: "The factory throws after registering this.",
		parameters: { type: "object", properties: {} } as never,
		async execute() {
			return { content: [], details: {} };
		},
	});
	throw new Error("throws-on-load: factory failed on purpose");
}
