import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { binaries, runScenario } from "./conformance/harness.mjs";

function sandbox(t) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-session-cli-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function cli(runtime, cwd, ...args) {
	const command = runtime === "node" ? process.execPath : binaries.native;
	const result = spawnSync(command, runtime === "node" ? [binaries.node, ...args] : args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			HOME: cwd, USERPROFILE: cwd, PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_OFFLINE: "1",
			PI_SCRIPTC_NODE: join(cwd, "no-node"), NO_COLOR: "1",
		},
		timeout: 15000,
	});
	assert.ifError(result.error);
	return result;
}

const timestamp = "2026-01-02T00:00:00.000Z";
function session(cwd) {
	return [
		{ type: "session", id: "source-id", version: 3, cwd, timestamp },
		{ type: "message", id: "01020304", parentId: null, timestamp, message: {
			role: "user", content: [{ type: "text", text: "안녕 </script> $&" }], timestamp: Date.parse(timestamp),
		} },
	];
}

function encode(entries) {
	return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

function exportedSession(file) {
	const html = readFileSync(file, "utf8");
	const payload = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
	assert.ok(payload);
	return JSON.parse(Buffer.from(payload[1], "base64").toString());
}

for (const runtime of ["node", "native"]) {
	const skip = !existsSync(binaries[runtime]) && !(runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1");
	test(`${runtime} exports an arbitrary session without a model or extension host`, { skip }, (t) => {
		const cwd = sandbox(t);
		const data = session(cwd);
		const file = join(cwd, "old session.jsonl");
		writeFileSync(file, encode(data));
		for (const args of [[], ["my export.html"]]) {
			const run = cli(runtime, cwd, "-e", "absent.ts", "--export", file, ...args);
			const output = args[0] ?? "pi-session-old session.html";
			assert.equal(run.status, 0, run.stderr);
			assert.equal(run.stdout.trim(), "Exported to: " + output);
			const exported = exportedSession(join(cwd, output));
			assert.deepEqual(exported.header, data[0]);
			assert.deepEqual(exported.entries, data.slice(1));
			assert.equal(exported.leafId, data[1].id);
		}
		const collision = cli(runtime, cwd, "--export", file, "old session.jsonl");
		assert.equal(collision.status, 1);
		assert.match(collision.stderr, /Cannot export over the source session/);
		assert.equal(readFileSync(file, "utf8"), encode(data));
	});

	test(`${runtime} exports legacy sessions in memory and protects linked destinations`, { skip }, (t) => {
		const cwd = sandbox(t);
		const data = session(cwd);
		data[0].version = 1;
		delete data[1].id;
		delete data[1].parentId;
		const raw = encode(data).trimEnd();
		const source = join(cwd, "old.jsonl");
		writeFileSync(source, raw);
		linkSync(source, join(cwd, "pi-session-old.html"));
		const collision = cli(runtime, cwd, "--export", source);
		assert.equal(collision.status, 1);
		assert.match(collision.stderr, /Cannot export over the source session/);
		assert.equal(readFileSync(source, "utf8"), raw);
		writeFileSync(join(cwd, "out.html"), "previous");
		const result = cli(runtime, cwd, "--export", source, "out.html");
		assert.equal(result.status, 0, result.stderr);
		assert.equal(readFileSync(source, "utf8"), raw);
		const copy = exportedSession(join(cwd, "out.html"));
		assert.equal(copy.header.version, 3);
		assert.equal(copy.entries.length, 1);
		assert.ok(copy.entries[0].id);
		assert.equal(copy.leafId, copy.entries[0].id);
		assert.deepEqual(copy.entries[0].message, data[1].message);

		const v2 = session(cwd);
		v2[0].version = 2;
		v2[1].message = { role: "hookMessage", content: "legacy message", customType: "test", display: true, timestamp: 1 };
		const old = join(cwd, "v2.jsonl");
		writeFileSync(old, encode(v2));
		const v2Export = cli(runtime, cwd, "--export", old, "converted.html");
		assert.equal(v2Export.status, 0, v2Export.stderr);
		const saved = exportedSession(join(cwd, "converted.html"));
		assert.deepEqual(saved.entries[0].message, { ...v2[1].message, role: "custom" });
		assert.equal(readFileSync(old, "utf8"), encode(v2));
	});

	test(`${runtime} checks the actual export destination after following directory links`, { skip }, (t) => {
		const cwd = sandbox(t);
		const source = join(cwd, "sessions", "original.jsonl");
		const raw = encode(session(cwd));
		mkdirSync(join(cwd, "sessions", "nested"), { recursive: true });
		writeFileSync(source, raw);
		// POSIX resolves ".." after following the link. Windows collapses it earlier.
		const win = process.platform === "win32";
		symlinkSync(join(cwd, "sessions", "nested"), join(cwd, "alias"), win ? "junction" : "dir");
		const output = win ? "alias/../sessions/original.jsonl" : "alias/../original.jsonl";
		const result = cli(runtime, cwd, "--export", source, output);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /Cannot export over the source session/);
		assert.equal(readFileSync(source, "utf8"), raw);
	});

	test(`${runtime} exports v1 compaction references without modifying the transcript`, { skip }, (t) => {
		const cwd = sandbox(t);
		const [header, { message }] = session(cwd);
		const raw = encode([
			{ ...header, version: 1 },
			{ type: "message", timestamp, message },
			{ type: "message", timestamp, message: { ...message, content: [{ type: "text", text: "kept" }] } },
			{ type: "compaction", timestamp, summary: "old summary", firstKeptEntryIndex: 2, tokensBefore: 9 },
		]);
		const source = join(cwd, "compact.jsonl");
		writeFileSync(source, raw);
		const run = cli(runtime, cwd, "--export", source, "out.html");
		assert.equal(run.status, 0, run.stderr);
		assert.equal(readFileSync(source, "utf8"), raw);
		const { entries } = exportedSession(join(cwd, "out.html"));
		assert.equal(entries.length, 3);
		assert.ok(entries[1].id);
		assert.equal(entries[2].firstKeptEntryId, entries[1].id);
		assert.equal(entries[2].summary, "old summary");
		assert.ok(!("firstKeptEntryIndex" in entries[2]));
	});

	test(`${runtime} resumes by ID even with matching files and directories in the current project`, { skip }, async (t) => {
		const flags = ["--mode", "json", "--session-dir", "{sessionDir}", "--no-context-files", "--no-extensions"];
		const { runs, requests, files } = await runScenario(runtime, {
			name: "session-id-path-collision",
			files: { source: "", "source-id/marker": "untouched" },
			steps: [
				{ args: [...flags, "--session-id", "source-id", "original"] },
				{ args: [...flags, "--session", "source", "resume by prefix"] },
				{ args: [...flags, "--session", "source-id", "resume by ID"] },
			],
			turns: ["original answer", "second answer", "third answer"].map((text) => ({ text: [text] })),
		}, sandbox(t));
		assert.equal(files.source, "");
		for (const run of runs) assert.equal(run.exitCode, 0, run.stderr);
		assert.match(JSON.stringify(requests[1].body.messages), /original answer/);
		assert.match(JSON.stringify(requests[2].body.messages), /second answer/);
	});

	test(`${runtime} keeps v1 messages when forking an unversioned JSONL file`, { skip }, async (t) => {
		const work = sandbox(t);
		const data = session(work);
		delete data[0].version;
		delete data[1].id;
		delete data[1].parentId;
		const raw = encode(data).trimEnd();
		const { runs, files, requests, sessions } = await runScenario(runtime, {
			name: "legacy",
			files: { "old.jsonl": raw },
			args: ["--mode", "json", "--session-dir", "{sessionDir}", "--fork", "old.jsonl", "--no-extensions", "next"],
			turns: [{ text: ["after fork"] }],
		}, work);
		assert.equal(runs[0].exitCode, 0, runs[0].stderr);
		assert.equal(files["old.jsonl"], raw);
		assert.match(JSON.stringify(requests[0].body.messages), /안녕/);
		const copy = Object.values(sessions)[0].trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(copy[0].version, 3);
		assert.ok(copy[1].id);
		assert.equal(copy[1].parentId, null);
		assert.deepEqual(copy[1].message, data[1].message);
	});

	test(`${runtime} forks by local prefix and exact ID without changing the source`, { skip }, async (t) => {
		const flags = ["--mode", "json", "--session-dir", "{sessionDir}", "--no-context-files", "--no-extensions"];
		const scenario = {
			name: "session-fork",
			steps: [
				{ args: [...flags, "--session-id", "source-id", "original question"] },
				{ args: [...flags, "--fork", "source", "--session-id", "first-copy", "fork question"] },
				{ args: [...flags, "--fork", "source-id", "independent question"] },
				{ args: [...flags, "--session", "first-co", "continued question"] },
			],
			turns: ["original answer", "fork answer", "independent answer", "continued answer"].map((text) => ({ text: [text] })),
		};
		const { runs, requests, sessions, work } = await runScenario(runtime, scenario, sandbox(t));
		for (const run of runs) assert.equal(run.exitCode, 0, run.stderr);
		assert.equal(requests.length, 4);
		const history = requests.map((r) => JSON.stringify(r.body.messages));
		assert.match(history[1], /original answer/);
		assert.match(history[2], /original answer/);
		assert.doesNotMatch(history[2], /fork answer/);
		assert.match(history[3], /fork answer/);
		assert.equal(Object.keys(sessions).length, 3);
		const source = Object.keys(sessions).find((p) => p.endsWith("_source-id.jsonl"));
		assert.ok(source);
		assert.doesNotMatch(sessions[source], /fork question|independent question|continued question/);
		for (const [name, text] of Object.entries(sessions)) {
			if (name === source) continue;
			const header = JSON.parse(text.split("\n")[0]);
			assert.equal(header.parentSession, join(work, "sessions", source));
			assert.notEqual(header.id, "source-id");
		}
	});

	test(`${runtime} forks another project's session by path or global prefix into the current directory`, { skip }, async (t) => {
		const work = sandbox(t);
		const data = session(work);
		const flags = ["--mode", "json", "--session-dir", "shared", "--no-context-files", "--no-extensions"];
		const scenario = {
			name: "foreign",
			files: { "shared/source.jsonl": encode(data).trimEnd() },
			steps: [
				{ args: [...flags, "--fork", "shared/source.jsonl", "--session-id", "path-copy", "by path"] },
				{ args: [...flags, "--fork", "source-i", "--session-id", "global-copy", "by prefix"] },
			],
			turns: [{ text: ["path worked"] }, { text: ["prefix worked"] }],
		};
		const { runs, files, cwd } = await runScenario(runtime, scenario, work);
		for (const run of runs) assert.equal(run.exitCode, 0, run.stderr);
		assert.equal(files["shared/source.jsonl"], encode(data).trimEnd());
		for (const id of ["path-copy", "global-copy"]) {
			const file = Object.keys(files).find((name) => name.endsWith("_" + id + ".jsonl"));
			assert.ok(file, id);
			const [header, firstEntry] = files[file].trim().split("\n").map((line) => JSON.parse(line));
			assert.equal(header.id, id);
			assert.equal(header.cwd, cwd);
			assert.equal(header.parentSession, join(cwd, "shared/source.jsonl"));
			assert.deepEqual(firstEntry, data[1]);
		}
	});

	test(`${runtime} diagnoses invalid session arguments before model or extension startup`, { skip }, (t) => {
		const cwd = sandbox(t);
		const source = join(cwd, "original.jsonl");
		writeFileSync(source, encode(session(cwd)));
		for (const [args, message] of [
			[["--export"], /--export requires/],
			[["--export", "missing.jsonl"], /File not found/],
			[["--fork"], /--fork requires/],
			[["--fork", "missing-id"], /No session found matching/],
			[["--fork", source, "--no-session"], /--fork cannot be combined with --no-session/],
			[["--fork", source, "--session", source, "-c", "-r"], /--session, --continue, --resume/],
			[["--fork", source, "--session-id", "source-id"], /Session already exists/],
			[["--fork", source, "--session-id", "bad/id"], /Session id must be/],
			[["--session", source, "--session-id", "x", "--no-session"], /--session-id cannot be combined with --session/],
		]) {
			const run = cli(runtime, cwd, "--session-dir", cwd, ...args);
			assert.equal(run.status, 1, run.stderr);
			assert.match(run.stderr, message);
		}
		assert.equal(readFileSync(source, "utf8"), encode(session(cwd)));
	});
}
