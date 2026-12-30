// Untyped (plain JS) extension that returns the loose values Pi tolerates in-process. Through the dynamic extension
// host these cross as JSON, and the native build checks them against Pi's declared types; each case here was a
// difference between Node and native found by an audit of the bridge (see ext-wire.ts). The conformance scenario
// "dynamic-edge-cases" runs it in both runtimes and compares.

const objectSchema = (properties, required = []) => ({ type: "object", properties, required });

export default function edge(pi) {
	// No label, no description; returns no content and sends a malformed progress update.
	pi.registerTool({
		name: "bare_tool",
		parameters: objectSchema({}),
		async execute(_id, _params, _signal, onUpdate) {
			onUpdate?.({ details: { step: 1 } });
			onUpdate?.("not an object");
			return { details: { bare: true } };
		},
	});

	// Calls the model with a hand-built message (no timestamp), as untyped extensions do.
	pi.registerTool({
		name: "ask_model",
		label: "Ask model",
		description: "Asks the current model through ctx.modelRegistry.complete.",
		parameters: objectSchema({ q: { type: "string" } }, ["q"]),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const reply = await ctx.modelRegistry.complete(ctx.model, { messages: [{ role: "user", content: params.q }] });
			const text = reply.content.filter((c) => c.type === "text").map((c) => c.text).join("");
			return { content: [{ type: "text", text: `model said: ${text}` }], details: {} };
		},
	});

	// Reports what the extension can see of the model catalog and the bus.
	const signals = [];
	// This scenario emits once. An external host needs a round trip through the worker's bus.
	const signalReceived = new Promise((resolve) => {
		pi.events.on("edge:signal", (data = { defaulted: true }) => {
			signals.push(data);
			resolve();
		});
	});
	pi.registerTool({
		name: "edge_state",
		label: "Edge state",
		description: "Reports catalog lookups and bus deliveries.",
		parameters: objectSchema({}),
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			pi.events.emit("edge:signal", undefined);
			await signalReceived;
			const found = ctx.modelRegistry.find("edge-provider", "edge-model");
			const state = {
				catalogHasEdgeModel: found?.id === "edge-model",
				fixtureAuthConfigured: ctx.model ? ctx.modelRegistry.hasConfiguredAuth(ctx.model) : null,
				allCount: ctx.modelRegistry.getAll().length > 0,
				signals,
			};
			return { content: [{ type: "text", text: JSON.stringify(state) }], details: state };
		},
	});

	// A provider whose oauth carries functions: the API-key part must still register.
	pi.registerProvider("edge-provider", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "edge-key",
		api: "openai-completions",
		models: [
			{
				id: "edge-model",
				name: "Edge model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1000,
				maxTokens: 100,
			},
		],
		oauth: {
			name: "Edge OAuth",
			login: async () => ({ refresh: "r", access: "a", expires: 0 }),
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		},
	});

	// Truthy non-object result: in-process `true.block` is undefined, so the tool runs.
	pi.on("tool_call", (event) => (event.toolName === "edge_state" ? true : undefined));

	// Null members: content null keeps the original content, details is replaced.
	pi.on("tool_result", (event) => (event.toolName === "edge_state" ? { content: null, details: { patched: true } } : undefined));

	// message_end replacement: same role, text rewritten, tool calls kept.
	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role !== "assistant" || !message.content.some((p) => p.type === "text" && p.text === "REWRITE-ME")) return;
		return {
			message: {
				...message,
				content: message.content.map((p) => (p.type === "text" ? { ...p, text: "rewritten by message_end" } : p)),
			},
		};
	});

	// In-place edit of a session-boundary entries array.
	pi.on("turn_end", (event) => {
		if (Array.isArray(event.entries)) {
			event.entries.push({ type: "custom", customType: "edge-turn", data: { turn: true } });
		}
	});
}
