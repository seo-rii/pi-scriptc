// Store complete rounds between launches. The benchmark reruns its correctness checks before taking more samples.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** A new process has cold caches. Warm them again only for passes that still need samples. */
export function* roundNumbers(warmup, count, done) {
	assert.ok(done >= 0 && done <= count);
	if (done === count) return;
	for (let i = -warmup; i < 0; i++) yield i;
	for (let i = done; i < count; i++) yield i;
}

export function openCheckpoint(output, work, inputs, scenarios) {
	const file = output + ".partial";
	const temp = join(work, "checkpoint");
	const signature = digest([inputs, scenarios.map(({ name, setups }) => [name, setups])]);
	const existing = fs.lstatSync(file, { throwIfNoEntry: false });
	let saved;
	if (existing) {
		assert.ok(existing.isFile(), "Expected a regular checkpoint file");
		const { data, checksum } = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal(digest(data), checksum, "Checkpoint checksum mismatch");
		assert.equal(data.signature, signature, "Benchmark inputs changed since checkpoint");
		saved = data;
	}
	let reference;
	return {
		previous: saved?.report,
		current: saved?.current,
		check(references) {
			reference = digest([...references]);
			if (this.current) assert.equal(reference, saved.reference, "Checked outputs changed since checkpoint");
			this.current = undefined;
		},
		save(report, current) {
			const data = { signature, report, current, reference };
			fs.writeFileSync(temp, JSON.stringify({ data, checksum: digest(data) }), { flag: "wx", flush: true });
			fs.renameSync(temp, file);
		},
		finish() {
			fs.unlinkSync(file);
		},
	};
}
