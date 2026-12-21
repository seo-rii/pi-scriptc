// Offline integration tests for the build CLI and the workers it produces. Run after staging Pi.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { root, sha256File, startServer } from "./conformance/harness.mjs";

const cli = join(root, "scripts", "bundle.mjs");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));

function fixture(t) {
	const cwd = mkdtempSync(join(tmpdir(), "pi bundle-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const env = { ...process.env, HOME: cwd, USERPROFILE: cwd, PI_OFFLINE: "1", NO_COLOR: "1" };
	for (const key of ["INIT_CWD", "PI_PACKAGE_DIR", "PI_SCRIPTC_ROOT", "PI_SCRIPTC_OUT", "PI_SCRIPTC_NATIVE", "PI_SCRIPTC_NODE"]) {
		delete env[key];
	}
	function run(entry, args, { error, extraEnv } = {}) {
		const child = spawnSync(process.execPath, [entry, ...args], {
			cwd, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 60_000,
		});
		assert.ifError(child.error);
		assert.equal(child.signal, null);
		if (error) {
			assert.notEqual(child.status, 0, child.stdout);
			assert.match(child.stderr, error);
		} else {
			assert.equal(child.status, 0, child.stderr);
		}
		return child.stdout;
	}
	return { cwd, run };
}

test("bundle help and catalog are available from another directory, invalid options fail early", (t) => {
	const { cwd, run } = fixture(t);
	assert.match(run(cli, ["--help"]), /--dry-run/);
	const catalog = run(cli, ["--list"]);
	for (const name of ["word-count", "protected-paths", "permission-gate", "pirate"]) assert.ok(catalog.includes(name));
	run(cli, ["--no-such-flag"], { error: /--no-such-flag/ });
	run(cli, ["--out"], { error: /--out/ });
	run(cli, ["--node-only"], { error: /extension|usage/i });
	run(cli, ["--node-only", "-o", join(root, "out"), "word-count"], { error: /subdirectory/ });
	run(cli, ["--node-only", "-o", ".", "word-count"], {
		extraEnv: { npm_lifecycle_event: "bundle", INIT_CWD: cwd }, error: /overwrite/,
	});
	assert.deepEqual(readdirSync(cwd), []);
});

test("dry-run preserves positional and -e order, without importing extensions or creating output", (t) => {
	const { cwd, run } = fixture(t);
	writeFileSync(join(cwd, "local plugin.ts"), 'throw new Error("must not run");');
	const plan = run(cli, ["pirate", "-e", "demo=./local plugin.ts", "word-count", "--dry-run", "-o", "my worker"]);
	assert.match(plan, /pirate[\s\S]*demo[\s\S]*word-count/);
	assert.deepEqual(readdirSync(cwd), ["local plugin.ts"]);
});

test("an unrelated nonempty output directory is preserved", (t) => {
	const { cwd, run } = fixture(t);
	const output = join(cwd, "existing");
	mkdirSync(output);
	writeFileSync(join(output, "keep.txt"), "original");
	run(cli, ["--node-only", "-o", "existing", "word-count"], { error: /exist|empty|overwrite/i });
	assert.deepEqual(readdirSync(output), ["keep.txt"]);
	assert.equal(readFileSync(join(output, "keep.txt"), "utf8"), "original");
});

test("rebuilding replaces only an unchanged bundle after a successful build", (t) => {
	const { cwd, run } = fixture(t);
	const output = join(cwd, "deploy");
	const worker = join(output, "pi-worker.mjs");
	const manifest = join(output, "bundle.json");
	const flags = ["--node-only", "--out", "deploy"];
	const message = run(cli, [...flags, "word-count"]);
	assert.ok(message.includes(worker));
	assert.doesNotMatch(message, /\.pi-bundle-/);
	const original = sha256File(worker);
	writeFileSync(join(cwd, "broken.ts"), 'export { default } from "./missing-dependency.ts";');
	run(cli, [...flags, "./broken.ts"], { error: /missing-dependency/ });
	assert.equal(sha256File(worker), original);
	assert.deepEqual(json(manifest).extensions, ["word-count"]);
	run(cli, [...flags, "pirate"]);
	assert.deepEqual(json(manifest).extensions, ["pirate"]);
	assert.notEqual(sha256File(worker), original);
	const built = readFileSync(manifest, "utf8");
	writeFileSync(manifest, built.replace('"pirate"', '"my-extension"'));
	run(cli, [...flags, "word-count"], { error: /overwrite/i });
	assert.deepEqual(json(manifest).extensions, ["my-extension"]);
	writeFileSync(manifest, built);
	// npm --prefix launches scripts from the project, even if the user is inside the output directory.
	run(cli, ["--node-only", "--out", ".", "word-count"], {
		extraEnv: { npm_lifecycle_event: "bundle", INIT_CWD: output }, error: /overwrite/i,
	});
	writeFileSync(worker, "local changes");
	run(cli, [...flags, "word-count"], { error: /overwrite/i });
	assert.equal(readFileSync(worker, "utf8"), "local changes");
	assert.deepEqual(readdirSync(cwd).sort(), ["broken.ts", "deploy"]);
});

test("a Pi package can share a helper and use the checkout's dependencies from outside the checkout", (t) => {
	const { cwd, run } = fixture(t);
	const dir = join(cwd, "team package");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({
		type: "module", pi: { extensions: ["./src/first.ts", "./src/second.mjs"] },
	}));
	writeFileSync(join(dir, "helper.ts"), `
		import { Type } from "typebox";
		let index = 0;
		export function next() { return Type.Literal(++index).const; }
	`);
	for (const [file, index] of [["first.ts", 1], ["second.mjs", 2]]) {
		writeFileSync(join(dir, "src", file), `
			import { next } from "../helper.ts";
			if (next() !== ${index}) throw new Error("Package imports must share state in registration order");
			export default function extension() {}
		`);
	}
	run(cli, ["--node-only", "-o", "dist", "team package"]);
	rmSync(dir, { recursive: true });
	assert.match(run(join(cwd, "dist", "pi-worker.mjs"), ["--help"]), /first, second.*default: all/);
});

test("a standalone bundle embeds only its selected extensions and respects runtime overrides", async (t) => {
	const { cwd, run } = fixture(t);
	const source = join(cwd, "local plugin.ts");
	const helper = join(cwd, "marker.ts");
	const marker = "Custom bundle hook ran.";
	writeFileSync(helper, `export const marker = ${JSON.stringify(marker)};`);
	writeFileSync(source, `
		import { marker } from "./marker.ts";
		export default function (pi: any) {
			pi.on("before_agent_start", (event: any) => ({ systemPrompt: event.systemPrompt + "\\n" + marker }));
		}
	`);
	const names = ["word-count", "demo"];
	const output = join(cwd, "custom worker");
	const worker = join(output, "pi-worker.mjs");
	const registry = join(root, "extensions", "registry.ts");
	const before = readFileSync(registry, "utf8");
	run(cli, ["--node-only", "--out", output, "-e", "word-count", "demo=./local plugin.ts"]);
	assert.equal(readFileSync(registry, "utf8"), before);
	assert.ok(existsSync(join(output, "pi-package", "package.json")));
	const built = json(join(output, "bundle.json"));
	assert.equal(built.schema, "pi-scriptc/bundle@1");
	assert.equal(built.runtime, "node");
	assert.deepEqual(built.extensions, names);
	assert.match(run(worker, ["--help"]), /word-count, demo.*default: all/);
	mkdirSync(join(cwd, "scripts"));
	writeFileSync(join(cwd, "scripts", "bundle.mjs"), 'throw new Error("must not run a builder from cwd");');
	run(worker, ["bundle", "--dry-run", "word-count"], { error: /PI_SCRIPTC_ROOT/ });
	const plan = run(worker, ["bundle", "--dry-run", "again=./local plugin.ts"], { extraEnv: { PI_SCRIPTC_ROOT: root } });
	assert.match(plan, /again/);
	run(worker, ["bundle", "--dry-run", "missing.ts"], { extraEnv: { PI_SCRIPTC_ROOT: root }, error: /missing\.ts/ });
	rmSync(source);
	rmSync(helper);

	const cases = [
		[[], names],
		[["--no-extensions"], []],
		[["--no-extensions", "--static-extensions", "demo"], ["demo"]],
		[["--static-extensions", "word-count"], ["word-count"]],
		[["--static-extensions", "none"], []],
	];
	const server = await startServer([
		{ toolCalls: [{ id: "wc", name: "word_count", arguments: { text: "one two three\nfour" } }] },
		...cases.map(() => ({ text: ["done"] })),
	], cwd);
	try {
		const agent = join(cwd, "agent");
		mkdirSync(agent);
		const provider = { api: "openai-completions", baseUrl: server.baseUrl, apiKey: "fixture", models: [{ id: "model" }] };
		writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: provider } }));
		const extraEnv = {
			PI_CODING_AGENT_DIR: agent,
			PI_SCRIPTC_NODE: join(cwd, "missing-node"),
			PI_SCRIPTC_EXT_HOST: join(cwd, "missing-host"),
		};
		for (const [i, [args, expected]] of cases.entries()) {
			const manifest = join(cwd, "run-" + i + ".json");
			const flags = ["--provider", "fixture", "--model", "model", "--no-session", "--no-mcp", "--run-manifest", manifest];
			assert.equal(run(worker, [...flags, ...args, "-p", "bundle"], { extraEnv }).trim(), "done");
			assert.deepEqual(json(manifest).extensions, { static: expected, dynamic: [], dynamicHost: null });
		}
		const requests = await server.requests();
		assert.equal(requests.length, cases.length + 1);
		assert.equal(requests[1].body.messages.at(-1).content, "4 words, 2 lines, 18 characters");
		for (const [i, { body }] of requests.entries()) {
			const expected = cases[Math.max(i - 1, 0)][1];
			assert.equal(body.messages[0].content.includes(marker), expected.includes("demo"));
			assert.equal(body.tools.some((tool) => tool.function.name === "word_count"), expected.includes("word-count"));
		}
	} finally {
		server.stop();
	}
});
