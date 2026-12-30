// Conformance harness: run the Node worker (out/node/pi-worker.mjs) and the native worker (out/native/pi-native)
// on the same scenario against the local OpenAI-compatible fixture server, then compare what matters: the event
// stream, the requests the provider received, the files left in the working directory and the session file.
//
// Everything the harness needs is in this file and plain Node (>= 22): it runs the same on Linux and Windows.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const isWindows = process.platform === "win32";
// PI_SCRIPTC_OUT: a build-worker.mjs --out directory other than out/ (parallel work trees).
export const outDir = process.env.PI_SCRIPTC_OUT ? path.resolve(process.env.PI_SCRIPTC_OUT) : path.join(root, "out");
export const binaries = {
	node: path.join(outDir, "node", "pi-worker.mjs"),
	native: path.join(outDir, "native", isWindows ? "pi-native.exe" : "pi-native"),
	extHost: path.join(outDir, "native", "pi-ext-host.mjs"),
};

/** The variant (scripts/variants.mjs) of the native build, or of a release archive unpacked in its place. */
export function nativeVariant() {
	const file = ["build.json", "BUILD-INFO.json"].map((name) => path.join(outDir, "native", name)).find((name) => fs.existsSync(name));
	return file ? JSON.parse(fs.readFileSync(file, "utf8")).variant : "full";
}

export function sha256File(file) {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Start the fixture server on an ephemeral port with the given scripted turns. */
export async function startServer(turns, work, checkpoint) {
	const scriptFile = path.join(work, "turns.json");
	fs.writeFileSync(scriptFile, JSON.stringify(turns));
	const args = [path.join(root, "test", "fixtures", "openai-server.mjs"), "--script", scriptFile];
	if (checkpoint) args.push("--checkpoint", checkpoint);
	const child = spawn(process.execPath, args, {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const port = await new Promise((resolve, reject) => {
		let buffered = "";
		child.stdout.on("data", (chunk) => {
			buffered += chunk;
			const match = /"port":(\d+)/.exec(buffered);
			if (match) resolve(Number(match[1]));
		});
		child.on("exit", (code) => reject(new Error(`fixture server exited with ${code}`)));
	});
	return {
		port,
		baseUrl: `http://127.0.0.1:${port}/v1`,
		async requests() {
			const response = await fetch(`http://127.0.0.1:${port}/__requests`);
			return response.json();
		},
		stop() {
			child.kill();
		},
	};
}

function writeAgentDir(agentDir, baseUrl, { settings, modelCompat, providerConfig }) {
	fs.mkdirSync(agentDir, { recursive: true });
	if (settings) fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings));
	fs.writeFileSync(
		path.join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					baseUrl,
					api: "openai-completions",
					apiKey: "fixture-key",
					models: [
						{
							id: "fixture-model",
							contextWindow: 32000,
							maxTokens: 1024,
							...(modelCompat ? { compat: modelCompat } : {}),
						},
					],
					...providerConfig,
				},
			},
		}),
	);
}

/** Split stdout into JSONL records on LF only (RPC framing rule: U+2028/U+2029 are not separators). */
function parseRecords(text) {
	const records = [];
	for (const line of text.split("\n")) {
		const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (trimmed.length === 0) continue;
		try {
			records.push(JSON.parse(trimmed));
		} catch {
			records.push({ unparsedLine: trimmed });
		}
	}
	return records;
}

function listFiles(dir, base = dir) {
	const out = {};
	if (!fs.existsSync(dir)) return out;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		const full = path.join(dir, entry.name);
		const rel = path.relative(base, full).split(path.sep).join("/");
		if (entry.isDirectory()) Object.assign(out, listFiles(full, base));
		else out[rel] = fs.readFileSync(full, "utf8");
	}
	return out;
}

/**
 * Run one worker build on a scenario.
 * scenario: { name, turns, args, files?, agentFiles?, settings?, rpc?: [{ send, until? }], timeoutMs?, steps?: [{ args, rpc?, terminal? }] }
 * A step with `terminal` runs in a pseudo-terminal and sends its keys. See runTerminal.
 * files are written to the working directory, agentFiles to the agent directory. "{cwd}" in their JSON strings is the working directory.
 * An rpc `send` may be a function of the records seen so far (to answer an extension_ui_request by id).
 * `until` matches only new records after that send. rpcMs measures each send through its matching record.
 * The stock Pi CLI has its own Node entry point and does not accept the worker's --run-manifest flag.
 */
export async function runScenario(runtime, scenario, workRoot, watchRss, {
	nodeEntry = binaries.node, nativeEntry = binaries.native, nodeExe = process.execPath, prefix = [], checkpoint, manifest = true, env,
} = {}) {
	const work = path.join(workRoot, scenario.name, runtime);
	fs.rmSync(work, { recursive: true, force: true });
	const cwd = path.join(work, "cwd");
	const agentDir = path.join(work, "agent");
	const sessionDir = path.join(work, "sessions");
	fs.mkdirSync(cwd, { recursive: true });
	const cwdInJson = JSON.stringify(fs.realpathSync(cwd)).slice(1, -1);
	const writeFiles = (dir, files) => {
		for (const [file, content] of Object.entries(files ?? {})) {
			fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
			fs.writeFileSync(path.join(dir, file), content.replaceAll("{cwd}", cwdInJson));
		}
	};
	writeFiles(cwd, scenario.files);
	const server = await startServer(scenario.turns, work, checkpoint);
	writeAgentDir(agentDir, server.baseUrl, scenario);
	writeFiles(agentDir, scenario.agentFiles);
	const runs = [];
	let requests = null;
	try {
		for (const [index, step] of (scenario.steps ?? [{ args: scenario.args, rpc: scenario.rpc }]).entries()) {
			const manifestFile = path.join(work, `run-manifest-${index}.json`);
			const args = [
				...(manifest ? ["--run-manifest", manifestFile] : []),
				"--provider",
				"fixture",
				"--model",
				"fixture-model",
				...step.args.map((arg) => arg.replaceAll("{sessionDir}", sessionDir).replaceAll("{root}", root)),
			];
			// Optional measurement tools wrap only the worker, never the fixture server.
			const worker = runtime === "native" ? [nativeEntry] : [nodeExe, nodeEntry];
			const [command, ...commandArgs] = [...prefix, ...worker, ...args];
			runs.push(await runProcess(command, commandArgs, {
				cwd, agentDir, step, timeoutMs: scenario.timeoutMs ?? 60_000, watchRss, env,
				group: prefix.length > 0 && process.platform === "linux",
			}));
			runs[runs.length - 1].manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, "utf8")) : null;
			fs.writeFileSync(path.join(work, `stdout-${index}.jsonl`), runs[runs.length - 1].stdout);
			fs.writeFileSync(path.join(work, `stderr-${index}.txt`), runs[runs.length - 1].stderr);
		}
		requests = await server.requests();
	} finally {
		server.stop();
	}
	const sessions = listFiles(sessionDir);
	return { work, cwd, agentDir, runs, requests, files: listFiles(cwd), sessions };
}

/**
 * Run a shell command in a 120x40 pseudo-terminal, using the util-linux `script` command.
 * steps: [[text, keys, beforeSend?]]. Each step waits for its text, ignoring output that an earlier step matched,
 * waits for the optional callback (e.g. to replace files), then sends the keys.
 * An empty text waits for any new output, so single keys are drawn one at a time. After the last step the
 * command must exit with 0 and leave the terminal settings as they were, including echo and line editing.
 * The command gets env.PATH. `script` and `stty` come from the caller's own PATH.
 */
export async function runTerminal(command, steps, { cwd, env, timeoutMs = 25_000 }) {
	const shell = [
		"stty cols 120 rows 40",
		"before=$(stty -g)",
		`PATH="$COMMAND_PATH" ${command}`,
		"status=$?",
		'[ "$(stty -g)" = "$before" ] || { echo "Terminal settings changed"; exit 125; }',
		'exit "$status"',
	].join("\n");
	const child = spawn("script", ["-qefc", shell, "/dev/null"], {
		cwd,
		env: { ...env, PATH: process.env.PATH, COMMAND_PATH: env.PATH, SHELL: "/bin/sh", TERM: "xterm-256color" },
		timeout: timeoutMs,
	});
	let output = "";
	let start = 0;
	let step = 0;
	let stepError;
	let sending = false;
	child.stdout.setEncoding("utf8").on("data", async (chunk) => {
		output += chunk;
		// Match across writes and cursor movement, but never match a previous turn.
		if (!sending && step < steps.length && stripVTControlCharacters(output.slice(start)).includes(steps[step][0])) {
			sending = true;
			const [, keys, beforeSend] = steps[step++];
			try {
				if (beforeSend) await beforeSend();
				start = output.length;
				child.stdin.write(keys);
				sending = false;
			} catch (error) {
				stepError = error;
				child.kill();
			}
		}
	});
	child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
	const [code] = await once(child, "close");
	if (stepError) throw stepError;
	const display = stripVTControlCharacters(output);
	const diagnostic = `Waiting for ${steps[step]?.[0] ?? "exit"}\n${display.slice(-1500)}`;
	assert.equal(code, 0, diagnostic);
	assert.ok(!child.killed, diagnostic);
	assert.equal(step, steps.length, diagnostic);
	return display;
}

async function runProcess(command, args, { cwd, agentDir, step, timeoutMs, watchRss, env, group }) {
	if (step.terminal) {
		const line = [command, ...args].map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
		const started = performance.now();
		const stdout = await runTerminal(line, step.terminal, {
			cwd,
			env: { ...(env ?? process.env), PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", COLORTERM: "truecolor" },
			timeoutMs,
		});
		return { exitCode: 0, signal: null, stdout, stderr: "", records: [], wallMs: performance.now() - started, rpcMs: [] };
	}
	const started = performance.now();
	const child = spawn(command, args, {
		cwd, detached: group,
		env: {
			...(env ?? {
				...process.env,
				PI_SCRIPTC_EXT_HOST: binaries.extHost,
				// PI_SCRIPTC_TEST_NODE: a wrapper for the sidecar's node, for debugging.
				PI_SCRIPTC_NODE: process.env.PI_SCRIPTC_TEST_NODE ?? process.execPath,
			}),
			PI_CODING_AGENT_DIR: agentDir,
			PI_OFFLINE: "1",
			NO_COLOR: "1",
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	const peakRss = watchRss?.(child);
	let stdout = "";
	let stderr = "";
	const waiters = [];
	const chunks = []; // When each part of stdout arrived: [length so far, time since the start].
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
		chunks.push([stdout.length, performance.now() - started]);
		for (const waiter of [...waiters]) waiter();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const timer = setTimeout(() => {
		// A measurement wrapper and the worker share the output pipes. Kill both on timeout.
		if (!group || !child.pid) return child.kill("SIGKILL");
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if (error.code !== "ESRCH") throw error;
		}
	}, timeoutMs);
	const exited = new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal, wallMs: performance.now() - started });
		});
	});

	const waitFor = (predicate, from) =>
		new Promise((resolve, reject) => {
			const check = () => {
				// Each turn emits agent_settled. Never match a previous turn or reparse its history.
				const end = stdout.lastIndexOf("\n") + 1;
				if (end <= from) return;
				const records = parseRecords(stdout.slice(from, end));
				from = end;
				if (records.some(predicate)) {
					waiters.splice(waiters.indexOf(check), 1);
					resolve();
				}
			};
			waiters.push(check);
			exited.then(() => reject(new Error(`process exited while waiting; stderr:\n${stderr.slice(-2000)}`)), reject);
			check();
		});

	const rpcMs = [];
	if (step.rpc) {
		for (const command of step.rpc) {
			const record = typeof command.send === "function" ? command.send(parseRecords(stdout)) : command.send;
			const line = `${JSON.stringify(record)}\n`;
			const from = stdout.length;
			const sent = performance.now();
			child.stdin.write(line);
			if (command.until) {
				await waitFor(command.until, from);
				rpcMs.push(performance.now() - sent);
			}
		}
	}
	child.stdin.end();
	const { code, signal, wallMs } = await exited;
	return { exitCode: code, signal, stdout, stderr, records: parseRecords(stdout), chunks, wallMs, rpcMs, peakRssKiB: peakRss?.() };
}

// ---- normalization --------------------------------------------------------------------------------------------

const HEX_ID = /^[0-9a-f]{8}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// wall_time_seconds: the bash tool's measured run time (structuredContent), rounded to 0.1 s, so it differs by run.
const VOLATILE_NUMBER_KEYS = new Set(["timestamp", "durationMs", "delayMs", "wallMs", "wall_time_seconds"]);

/**
 * Make two runs comparable: sorted keys (native JSON.stringify writes declared members first, see divergence D2),
 * work-dir paths replaced, ids renumbered in order of appearance, timestamps and durations masked.
 */
export function createNormalizer(work) {
	const ids = new Map();
	// A path also appears JSON-escaped inside a string (a tool result that is itself JSON): on Windows that doubles
	// its backslashes. The escaped forms go first, so the plain form cannot match inside one of them.
	const withEscaped = (forms) => {
		const escaped = forms.map((form) => JSON.stringify(form).slice(1, -1)).filter((form) => !forms.includes(form));
		return [...new Set([...escaped, ...forms])];
	};
	const workForms = withEscaped([work, work.split(path.sep).join("/"), fs.realpathSync(work)]);
	const packageForms = withEscaped(
		["node", "native"].flatMap((runtime) => {
			const dir = path.join(outDir, runtime, "pi-package");
			return [dir, dir.split(path.sep).join("/")];
		}),
	);
	const normalizeString = (value) => {
		if (UUID.test(value) || HEX_ID.test(value)) {
			if (!ids.has(value)) ids.set(value, `<id${ids.size}>`);
			return ids.get(value);
		}
		let out = value;
		for (const form of workForms) out = out.split(form).join("<work>");
		// Each artifact reads Pi's package files from its own pi-package/ (src/worker/package-dir.ts).
		for (const form of packageForms) out = out.split(form).join("<pi-package>");
		// The fixture server listens on an ephemeral port, different in each run.
		out = out.replace(/http:\/\/127\.0\.0\.1:\d+/g, "<server>");
		out = out.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<iso>");
		out = out.replace(/<work>[^"\s]*\.jsonl/g, (match) => match.replace(/[^/\\]+\.jsonl$/, "<session>.jsonl"));
		return out;
	};
	const normalize = (value, key) => {
		if (Array.isArray(value)) return value.map((item) => normalize(item));
		if (value !== null && typeof value === "object") {
			const out = {};
			for (const k of Object.keys(value).sort()) {
				if (value[k] === undefined) continue;
				out[k] = normalize(value[k], k);
			}
			return out;
		}
		if (key && VOLATILE_NUMBER_KEYS.has(key) && (typeof value === "number" || typeof value === "string")) return `<${key}>`;
		if (typeof value === "string") return normalizeString(value);
		return value;
	};
	return normalize;
}

/** The comparable view of a scenario result. */
export function comparable(result, scenario) {
	const normalize = createNormalizer(result.work);
	const dropTypes = new Set(scenario.ignoreEventTypes ?? []);
	return {
		runs: result.runs.map((run) => ({
			exitCode: run.exitCode,
			records: normalize(run.records.filter((record) => !dropTypes.has(record.type))),
		})),
		requests: normalize(result.requests),
		files: normalize(result.files),
		sessions: normalize(Object.values(result.sessions).map((text) => parseRecords(text))),
	};
}

/** First differing path between two comparable values, for readable failures. */
export function firstDifference(a, b, at = "$") {
	if (Object.is(a, b)) return null;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
		return { at, node: a, native: b };
	}
	if (Array.isArray(a) !== Array.isArray(b)) return { at, node: a, native: b };
	const keys = Array.isArray(a)
		? Array.from({ length: Math.max(a.length, b.length) }, (_, i) => i)
		: [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
	for (const key of keys) {
		const diff = firstDifference(a[key], b[key], `${at}${Array.isArray(a) ? `[${key}]` : `.${key}`}`);
		if (diff) return diff;
	}
	return null;
}
