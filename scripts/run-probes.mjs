#!/usr/bin/env node
// Runs every probes/c*.ts through scripts/compare.sh, one at a time, and checks the outcome against the probe's
// declared expectation (a leading `// expect: ...` comment):
//   // expect: identical                 (default) Node and native stdout and exit codes match
//   // expect: build-fails SC8005        the native build fails and its log contains the code (code optional)
//   // expect: diverges <reason>         both build, outputs differ
// Writes out/probes/report.json and prints a table. Exit code 0 only when every probe matches its expectation.
// Usage: node scripts/run-probes.mjs [name-filter...]
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const probesDir = join(root, "probes");
const filters = process.argv.slice(2);

function parseExpect(source) {
	for (const line of source.split("\n").slice(0, 5)) {
		const m = /^\/\/\s*expect:\s*(identical|build-fails|diverges)\b\s*(.*)$/.exec(line.trim());
		if (m) return { kind: m[1], detail: m[2].trim() };
	}
	return { kind: "identical", detail: "" };
}

function runningBuilds() {
	const r = spawnSync("pgrep", ["-fc", "scriptc build"], { encoding: "utf8" });
	return Number.parseInt(r.stdout.trim(), 10) || 0;
}

// Memory is limited: do not start a native build while two others are running.
function waitForBuildSlot() {
	let waited = 0;
	while (runningBuilds() >= 2) {
		if (waited === 0) process.stderr.write("waiting: two scriptc builds already running\n");
		spawnSync("sleep", ["10"]);
		waited += 10;
	}
}

function diagnosticCodes(text) {
	return [...new Set(text.match(/\bSC\d{4}\b/g) ?? [])];
}

const probes = readdirSync(probesDir)
	.filter((f) => /^c.*\.ts$/.test(f))
	.filter((f) => filters.length === 0 || filters.some((x) => f.includes(x)))
	.sort();

const results = [];
for (const file of probes) {
	const name = file.replace(/\.ts$/, "");
	const expect = parseExpect(readFileSync(join(probesDir, file), "utf8"));
	waitForBuildSlot();
	process.stderr.write(`running ${name} ...\n`);
	const started = Date.now();
	const r = spawnSync(join(root, "scripts/compare.sh"), [join("probes", file)], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	const seconds = Math.round((Date.now() - started) / 100) / 10;
	const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
	const exit = r.status ?? -1;
	let actual;
	if (exit === 0) actual = "identical";
	else if (exit === 1) actual = "diverges";
	else if (exit === 3) actual = "build-fails";
	else if (exit === 2) actual = "node-build-fails";
	else actual = `error(exit ${exit})`;

	const buildLog = join(root, "out/native", `${name}.build.txt`);
	const codes = actual === "build-fails" && existsSync(buildLog) ? diagnosticCodes(readFileSync(buildLog, "utf8")) : [];
	let pass = actual === expect.kind;
	if (pass && expect.kind === "build-fails" && /^SC\d{4}$/.test(expect.detail.split(/\s+/)[0] ?? "")) {
		pass = codes.includes(expect.detail.split(/\s+/)[0]);
	}
	const lines = output.split("\n").filter((l) => l.length > 0);
	results.push({
		probe: name,
		expect: expect.detail ? `${expect.kind} ${expect.detail}` : expect.kind,
		actual,
		pass,
		exit,
		codes,
		seconds,
		summary: lines.slice(0, 12).map((l) => l.slice(0, 300)),
	});
}

mkdirSync(join(root, "out/probes"), { recursive: true });
writeFileSync(join(root, "out/probes/report.json"), `${JSON.stringify({ probes: results }, null, 2)}\n`);

const pad = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n));
console.log(`${pad("probe", 26)} ${pad("expect", 40)} ${pad("actual", 18)} result`);
for (const r of results) {
	const actual = r.codes.length > 0 ? `${r.actual} ${r.codes.join(",")}` : r.actual;
	console.log(`${pad(r.probe, 26)} ${pad(r.expect, 40)} ${pad(actual, 18)} ${r.pass ? "PASS" : "FAIL"}`);
}
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} probes match their expectation; report: out/probes/report.json`);
for (const r of failed) console.log(`\n--- ${r.probe} (expected ${r.expect}, got ${r.actual})\n${r.summary.join("\n")}`);
process.exit(failed.length === 0 ? 0 : 1);
