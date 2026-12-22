// Preload only in the isolated OAuth CLI child. The bundled dispatcher installs
// undici during startup, so keep fetch local even if the CLI assigns it again.
import { appendFileSync } from "node:fs";

const host = "https://oauth.invalid";
function record(event) {
	appendFileSync("events.txt", event + "\n");
}

async function fixture(url, init) {
	if (String(url) === host + "/v1/chat/completions" && init?.method === "POST") {
		const body = JSON.parse(init.body);
		if (body.model !== "k3" || !body.stream || new Headers(init.headers).get("authorization") !== "Bearer fake-renewed") {
			throw new Error("Expected the selected model and the refreshed OAuth token");
		}
		record("prompt");
		const chunk = (delta, finish_reason) => "data: " + JSON.stringify({
			id: "chat-fixture", object: "chat.completion.chunk", model: "k3", created: 1,
			choices: [{ index: 0, delta, finish_reason }],
		}) + "\n\n";
		return new Response(chunk({ role: "assistant", content: "Signed in" }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
			{ headers: { "content-type": "text/event-stream" } });
	}
	const form = new URLSearchParams(init?.body);
	if (init?.method === "POST" && form.has("client_id")) {
		if (url === host + "/api/oauth/device_authorization") {
			record("device");
			return Response.json({
				device_code: "fake-device", user_code: "DEMO-CODE", interval: 1, expires_in: 30,
				verification_uri: host + "/verify", verification_uri_complete: host + "/verify?demo",
			});
		}
		if (url === host + "/api/oauth/token") {
			const grant = form.get("grant_type");
			if (grant === "urn:ietf:params:oauth:grant-type:device_code" && form.get("device_code") === "fake-device") {
				record("poll");
				if (process.env.PI_TEST_DENY === "1") return Response.json({ error: "access_denied" }, { status: 400 });
				return Response.json({ access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 3600 });
			}
			if (grant === "refresh_token" && form.get("refresh_token") === "fake-refresh") {
				record("refresh");
				return Response.json({ access_token: "fake-renewed", refresh_token: "fake-refresh", expires_in: 3600 });
			}
		}
	}
	record("unexpected");
	throw new Error("Unexpected HTTP request in the offline OAuth test");
}

if (process.env.KIMI_CODE_OAUTH_HOST === host) {
	Object.defineProperty(globalThis, "fetch", { get: () => fixture, set() {} });
}
