// What each release variant has and leaves out (scripts/variants.mjs). By default this builds the Node workers of all
// reduced variants. With PI_SCRIPTC_OUT it tests that build instead, including its native worker.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { variants } from "../scripts/variants.mjs";
import { binaries, nativeVariant, outDir, root, runTerminal, startServer } from "./conformance/harness.mjs";

const builds = [];
if (process.env.PI_SCRIPTC_OUT) {
	const required = process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1";
	for (const runtime of ["node", "native"]) {
		if (existsSync(binaries[runtime]) || (required && runtime === "native")) {
			builds.push({ name: nativeVariant(), runtime, out: outDir, worker: binaries[runtime] });
		}
	}
} else {
	const work = mkdtempSync(join(tmpdir(), "pi-variants-"));
	after(() => rmSync(work, { recursive: true, force: true }));
	for (const name of Object.keys(variants).filter((variant) => variant !== "full")) {
		const out = join(work, name);
		execFileSync(process.execPath, [join(root, "scripts/build-worker.mjs"), "--node-only", "--variant", name, "--out", out], {
			stdio: ["ignore", "ignore", "inherit"],
		});
		builds.push({ name, runtime: "node", out, worker: join(out, "node/pi-worker.mjs") });
	}
}

// util-linux script opens the pseudo-terminal.
const hasPty = process.platform === "linux" &&
	spawnSync("script", ["--version"], { encoding: "utf8" }).stdout?.includes("util-linux");
// Uncompressed 1x1, 24-bit BMP. No model takes this format, so it always needs a conversion.
const bmp = Buffer.from("424d3a0000000000000036000000280000000100000001000000010018000000000004000000000000000000000000000000000000000000ff00", "hex");

async function fixture(t, answers) {
	const home = mkdtempSync(join(tmpdir(), "pi variant-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const server = await startServer(answers.map((answer) => ({ text: [answer] })), home);
	t.after(() => server.stop());
	const agent = join(home, "agent");
	mkdirSync(agent);
	const provider = {
		baseUrl: server.baseUrl, api: "openai-completions", apiKey: "fixture",
		models: [{ id: "fixture-model", input: ["text", "image"] }],
	};
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: provider } }));
	// Record every start of the Node that the worker would use for its hosts.
	const started = join(home, "node-started");
	let node = process.execPath;
	if (process.platform !== "win32") {
		node = join(home, "node");
		writeFileSync(node, `#!/bin/sh\necho "$1" >> '${started}'\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
	}
	const env = {
		HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home,
		LANG: "C.UTF-8", NO_COLOR: "1", PI_CODING_AGENT_DIR: agent, PI_SCRIPTC_NODE: node, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
	};
	return { home, agent, env, server, started };
}

const model = ["--provider", "fixture", "--model", "fixture-model"];
const session = [...model, "--no-session", "--no-context-files", "--no-skills", "--no-mcp"];

for (const { name, runtime, out, worker } of builds) {
	const { terminal, nodeHosts } = variants[name];
	const label = `${name} (${runtime})`;
	const command = runtime === "node" ? [process.execPath, worker] : [worker];
	// The native worker finds the extension host next to itself. The Node worker shares that copy.
	const host = runtime === "node" ? { PI_SCRIPTC_EXT_HOST: join(out, "native/pi-ext-host.mjs") } : {};
	function run({ home, env }, args) {
		const result = spawnSync(command[0], [...command.slice(1), ...args], {
			cwd: home, env: { ...env, ...host }, encoding: "utf8", timeout: 30_000,
		});
		assert.ifError(result.error);
		return result;
	}

	test(`${label} ships the files it needs and describes itself in --help`, async (t) => {
		const dir = join(out, runtime);
		for (const file of ["dist/pi-cli-host.mjs", "dist/cli-host", "dist/image-host.cjs", "dist/photon"]) {
			assert.equal(existsSync(join(dir, "pi-package", file)), nodeHosts, file);
		}
		if (runtime === "native") {
			assert.equal(existsSync(join(dir, "pi-ext-host.mjs")), nodeHosts);
			// The worker reads ICU's data from this file, if it uses ICU at all.
			assert.equal(existsSync(join(dir, "icudt78l.dat")), readFileSync(worker).includes("icudt78l.dat"));
		}
		// A message from Pi's interactive mode. A worker without a terminal must not contain that module.
		assert.equal(readFileSync(worker).includes("To resume this session"), terminal);
		const { status, stdout, stderr } = run(await fixture(t, []), ["--help"]);
		assert.equal(status, 0, stderr);
		assert.equal(/--resume /.test(stdout), terminal, stdout);
		assert.equal(/--node-tui /.test(stdout), nodeHosts, stdout);
		assert.equal(/does not use Node/.test(stdout), !nodeHosts, stdout);
	});

	test(`${label} answers in print mode with a compiled extension and no Node`, async (t) => {
		const setup = await fixture(t, ["print-answer"]);
		const { status, stdout, stderr } = run(setup, [
			...session, "--no-extensions", "--static-extensions", "word-count", "-p", "hello",
		]);
		assert.equal(status, 0, stderr);
		assert.equal(stdout.trim(), "print-answer");
		const [{ body }] = await setup.server.requests();
		assert.ok(body.tools.some((tool) => tool.function.name === "word_count"));
		assert.ok(!existsSync(setup.started));
	});

	const line = `${runtime === "node" ? `'${process.execPath}' ` : ""}'${worker}'`;
	if (terminal) {
		test(`${label} opens the terminal and the session picker without Node`, { skip: !hasPty }, async (t) => {
			const { home, env, server, started } = await fixture(t, ["terminal-answer"]);
			const args = `${line} ${model.join(" ")} --no-extensions`;
			await runTerminal(`${args} question-one`, [["terminal-answer", "\x04"]], { cwd: home, env });
			await runTerminal(`${args} --resume`, [["question-one", "\x1b"]], { cwd: home, env });
			assert.equal((await server.requests()).length, 1);
			assert.ok(!existsSync(started));
		});
	} else {
		test(`${label} explains that it has no terminal`, { skip: !hasPty }, async (t) => {
			const setup = await fixture(t, ["upstream-answer"]);
			for (const [args, message] of [
				["", /This build has no terminal UI\. Use -p/],
				["--resume", /This build has no session picker\. Use --continue/],
			]) {
				const result = spawnSync("script", ["-qefc", `${line} ${args}`, "/dev/null"], {
					cwd: setup.home, env: setup.env, encoding: "utf8", timeout: 30_000,
				});
				assert.match(result.stdout, message);
				assert.equal(result.status, 1);
			}
			assert.ok(!existsSync(setup.started));
			// Pi's own CLI has a terminal and runs under Node.
			if (nodeHosts) {
				await runTerminal(`${line} --node-tui ${session.join(" ")} --no-extensions hello`, [["upstream-answer", "\x04"]], {
					cwd: setup.home, env: setup.env,
				});
				assert.ok(existsSync(setup.started));
			}
		});
	}

	if (nodeHosts) {
		test(`${label} runs dynamic extensions, the model list and image conversion under Node`, async (t) => {
			const setup = await fixture(t, ["dynamic-answer"]);
			writeFileSync(join(setup.home, "dynamic.ts"), `export default (pi: any) => pi.on("before_agent_start", (e: any) => ({ systemPrompt: e.systemPrompt + " DYNAMIC_MARKER" }));\n`);
			writeFileSync(join(setup.home, "image.bmp"), bmp);
			const answer = run(setup, [...session, "-e", "./dynamic.ts", "-p", "@image.bmp", "hello"]);
			assert.equal(answer.status, 0, answer.stderr);
			assert.equal(answer.stdout.trim(), "dynamic-answer");
			const [{ body }] = await setup.server.requests();
			assert.match(body.messages[0].content, /DYNAMIC_MARKER/);
			assert.ok(body.messages.at(-1).content.some((part) => part.type === "image_url"));
			const models = run(setup, ["--list-models", "fixture"]);
			assert.equal(models.status, 0, models.stderr);
			assert.match(models.stdout, /fixture-model/);
		});
	} else {
		test(`${label} refuses what needs Node and never starts it`, async (t) => {
			const setup = await fixture(t, ["image-answer"]);
			writeFileSync(join(setup.home, "dynamic.ts"), "export default () => {};\n");
			writeFileSync(join(setup.home, "image.bmp"), bmp);
			for (const [args, message] of [
				[["auth", "check"], /does not include the Node CLI/],
				[["--list-models"], /does not include the Node CLI/],
				[["bundle", "word-count"], /does not use Node/],
				[["plugin", "build", "word-count"], /npm run plugin/],
				[[...session, "-e", "./dynamic.ts", "-p", "hello"], /dynamic\.ts": .*only as native plugins/],
			]) {
				const { status, stdout, stderr } = run(setup, args);
				assert.equal(status, 1, `${args}: ${stdout}${stderr}`);
				assert.match(stderr, message);
			}
			const image = run(setup, [...session, "--no-extensions", "-p", "@image.bmp", "hello"]);
			assert.equal(image.status, 0, image.stderr);
			assert.equal(image.stdout.trim(), "image-answer");
			assert.match(image.stderr, /This build cannot resize or convert images/);
			const requests = await setup.server.requests();
			assert.equal(requests.length, 1);
			assert.doesNotMatch(JSON.stringify(requests[0].body.messages), /image_url/);

			// Without a chosen model, a saved OAuth account selects Pi's own CLI.
			writeFileSync(join(setup.agent, "auth.json"), JSON.stringify({
				"openai-codex": { type: "oauth", access: "test-access", refresh: "test-refresh", expires: 1 },
			}));
			const oauth = run(setup, ["-p", "hello"]);
			assert.equal(oauth.status, 1);
			assert.match(oauth.stderr, /saved OAuth accounts\. Select a model with an API key/);
			assert.ok(!existsSync(setup.started));
		});
	}
}
