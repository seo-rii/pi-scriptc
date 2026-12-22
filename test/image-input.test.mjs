// Exercise both image paths through the real workers and the local OpenAI fixture.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { binaries, startServer } from "./conformance/harness.mjs";

function samples() {
	const pixels = new PhotonImage(new Uint8Array(8 * 4 * 4).fill(213), 8, 4);
	try {
		return {
			png: Buffer.from(pixels.get_bytes()),
			jpeg: Buffer.from(pixels.get_bytes_jpeg(80)),
			webp: Buffer.from(pixels.get_bytes_webp()),
			gif: Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"),
		};
	} finally {
		pixels.free();
	}
}

const images = samples();
// Uncompressed 1x1, 24-bit BMP.
const bmp = Buffer.from("424d3a0000000000000036000000280000000100000001000000010018000000000004000000000000000000000000000000000000000000ff00", "hex");

async function run(t, runtime, files, { read, resize, node } = {}) {
	const work = mkdtempSync(join(tmpdir(), "pi-image-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const turns = read ? [{ toolCalls: [{ name: "read", id: "1", arguments: { path: "sample.png" } }] }] : [];
	turns.push({ text: ["done"] });
	const server = await startServer(turns, work);
	t.after(() => server.stop());
	const model = { id: "vision", input: ["text", "image"], inputLimits: { images: { resize } } };
	const fixture = { baseUrl: server.baseUrl, api: "openai-completions", apiKey: "fixture", models: [model] };
	writeFileSync(join(work, "models.json"), JSON.stringify({ providers: { fixture } }));
	const args = ["-p", "--no-session", "--no-extensions", "--no-context-files", "--provider", "fixture", "--model", "vision"];
	for (const [type, bytes] of Object.entries(files)) {
		writeFileSync(join(work, "sample." + type), bytes);
		args.push("@sample." + type);
	}
	args.push("Describe the attachments");
	if (runtime === "node") args.unshift(binaries.node);
	const result = spawnSync(runtime === "node" ? process.execPath : binaries.native, args, {
		cwd: work,
		env: {
			...process.env,
			HOME: work, USERPROFILE: work, PI_CODING_AGENT_DIR: work, PI_OFFLINE: "1", NO_COLOR: "1",
			PI_SCRIPTC_NODE: node ? process.execPath : join(work, "no-node"),
		},
		encoding: "utf8",
		timeout: 20_000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const requests = await server.requests();
	assert.equal(requests.length, turns.length);
	return requests.map((request) => request.body.messages.at(-1).content);
}

function urls(content) {
	return content.filter((c) => c.type === "image_url").map((c) => c.image_url.url);
}

for (const runtime of ["node", "native"]) {
	const skip = !existsSync(binaries[runtime]) && !(runtime === "native" && process.env.PI_SCRIPTC_REQUIRE_NATIVE === "1");

	test(`${runtime} forwards all four inline formats and read results unchanged with no Node helper`, { skip }, async (t) => {
		const [input, tool] = await run(t, runtime, images, { read: true });
		const expected = Object.entries(images).map(([type, bytes]) => `data:image/${type};base64,${bytes.toString("base64")}`);
		assert.deepEqual(urls(input), expected);
		assert.deepEqual(urls(tool), [expected[0]]);
	});

	test(`${runtime} forwards a lossless WebP shorter than the lossy image header without Node`, { skip }, async (t) => {
		// Transparent 1x1 VP8L image, 28 bytes including the RIFF header.
		const data = "UklGRhQAAABXRUJQVlA4TAgAAAAvAAAAEIiICA==";
		const [input] = await run(t, runtime, { webp: Buffer.from(data, "base64") });
		assert.deepEqual(urls(input), ["data:image/webp;base64," + data]);
	});

	test(`${runtime} loads packaged Photon only for conversion and model-specific resizing`, { skip }, async (t) => {
		const resize = { maxWidth: 4, maxHeight: 4, maxBytes: 512 };
		const [input] = await run(t, runtime, { png: images.png, bmp }, { resize, node: true });
		assert.equal(urls(input).length, 2);
		assert.match(input[0].text, /original 8x4, displayed at 4x2/);
		assert.match(input[0].text, /converted from image\/bmp to image\/png/);
		for (const [index, url] of urls(input).entries()) {
			assert.match(url, /^data:image\/png;base64,/);
			const payload = url.split(",")[1];
			assert.ok(payload.length < resize.maxBytes);
			const bytes = Buffer.from(payload, "base64");
			assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], index === 0 ? [4, 2] : [1, 1]);
		}
	});

	test(`${runtime} omits oversized images when conversion fails or Node is absent`, { skip }, async (t) => {
		for (const node of [false, true]) {
			const [input] = await run(t, runtime, { png: images.png }, { resize: { maxBytes: 4 }, node });
			assert.deepEqual(urls(input), []);
			assert.match(input[0].text, /Image omitted/);
		}
	});
}
