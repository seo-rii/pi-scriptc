// expect: build-fails SC2020
// C11 worker_threads: a worker evaluates code and posts messages back; exit code and message order are observed.
// worker_threads is outside scriptc's native subset (it would need a Node island). The repository's native profile
// runs without islands, so the expected native outcome is a refused build; the Node side documents the behaviour.
import { Worker } from "node:worker_threads";

function emit(step: string, data: unknown): void {
	console.log(JSON.stringify({ step, data }));
}

const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
parentPort.on("message", (m) => {
	if (m === "stop") { parentPort.close(); return; }
	parentPort.postMessage({ echo: m, doubled: m * workerData.factor });
});
parentPort.postMessage({ ready: true });
`;

async function main(): Promise<void> {
	const worker = new Worker(workerSource, { eval: true, workerData: { factor: 2 } });
	const messages: string[] = [];
	const done = new Promise<number>((resolve) => worker.on("exit", (code: number) => resolve(code)));
	await new Promise<void>((resolve) => {
		worker.on("message", (m: unknown) => {
			messages.push(JSON.stringify(m));
			if (messages.length === 1) {
				for (const n of [1, 2, 3]) worker.postMessage(n);
			}
			if (messages.length === 4) resolve();
		});
	});
	worker.postMessage("stop");
	const exitCode = await done;
	emit("worker", { messages, exitCode });

	// A throwing worker surfaces an 'error' event and a non-zero exit code.
	const bad = new Worker("throw new RangeError('in worker')", { eval: true });
	const errName = await new Promise<string>((resolve) => bad.on("error", (e: Error) => resolve(`${e.name}:${e.message}`)));
	const badExit = await new Promise<number>((resolve) => bad.on("exit", (code: number) => resolve(code)));
	emit("worker-error", { errName, badExit });
}

main().catch((e) => emit("fatal", e instanceof Error ? `${e.name}:${e.message}` : String(e)));
