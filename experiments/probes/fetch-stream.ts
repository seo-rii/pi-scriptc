// Probe: streaming fetch body with TextDecoder, abort, connection error, headers.
async function main(): Promise<void> {
	const base = process.argv[2];
	const res = await fetch(`${base}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer k" },
		body: JSON.stringify({ model: "m", stream: true }),
	});
	console.log(JSON.stringify({ status: res.status, ct: res.headers.get("content-type") }));
	const body = res.body;
	if (body === null) throw new Error("no body");
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let chunks = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks++;
		text += decoder.decode(value, { stream: true });
	}
	text += decoder.decode();
	console.log(JSON.stringify({ chunksAtLeast1: chunks > 0, lines: text.split("\n\n").length, tail: text.slice(-20) }));
	const controller = new AbortController();
	controller.abort();
	try {
		await fetch(`${base}/chat/completions`, { method: "POST", body: "{}", signal: controller.signal });
	} catch (e) {
		console.log(JSON.stringify({ abortName: e instanceof Error ? e.name : String(e) }));
	}
	try {
		await fetch("http://127.0.0.1:1/x");
	} catch (e) {
		console.log(JSON.stringify({ connErr: e instanceof Error ? e.name : String(e), isTypeError: e instanceof TypeError }));
	}
}
void main();
