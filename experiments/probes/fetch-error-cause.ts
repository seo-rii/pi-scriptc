interface CauseInfo { name: string; message: string; code: string | null }
function describe(error: unknown): string {
	if (!(error instanceof Error)) return JSON.stringify({ nonError: String(error) });
	const cause: unknown = error.cause;
	let info: CauseInfo | null = null;
	if (cause instanceof Error) {
		const code = (cause as { code?: string }).code;
		info = { name: cause.name, message: cause.message, code: typeof code === "string" ? code : null };
	}
	return JSON.stringify({ name: error.name, message: error.message, cause: info, causeType: typeof cause });
}
async function main(): Promise<void> {
	const base = process.argv[2] ?? "";
	try {
		const res = await fetch(`${base}/chat/completions`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
		const reader = res.body?.getReader();
		if (!reader) return;
		for (;;) {
			const r = await reader.read();
			if (r.done) break;
		}
		console.log("done-without-error");
	} catch (error) {
		console.log(describe(error));
	}
}
void main();
