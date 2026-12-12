// expect: identical
// C03 AbortSignal: listeners before/after abort, double abort, an aborted signal prevents a tool from starting.
function canon(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map((x) => canon(x)).join(",")}]`;
	if (v !== null && typeof v === "object") {
		const rec = v as Record<string, unknown>;
		const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(rec[k])}`).join(",")}}`;
	}
	if (v === undefined) return '"<undefined>"';
	return JSON.stringify(v);
}
function emit(step: string, data: unknown): void {
	console.log(`{"step":${JSON.stringify(step)},"data":${canon(data)}}`);
}
function reasonInfo(r: unknown): unknown {
	if (r instanceof Error) return { name: r.name, message: r.message, isDOMException: r instanceof DOMException };
	return { value: String(r), type: typeof r };
}

async function runTool(name: string, signal: AbortSignal, log: string[]): Promise<string> {
	if (signal.aborted) {
		log.push(`${name}:not-started`);
		throw new Error(`${name} aborted before start`);
	}
	log.push(`${name}:started`);
	return new Promise<string>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			log.push(`${name}:finished`);
			resolve(`${name}:ok`);
		}, 30);
		function onAbort(): void {
			clearTimeout(timer);
			log.push(`${name}:aborted-midway`);
			reject(new Error(`${name} aborted`));
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function main(): Promise<void> {
	// 1. listener before abort, onabort, listener after abort, double abort
	const ac = new AbortController();
	const s = ac.signal;
	const log: string[] = [];
	s.addEventListener("abort", (ev) => log.push(`before:${ev.type}:${String(ev.target === s)}`));
	s.onabort = () => log.push("onabort");
	const once = () => log.push("once");
	s.addEventListener("abort", once, { once: true });
	const removed = () => log.push("removed-should-not-run");
	s.addEventListener("abort", removed);
	s.removeEventListener("abort", removed);
	const initial = { aborted: s.aborted, reason: s.reason === undefined };
	ac.abort();
	const firstReason = s.reason;
	s.addEventListener("abort", () => log.push("after-should-not-run"));
	ac.abort(new Error("second"));
	emit("basic", { initial, log, aborted: s.aborted, reason: reasonInfo(s.reason), sameReason: s.reason === firstReason });

	// 2. custom reasons
	const ac2 = new AbortController();
	ac2.abort("string-reason");
	const ac3 = new AbortController();
	ac3.abort(new RangeError("custom"));
	emit("reasons", { str: reasonInfo(ac2.signal.reason), err: reasonInfo(ac3.signal.reason), staticAbort: reasonInfo(AbortSignal.abort().reason) });

	// 3. throwIfAborted
	let thrown: unknown = "none";
	try {
		ac3.signal.throwIfAborted();
	} catch (e) {
		thrown = { same: e === ac3.signal.reason, info: reasonInfo(e) };
	}
	let notThrown = "none";
	try {
		new AbortController().signal.throwIfAborted();
		notThrown = "no-throw";
	} catch {
		notThrown = "threw";
	}
	emit("throwIfAborted", { thrown, notThrown });

	// 4. listener that throws does not stop the others
	const ac4 = new AbortController();
	const l4: string[] = [];
	process.on("uncaughtException", (e: unknown) => l4.push(`uncaught:${e instanceof Error ? e.message : String(e)}`));
	ac4.signal.addEventListener("abort", () => {
		l4.push("first");
		throw new Error("listener-boom");
	});
	ac4.signal.addEventListener("abort", () => l4.push("second"));
	ac4.abort();
	await new Promise((r) => setTimeout(r, 5));
	emit("throwing-listener", { l4 });

	// 5. tool start gating and mid-run abort
	const toolLog: string[] = [];
	const pre = new AbortController();
	pre.abort();
	const r1 = await runTool("pre", pre.signal, toolLog).catch((e: unknown) => (e instanceof Error ? e.message : "?"));
	const mid = new AbortController();
	const p = runTool("mid", mid.signal, toolLog);
	setTimeout(() => mid.abort(), 5);
	const r2 = await p.catch((e: unknown) => (e instanceof Error ? e.message : "?"));
	const r3 = await runTool("free", new AbortController().signal, toolLog);
	emit("tools", { r1, r2, r3, toolLog });

	// 6. AbortSignal.any and AbortSignal.timeout
	const a = new AbortController();
	const b = new AbortController();
	const any = AbortSignal.any([a.signal, b.signal]);
	const anyLog: string[] = [];
	any.addEventListener("abort", () => anyLog.push("any-fired"));
	b.abort(new Error("from-b"));
	a.abort(new Error("from-a"));
	const pre2 = AbortSignal.any([AbortSignal.abort("already")]);
	emit("any", { anyLog, reason: reasonInfo(any.reason), preAborted: pre2.aborted, preReason: reasonInfo(pre2.reason) });

	const t = AbortSignal.timeout(10);
	const tBefore = t.aborted;
	// AbortSignal.timeout's timer does not keep the process alive (unref'd in Node), so a ref'd guard timer does.
	const fired = await new Promise<string>((resolve) => {
		const guard = setTimeout(() => resolve("guard"), 200);
		t.addEventListener("abort", () => {
			clearTimeout(guard);
			resolve("abort-event");
		}, { once: true });
	});
	emit("timeout", { fired, tBefore, after: t.aborted, reason: reasonInfo(t.reason) });
}

main().catch((e) => emit("fatal", e instanceof Error ? e.message : String(e)));
