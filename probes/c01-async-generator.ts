// expect: identical
// C01 async generator: next/return/throw, yield order, finally, state after completion.
function canon(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map((x) => canon(x)).join(",")}]`;
	if (v !== null && typeof v === "object") {
		const rec = v as Record<string, unknown>;
		const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(rec[k])}`).join(",")}}`;
	}
	if (v === undefined) return '"<undefined>"';
	if (typeof v === "function") return '"<function>"';
	return JSON.stringify(v);
}
function emit(step: string, data: unknown): void {
	console.log(`{"step":${JSON.stringify(step)},"data":${canon(data)}}`);
}
function res(r: IteratorResult<unknown, unknown>): unknown {
	return { value: r.value, done: r.done === true };
}
function errMsg(e: unknown): string {
	return e instanceof Error ? `${e.name}:${e.message}` : `non-error:${String(e)}`;
}

let log: string[] = [];

async function* counter(tag: string): AsyncGenerator<number, string, unknown> {
	log.push(`${tag}:start`);
	try {
		yield 1;
		log.push(`${tag}:after1`);
		yield 2;
		log.push(`${tag}:after2`);
		yield 3;
		return "end";
	} finally {
		await Promise.resolve();
		log.push(`${tag}:finally`);
	}
}

// TNext is `unknown`: scriptc 0.5.2 rejects a valueless .next() on a `string | undefined` next channel (SC1071).
async function* recovering(): AsyncGenerator<string, void, unknown> {
	try {
		const got = yield "first";
		log.push(`recv:${String(got)}`);
		yield "second";
	} catch (e) {
		log.push(`caught:${errMsg(e)}`);
		yield "recovered";
	} finally {
		log.push("rec:finally");
	}
}

async function* inner(): AsyncGenerator<string, string, unknown> {
	try {
		yield "i1";
		yield "i2";
		return "inner-ret";
	} finally {
		log.push("inner:finally");
	}
}
async function* outer(): AsyncGenerator<string, void, unknown> {
	yield "o1";
	const r = yield* inner();
	log.push(`delegate-ret:${r}`);
	yield "o2";
}

async function main(): Promise<void> {
	// 1. full for-await
	const seen: number[] = [];
	for await (const n of counter("full")) seen.push(n);
	emit("full", { seen, log });
	// 2. next, next, return(42), next
	log = [];
	const g2 = counter("ret");
	const a = await g2.next();
	const b = await g2.next();
	const c = await g2.return("forced");
	const d = await g2.next();
	emit("return", { a: res(a), b: res(b), c: res(c), d: res(d), log });
	// 3. return before start: body never runs
	log = [];
	const g3 = counter("early");
	const e = await g3.return("x");
	emit("return-before-start", { e: res(e), log });
	// 4. throw before start: rejects, finally never runs
	log = [];
	const g4 = counter("throw0");
	let t4 = "none";
	try {
		await g4.throw(new Error("boom0"));
	} catch (err) {
		t4 = errMsg(err);
	}
	emit("throw-before-start", { t4, next: res(await g4.next()), log });
	// 5. throw after start: caught inside generator, recovered
	log = [];
	const g5 = recovering();
	const r1 = await g5.next();
	const r2 = await g5.throw(new TypeError("bad"));
	const r3 = await g5.next();
	const r4 = await g5.next();
	emit("throw-recover", { r1: res(r1), r2: res(r2), r3: res(r3), r4: res(r4), log });
	// 6. next(value) passes values in
	log = [];
	const g6 = recovering();
	await g6.next("ignored");
	const s2 = await g6.next("hello");
	const s3 = await g6.next();
	emit("next-value", { s2: res(s2), s3: res(s3), log });
	// 7. uncaught throw after start: finally runs, rejects, then done
	log = [];
	const g7 = counter("throw1");
	await g7.next();
	let t7 = "none";
	try {
		await g7.throw(new RangeError("boom1"));
	} catch (err) {
		t7 = errMsg(err);
	}
	emit("throw-uncaught", { t7, next: res(await g7.next()), log });
	// 8. break out of for-await calls return
	log = [];
	for await (const n of counter("brk")) {
		if (n === 2) break;
	}
	emit("break", { log });
	// 9. yield* delegation, return propagates through delegate
	log = [];
	const out: string[] = [];
	for await (const s of outer()) out.push(s);
	const g9 = outer();
	await g9.next();
	await g9.next();
	// .return() without a value: scriptc 0.5.2 rejects .return(value) when TReturn is void (SC1071).
	const ret9 = await g9.return();
	emit("delegate", { out, ret9: res(ret9), log });
	// 10. queued next() calls without awaiting in between
	log = [];
	const g10 = counter("queue");
	const all = await Promise.all([g10.next(), g10.next(), g10.next(), g10.next(), g10.next()]);
	emit("queued", { all: all.map((r) => res(r)), log });
}

main().catch((e) => emit("fatal", errMsg(e)));
