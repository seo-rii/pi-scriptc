// The same scenario checks run for warmups and measured samples on both runtimes.
import assert from "node:assert/strict";
import { scenarios } from "../test/conformance/scenarios.mjs";

function conformance(name) {
	const scenario = scenarios.find((s) => s.name === name);
	assert.ok(scenario, `missing conformance scenario: ${name}`);
	return scenario;
}

function lastPrompt(request) {
	const { role, content } = request.body.messages.at(-1);
	assert.equal(role, "user");
	return typeof content === "string" ? content : content.map((part) => part.text).join("");
}

const prompts = Array.from({ length: 6 }, (_, i) => ({
	id: String(i + 1),
	message: `question ${i + 1}`,
	answer: `answer ${i + 1}`,
}));

export const benchmarks = [
	{
		name: "print",
		level: "E0",
		args: ["-p", "--no-session", "say hello"],
		turns: [{ text: ["hello ", "world"] }],
		check({ runs: [run], requests }) {
			assert.equal(run.exitCode, 0, run.stderr);
			assert.deepEqual(requests.map(lastPrompt), ["say hello"]);
			assert.match(run.stdout, /^hello world\r?\n$/);
		},
	},
	conformance("basic-static-tool"),
	{
		// No shell sleeps or external search tools in this file round trip.
		name: "file-tools",
		level: "E0",
		args: ["--mode", "json", "--no-session", "--tools", "write,edit,read", "update the notes"],
		turns: [
			{ toolCalls: [{ id: "w", name: "write", arguments: { path: "notes.txt", content: "alpha\nbeta\n" } }] },
			{ toolCalls: [{ id: "e", name: "edit", arguments: { path: "notes.txt", edits: [{ oldText: "beta", newText: "BETA" }] } }] },
			{ toolCalls: [{ id: "r", name: "read", arguments: { path: "notes.txt" } }] },
			{ text: ["done"] },
		],
		check({ runs: [run], requests, files }) {
			assert.equal(run.exitCode, 0, run.stderr);
			assert.equal(requests.length, 4);
			const tools = run.records.filter((r) => r.type === "tool_execution_end");
			assert.deepEqual(tools.map((r) => [r.toolName, r.isError]), [["write", false], ["edit", false], ["read", false]]);
			assert.equal(files["notes.txt"], "alpha\nBETA\n");
			assert.equal(tools[2].result.content[0].text, files["notes.txt"]);
			assert.equal(run.records.at(-1).type, "agent_settled");
		},
	},
	conformance("session-continue"),
	conformance("dynamic-edge-cases"),
	{
		name: "rpc-warm",
		level: "E0",
		warmRpc: true,
		args: ["--mode", "rpc", "--no-session"],
		turns: prompts.map(({ answer }) => ({ text: [answer] })),
		rpc: prompts.map(({ id, message }) => ({
			send: { id, type: "prompt", message },
			until: (r) => r.type === "agent_settled",
		})),
		check({ runs: [run], requests }) {
			assert.equal(run.exitCode, 0, run.stderr);
			assert.deepEqual(requests.map(lastPrompt), prompts.map((p) => p.message));
			const replies = run.records.filter((r) => r.type === "response");
			assert.deepEqual(replies.map((r) => [r.id, r.command, r.success]), prompts.map((p) => [p.id, "prompt", true]));
			const answers = run.records.filter((r) => r.type === "message_end" && r.message.role === "assistant");
			assert.deepEqual(answers.map((r) => r.message.content[0].text), prompts.map((p) => p.answer));
			assert.equal(run.records.filter((r) => r.type === "agent_settled").length, prompts.length);
		},
	},
];
