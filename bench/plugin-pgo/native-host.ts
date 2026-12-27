// Benchmark fixture for pi-ext-host/1. Compile the exact two measured factories into a
// separate executable. The registration surface below covers only these two examples.
import wordCount from "../../extensions/static/word-count.ts";
import protect from "../../upstream/pi/packages/coding-agent/examples/extensions/protected-paths.ts";
import type { ExtensionAPI, Hook, Tool } from "./api.ts";

interface Params {
	protocol?: string;
	path?: string;
	ext?: number;
	event?: string;
	handler?: number;
	payload?: { systemPrompt?: string; toolName?: string; input?: { path?: string } };
	name?: string;
	params?: { text: string };
	toolCallId?: string;
}
let tool: Tool | undefined;
let start: Hook | undefined;
let check: Hook | undefined;
const api: ExtensionAPI = {
	registerTool(def: Tool) { tool = def; },
	on(event: string, handler: Hook) {
		if (event === "before_agent_start") start = handler;
		else if (event === "tool_call") check = handler;
		else throw new Error("Unexpected event: " + event);
	},
};

function register(path: string) {
	const count = path.endsWith("/word-count.ts");
	if (count) wordCount(api);
	else if (path.endsWith("/protected-paths.ts")) protect(api);
	else throw new Error("Unexpected plugin: " + path);
	const ext = count ? 0 : 1;
	const def = tool;
	if (count && (!def || !start) || !count && !check) throw new Error("Missing plugin registration");
	const tools = count && def
		? [{ name: def.name, label: def.label, description: def.description, parameters: def.parameters }]
		: [];
	const extension = {
		ext, path, resolvedPath: path,
		sourceInfo: { path, source: "cli", scope: "temporary", origin: "local" },
		handlers: [{ event: count ? "before_agent_start" : "tool_call", ids: [ext + 1] }],
		tools, providers: [], mcpServers: [], flags: [], commands: [], unsupported: [],
	};
	return { kind: "ok", ext, extension };
}

function respond(id: string, result: unknown) {
	process.stdout.write(JSON.stringify({ id, result }) + "\n");
}

async function dispatch(line: string) {
	const msg = JSON.parse(line) as { id: string; method: string; params?: Params };
	const p = msg.params;
	if (process.env.PI_BENCH_TRACE === "1") process.stderr.write("native-fixture " + msg.method + "\n");
	if (msg.method === "shutdown") {
		respond(msg.id, null);
		process.exit(0);
	}
	if (msg.method === "import" && p?.protocol === "pi-ext-host/1" && p.path) {
		respond(msg.id, register(p.path));
		return;
	}
	if (msg.method === "handler" && p?.payload) {
		const hook = p.ext === 0 && p.event === "before_agent_start" && p.handler === 1 ? start :
			p.ext === 1 && p.event === "tool_call" && p.handler === 2 ? check : undefined;
		if (hook) {
			// The two event payloads have different required fields. Expose just what these hooks read.
			const event = {
				systemPrompt: p.payload.systemPrompt ?? "",
				toolName: p.payload.toolName ?? "",
				input: { path: p.payload.input?.path ?? "" },
			};
			const value = await hook(event, { hasUI: false, ui: { notify() { throw new Error("No UI in benchmark"); } } });
			respond(msg.id, { value: value ?? null });
			return;
		}
	}
	if (msg.method === "tool" && p?.ext === 0 && p.name === "word_count" && p.params && p.toolCallId && tool) {
		respond(msg.id, await tool.execute(p.toolCallId, p.params));
		return;
	}
	process.stdout.write(JSON.stringify({ id: msg.id, error: { message: "Unsupported benchmark request" } }) + "\n");
}

let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	pending += chunk;
	let end = pending.indexOf("\n");
	while (end >= 0) {
		const line = pending.slice(0, end);
		pending = pending.slice(end + 1);
		if (line.length > 0) void dispatch(line);
		end = pending.indexOf("\n");
	}
});
process.stdin.resume();
