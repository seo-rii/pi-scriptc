// T09: Pi's original built-in tools (read, write, edit, ls, grep, find, bash) run against a scratch directory.
//   tools <scratch-dir>
// The directory is emptied first. Prints one normalized line per tool call (content, details, error), for
// Node/native diffing. Paths under the scratch directory print as <dir>.
import * as fs from "node:fs";
import * as path from "node:path";
import { createAllTools } from "pi-src/coding-agent/src/core/tools/index.ts";

const dir = path.resolve(process.argv[2] ?? "out/scratch/tools");
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const realDir = fs.realpathSync(dir);

function scrub(text: string): string {
	return text
		.split(realDir)
		.join("<dir>")
		.split(dir)
		.join("<dir>")
		.replace(/\/tmp\/[A-Za-z0-9._/-]+/g, "<tmp>");
}

function normalize(value: unknown): unknown {
	if (typeof value === "string") return scrub(value);
	if (Array.isArray(value)) return value.map((item) => normalize(item));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const v = (value as Record<string, unknown>)[key];
			if (v === undefined || typeof v === "function") continue;
			out[key] = normalize(v);
		}
		return out;
	}
	return value;
}

const tools = createAllTools(dir);

async function call(name: keyof typeof tools, params: Record<string, unknown>, abortAfterMs?: number): Promise<void> {
	const tool = tools[name];
	const controller = new AbortController();
	const timer = abortAfterMs === undefined ? undefined : setTimeout(() => controller.abort(), abortAfterMs);
	// Streamed updates are chunked by pipe timing, so only whether one carried text is compared.
	let sawTextUpdate = false;
	try {
		const result = await tool.execute(`call_${name}`, params, controller.signal, (partial) => {
			if (partial.content.some((part) => part.type === "text" && part.text.length > 0)) sawTextUpdate = true;
		});
		console.log(
			JSON.stringify({
				tool: name,
				params: normalize(params),
				content: normalize(result.content),
				details: normalize(result.details),
				sawTextUpdate,
			}),
		);
	} catch (error) {
		if (process.env.PI_SCRIPTC_DEBUG && error instanceof Error) console.error(error.stack);
		console.log(
			JSON.stringify({
				tool: name,
				params: normalize(params),
				error: scrub(error instanceof Error ? error.message : String(error)),
				sawTextUpdate,
			}),
		);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function main(): Promise<void> {
	console.log(JSON.stringify({ tools: Object.keys(tools).sort() }));
	await call("write", { path: "notes.txt", content: "alpha\nbeta hello\ngamma\n" });
	await call("write", { path: "src/nested/mod.ts", content: "export const hello = 1;\n// TODO: hello again\n" });
	await call("read", { path: "notes.txt" });
	await call("read", { path: "notes.txt", offset: 2, limit: 1 });
	await call("read", { path: "missing.txt" });
	await call("edit", { path: "notes.txt", edits: [{ oldText: "beta hello", newText: "beta HELLO" }] });
	await call("edit", { path: "notes.txt", edits: [{ oldText: "not there", newText: "x" }] });
	await call("read", { path: "notes.txt" });
	await call("ls", { path: "." });
	await call("ls", { path: "src/nested" });
	await call("grep", { pattern: "hello", path: "." });
	await call("grep", { pattern: "HELLO", path: ".", ignoreCase: true, context: 1 });
	await call("find", { pattern: "*.ts" });
	await call("bash", { command: "echo out; sleep 0.1; echo err 1>&2; sleep 0.1; printf 'a\\nb\\n'" });
	await call("bash", { command: "echo before; exit 3" });
	await call("bash", { command: "for i in 1 2 3; do echo tick $i; done" });
	await call("bash", { command: "echo started; sleep 5; echo never" }, 300);
	await call("bash", { command: "cat notes.txt | wc -l" });
}

void main();
