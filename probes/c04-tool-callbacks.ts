// expect: identical
// C04 tool callbacks: results, exceptions (sync/async), re-entrancy, update callbacks, function identity.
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

interface ToolResult { text: string; isError: boolean }
type UpdateFn = (partial: string) => void;
interface Tool {
	name: string;
	execute(callId: string, args: Record<string, unknown>, onUpdate: UpdateFn): Promise<ToolResult>;
}

class Registry {
	private readonly tools = new Map<string, Tool>();
	readonly trace: string[] = [];
	private depth = 0;
	register(tool: Tool): void {
		this.tools.set(tool.name, tool);
	}
	async run(name: string, callId: string, args: Record<string, unknown>): Promise<ToolResult> {
		const tool = this.tools.get(name);
		if (!tool) return { text: `unknown tool ${name}`, isError: true };
		this.depth++;
		this.trace.push(`enter:${callId}:d${this.depth}`);
		try {
			const result = await tool.execute(callId, args, (partial) => this.trace.push(`update:${callId}:${partial}`));
			return result;
		} catch (e) {
			return { text: errMsg(e), isError: true };
		} finally {
			this.trace.push(`exit:${callId}:d${this.depth}`);
			this.depth--;
		}
	}
}

class Counter {
	count = 0;
	increment(): number {
		this.count++;
		return this.count;
	}
	readonly bound = (): number => this.increment();
}

async function main(): Promise<void> {
	const reg = new Registry();
	reg.register({
		name: "echo",
		async execute(_id, args, onUpdate) {
			onUpdate("start");
			await null;
			onUpdate("half");
			return { text: String(args.text), isError: false };
		},
	});
	reg.register({ name: "syncThrow", execute(): Promise<ToolResult> { throw new TypeError("sync failure"); } });
	reg.register({ name: "asyncThrow", async execute() { await null; throw new RangeError("async failure"); } });
	reg.register({
		name: "nested",
		async execute(id, args) {
			const depth = Number(args.depth);
			if (depth <= 0) return { text: "leaf", isError: false };
			const inner = await reg.run("nested", `${id}.${depth - 1}`, { depth: depth - 1 });
			const echo = await reg.run("echo", `${id}.e`, { text: `d${depth}` });
			return { text: `${depth}(${inner.text},${echo.text})`, isError: false };
		},
	});

	emit("results", [
		await reg.run("echo", "c1", { text: "hi" }),
		await reg.run("syncThrow", "c2", {}),
		await reg.run("asyncThrow", "c3", {}),
		await reg.run("missing", "c4", {}),
	]);
	emit("results-trace", reg.trace.splice(0));

	const nested = await reg.run("nested", "n", { depth: 2 });
	emit("reentrant", { nested, trace: reg.trace.splice(0) });
	// parallel tool calls: updates interleave by microtask order
	const par = await Promise.all([reg.run("echo", "p1", { text: "a" }), reg.run("echo", "p2", { text: "b" })]);
	emit("parallel", { par, trace: reg.trace.splice(0) });
	// function identity
	const a = new Counter();
	const b = new Counter();
	const m1 = a.increment;
	const listeners = new Set<() => number>();
	const f = (): number => 1;
	listeners.add(f);
	listeners.add(f);
	listeners.add(() => 1);
	const boundA = a.bound;
	const map = new Map<UpdateFn, string>();
	const upd: UpdateFn = (p) => void p;
	map.set(upd, "first");
	map.set(upd, "second");
	emit("identity", {
		protoMethodShared: a.increment === b.increment,
		extractedEqualsMethod: m1 === Counter.prototype.increment,
		arrowFieldPerInstance: a.bound === b.bound,
		boundStable: boundA === a.bound,
		setSize: listeners.size,
		deleteByIdentity: listeners.delete(f),
		setSizeAfter: listeners.size,
		mapSize: map.size,
		mapValue: map.get(upd) ?? "none",
		arrowCalls: [boundA(), boundA(), a.count, b.count],
	});
	// detaching a method loses `this`
	let detached = "none";
	try {
		const call: () => number = a.increment;
		call();
		detached = "no-throw";
	} catch (e) {
		detached = e instanceof TypeError ? "TypeError" : errMsg(e);
	}
	const viaCall = Counter.prototype.increment.call(b);
	emit("this-binding", { detached, viaCall, aCount: a.count, bCount: b.count });
	// a callback that unregisters itself during dispatch
	const handlers: Array<() => void> = [];
	const fired: string[] = [];
	const self = (): void => {
		fired.push("self");
		handlers.splice(handlers.indexOf(self), 1);
	};
	handlers.push(() => fired.push("h1"), self, () => fired.push("h3"));
	for (const h of [...handlers]) h();
	for (const h of [...handlers]) h();
	emit("self-unregister", { fired, remaining: handlers.length });
}

main().catch((e) => emit("fatal", errMsg(e)));
