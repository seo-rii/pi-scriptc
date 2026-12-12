// expect: diverges WebAssembly.Memory has no grow() natively
// C11b WebAssembly: validate, compile and instantiate a tiny inline module (imports, exports, memory, traps).
// Kept apart from C11 (worker_threads) so that one failure does not hide the other.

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

// (import "env" "log" (func (param i32)))
// (func $add (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)
// (func $callLog (param i32) (result i32) local.get 0 call $log local.get 0 i32.const 1 i32.add)
// (func $div (param i32 i32) (result i32) local.get 0 local.get 1 i32.div_s)
// (memory 1) (data (i32.const 0) "hi")
// exports: add, callLog, div, mem
const bytes = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x10, 0x03, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x60, 0x01, 0x7f, 0x00, 0x60, 0x01, 0x7f, 0x01, 0x7f,
	0x02, 0x0b, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x03, 0x6c, 0x6f, 0x67, 0x00, 0x01,
	0x03, 0x04, 0x03, 0x00, 0x02, 0x00,
	0x05, 0x03, 0x01, 0x00, 0x01,
	0x07, 0x1d, 0x04,
	0x03, 0x61, 0x64, 0x64, 0x00, 0x01,
	0x07, 0x63, 0x61, 0x6c, 0x6c, 0x4c, 0x6f, 0x67, 0x00, 0x02,
	0x03, 0x64, 0x69, 0x76, 0x00, 0x03,
	0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00,
	0x0a, 0x1d, 0x03,
	0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
	0x0b, 0x00, 0x20, 0x00, 0x10, 0x00, 0x20, 0x00, 0x41, 0x01, 0x6a, 0x0b,
	0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6d, 0x0b,
	0x0b, 0x08, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x02, 0x68, 0x69,
]);

type AddFn = (a: number, b: number) => number;
type LogFn = (x: number) => number;

async function main(): Promise<void> {
	const logged: number[] = [];
	const imports = { env: { log: (x: number): void => void logged.push(x) } };

	emit("validate", { good: WebAssembly.validate(bytes), bad: WebAssembly.validate(new Uint8Array([0, 1, 2, 3])) });

	const { instance, module } = await WebAssembly.instantiate(bytes, imports);
	const exportsDesc = WebAssembly.Module.exports(module).map((e) => `${e.name}:${e.kind}`);
	const importsDesc = WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}:${i.kind}`);
	const add = instance.exports.add as AddFn;
	const callLog = instance.exports.callLog as LogFn;
	const div = instance.exports.div as AddFn;
	const mem = instance.exports.mem as WebAssembly.Memory;
	emit("instance", {
		exportsDesc,
		importsDesc,
		add: [add(2, 3), add(0x7fffffff, 1), add(-1, -1)],
		callLog: [callLog(41), callLog(-5)],
		logged,
		div: div(7, 2),
		memBytes: mem.buffer.byteLength,
		data: new TextDecoder().decode(new Uint8Array(mem.buffer, 0, 2)),
	});

	// A trap surfaces as a WebAssembly.RuntimeError.
	let trap = "none";
	try {
		div(1, 0);
	} catch (e) {
		trap = e instanceof WebAssembly.RuntimeError ? "RuntimeError" : e instanceof Error ? e.name : "?";
	}
	emit("trap", { trap });

	// Memory grows by pages and the old buffer is detached.
	const standalone = new WebAssembly.Memory({ initial: 1, maximum: 4 });
	emit("memory-object", {
		exportIsMemory: mem instanceof WebAssembly.Memory,
		exportGrowType: typeof mem.grow,
		standaloneBytes: standalone.buffer.byteLength,
		standaloneGrowType: typeof standalone.grow,
	});
	try {
		const oldBuffer = mem.buffer;
		const prevPages = mem.grow(1);
		emit("grow", { prevPages, newBytes: mem.buffer.byteLength, oldDetached: oldBuffer.byteLength === 0 });
	} catch (e) {
		emit("grow-error", e instanceof Error ? `${e.name}:${e.message}` : String(e));
	}

	// Missing import and bad bytes reject with typed errors.
	let linkErr = "none";
	try {
		await WebAssembly.instantiate(bytes, {});
	} catch (e) {
		linkErr = e instanceof WebAssembly.LinkError ? "LinkError" : e instanceof TypeError ? "TypeError" : e instanceof Error ? e.name : "?";
	}
	let compileErr = "none";
	try {
		await WebAssembly.compile(new Uint8Array([0, 0x61, 0x73, 0x6d, 2, 0, 0, 0]));
	} catch (e) {
		compileErr = e instanceof WebAssembly.CompileError ? "CompileError" : e instanceof Error ? e.name : "?";
	}
	emit("errors", { linkErr, compileErr });
}

main().catch((e) => emit("fatal", e instanceof Error ? `${e.name}:${e.message}` : String(e)));
