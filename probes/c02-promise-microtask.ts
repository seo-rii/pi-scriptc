// expect: identical
// C02 Promise and microtask: callback order, rejection propagation.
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
function errMsg(e: unknown): string {
	return e instanceof Error ? `${e.name}:${e.message}` : `non-error:${String(e)}`;
}
function tick(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 5));
}

async function main(): Promise<void> {
	// 1. sync code, microtasks, nextTick, timers
	const order: string[] = [];
	setTimeout(() => order.push("timeout"), 0);
	Promise.resolve().then(() => order.push("then1")).then(() => order.push("then2"));
	queueMicrotask(() => order.push("microtask"));
	process.nextTick(() => order.push("nextTick"));
	order.push("sync");
	await tick();
	emit("queue-order", order);

	// 2. interleaving of two async functions
	const inter: string[] = [];
	async function worker(tag: string, n: number): Promise<void> {
		for (let i = 0; i < n; i++) {
			inter.push(`${tag}${i}`);
			await null;
		}
	}
	await Promise.all([worker("a", 3), worker("b", 3)]);
	emit("interleave", inter);

	// 3. thenable adoption costs extra ticks
	const adopt: string[] = [];
	const thenable = { then(res: (v: string) => void): void { adopt.push("thenable.then"); res("T"); } };
	const p1 = Promise.resolve(thenable).then((v) => adopt.push(`adopted:${v}`));
	const p2 = Promise.resolve("plain").then((v) => adopt.push(`plain:${v}`));
	const p3 = (async () => Promise.resolve("asyncret"))().then((v) => adopt.push(`async:${v}`));
	adopt.push("sync");
	await Promise.all([p1, p2, p3]);
	emit("adoption", adopt);

	// 4. rejection propagation through chains
	const chain: string[] = [];
	const root: Promise<string> = Promise.reject(new Error("root"));
	const r = await root
		.then((v): string => {
			chain.push("skipped-then");
			return v;
		})
		.finally(() => {
			chain.push("finally1");
		})
		.catch((e: unknown): string => {
			chain.push(`catch:${errMsg(e)}`);
			return "recovered";
		})
		.then((v): string => {
			chain.push(`then:${v}`);
			throw new TypeError("second");
		})
		.catch((e: unknown): string => errMsg(e));
	emit("chain", { chain, r });

	// 5. finally overriding / passing through
	const f1 = await Promise.resolve("keep").finally(() => "ignored");
	let f2 = "";
	try {
		await Promise.resolve("v").finally(() => {
			throw new Error("from-finally");
		});
	} catch (e) {
		f2 = errMsg(e);
	}
	emit("finally", { f1, f2 });

	// 6. async function throwing before first await -> rejection, not sync throw
	async function thrower(): Promise<number> {
		throw new SyntaxError("early");
	}
	let syncThrow = false;
	let p: Promise<number> | null = null;
	try {
		p = thrower();
	} catch {
		syncThrow = true;
	}
	const early = p ? await p.then(() => "ok", (e: unknown) => errMsg(e)) : "nop";
	emit("async-throw", { syncThrow, early });

	// 7. combinators
	const all = await Promise.all([Promise.resolve(1), Promise.reject(new Error("a1")), Promise.reject(new Error("a2"))]).catch((e: unknown) => errMsg(e));
	const settled = await Promise.allSettled([Promise.resolve(1), Promise.reject(new Error("s"))]);
	const settledShape = settled.map((s) => (s.status === "fulfilled" ? { status: s.status, value: s.value } : { status: s.status, reason: errMsg(s.reason) }));
	const race = await Promise.race([new Promise((res) => setTimeout(() => res("slow"), 20)), Promise.resolve("fast")]);
	let anyErr: unknown = null;
	try {
		const rejected: Promise<string>[] = [Promise.reject(new Error("x")), Promise.reject(new Error("y"))];
		await Promise.any(rejected);
	} catch (e) {
		anyErr = e instanceof AggregateError ? { name: e.name, errors: e.errors.map((x: unknown) => errMsg(x)) } : errMsg(e);
	}
	const mixed: Promise<string>[] = [Promise.reject(new Error("x")), Promise.resolve("ok")];
	const anyOk = await Promise.any(mixed);
	emit("combinators", { all, settled: settledShape, race, anyErr, anyOk });

	// 8. try/catch with return vs return await
	async function failing(): Promise<string> {
		await null;
		throw new Error("late");
	}
	async function noAwait(): Promise<string> {
		try {
			return failing();
		} catch {
			return "caught-inside";
		}
	}
	async function withAwait(): Promise<string> {
		try {
			return await failing();
		} catch {
			return "caught-inside";
		}
	}
	const na = await noAwait().catch((e: unknown) => `outer:${errMsg(e)}`);
	const wa = await withAwait();
	emit("return-await", { na, wa });

	// 9. unhandled rejection handler (handled later -> rejectionHandled)
	const events: string[] = [];
	process.on("unhandledRejection", (reason: unknown) => events.push(`unhandled:${errMsg(reason)}`));
	Promise.reject(new Error("nobody"));
	await tick();
	emit("unhandled", events);
}

main().catch((e) => emit("fatal", errMsg(e)));
