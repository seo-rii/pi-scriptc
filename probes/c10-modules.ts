// expect: diverges native argv[0] is "scriptc", argv[1] is the path as invoked (not absolute), import.meta.url is the .ts source at build time
// C10 modules: evaluation order, bounded dynamic import of a local module, module singleton (static and dynamic
// imports share one instance), import.meta / runtime path shape (normalized booleans only, no absolute paths).
import { created, next, Token } from "./c10-lib/counter.ts";
import * as counterNs from "./c10-lib/counter.ts";
import { evaluation, record } from "./c10-lib/trace.ts";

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

record("main:evaluated");

async function main(): Promise<void> {
	emit("static-order", [...evaluation]);

	// 1. live binding and namespace object
	const a = next();
	const b = counterNs.next();
	emit("static", { a, b, sameFn: next === counterNs.next, sameObj: created === counterNs.created, nsKeys: Object.keys(counterNs).sort() });

	// 2. bounded dynamic import: evaluated once, on first import, and shares the counter singleton
	const before = evaluation.length;
	const lazy1 = await import("./c10-lib/lazy.ts");
	const afterFirst = evaluation.slice(before);
	const lazy2 = await import("./c10-lib/lazy.ts");
	const counterDyn = await import("./c10-lib/counter.ts");
	emit("dynamic", {
		afterFirst,
		evaluatedAgain: evaluation.length !== before + afterFirst.length,
		sameNamespace: lazy1 === lazy2,
		sameCounterNs: counterDyn === counterNs,
		sharedState: [lazy1.bump(), next(), lazy2.bump()],
		defaultExport: lazy1.default("pi"),
		lazyValue: lazy1.lazyValue,
		classIdentity: new counterDyn.Token(1) instanceof Token,
	});

	// 3. a failing bounded dynamic import rejects (does not throw synchronously)
	let missing = "none";
	try {
		const spec = "./c10-lib/does-not-exist.ts";
		await import(spec);
		missing = "loaded";
	} catch (e) {
		missing = e instanceof Error ? (e as Error & { code?: string }).code ?? e.name : "non-error";
	}
	emit("missing-import", { missing });

	// 4. runtime path shape (booleans only)
	const url = import.meta.url;
	const argv1 = process.argv[1] ?? "";
	emit("paths", {
		urlIsFile: url.startsWith("file:///"),
		urlEndsWithEntryName: /c10-modules\.(m?js|ts)$/.test(url) || url.endsWith("/c10-modules"),
		urlExtension: /\.[a-z]+$/.exec(url)?.[0] ?? "",
		argv0Absolute: (process.argv[0] ?? "").startsWith("/") || /^[A-Za-z]:[\\/]/.test(process.argv[0] ?? ""),
		dirnameType: typeof import.meta.dirname,
		filenameType: typeof import.meta.filename,
		resolveType: typeof import.meta.resolve,
		argv1Absolute: argv1.startsWith("/") || /^[A-Za-z]:[\\/]/.test(argv1),
		argv1Basename: argv1.split(/[\\/]/).pop()?.replace(/\.(m?js|ts)$/, "") ?? "",
		execPathAbsolute: process.execPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(process.execPath),
		cwdAbsolute: process.cwd().startsWith("/") || /^[A-Za-z]:[\\/]/.test(process.cwd()),
		argvExtra: process.argv.slice(2),
	});
}

main().catch((e) => emit("fatal", e instanceof Error ? `${e.name}:${e.message}` : String(e)));
