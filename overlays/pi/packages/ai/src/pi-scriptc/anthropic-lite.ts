// Pi consumes the raw HTTP response from beta.messages.create().asResponse().
// The pinned Pi provider owns SSE decoding, retries, tools and thread continuation.
import type { MessageCreateParamsStreaming } from "./anthropic-types.ts";

export interface ClientOptions {
	apiKey: string | null;
	authToken: string | null;
	baseURL: string;
	fetch?: typeof globalThis.fetch;
	defaultHeaders?: Record<string, string | null>;
	dangerouslyAllowBrowser?: boolean;
	config?: {
		organization_id: string;
		workspace_id?: string;
		authentication: {
			type: "oidc_federation";
			federation_rule_id: string;
			service_account_id?: string;
			identity_token: { source: "file"; path: string };
		};
	};
}

interface RequestOptions {
	signal?: AbortSignal;
	timeout?: number;
	maxRetries?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Pi checks the SDK error's HTTP status, error.type and error.details.error_code.
export class APIError extends Error {
	readonly status: number | undefined;
	readonly headers: Headers | undefined;
	readonly error: unknown;
	readonly type: string | null;

	constructor(message: string, response?: Response, data?: unknown) {
		super(message);
		this.status = response?.status;
		this.headers = response?.headers;
		this.error = data;
		const details = isRecord(data) ? data.error : undefined;
		this.type = isRecord(details) && typeof details.type === "string" ? details.type : null;
	}
}

async function statusError(response: Response): Promise<APIError> {
	const text = await response.text().catch(() => "");
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		// Reverse proxies can send a plain-text or HTML error page.
	}
	const body = isRecord(data) && data.message ? data.message : data;
	const message = body ? (typeof body === "string" ? body : JSON.stringify(body)) : text;
	return new APIError(response.status + " " + (message || "status code (no body)"), response, data);
}

class APIPromise {
	private readonly response: Promise<Response>;

	constructor(response: Promise<Response>) {
		this.response = response;
	}

	asResponse(): Promise<Response> {
		return this.response;
	}
}

class Messages {
	private readonly client: ClientOptions;

	constructor(client: ClientOptions) {
		this.client = client;
	}

	create(params: MessageCreateParamsStreaming, options: RequestOptions): APIPromise {
		return new APIPromise(this.post(params, options));
	}

	private async post(params: MessageCreateParamsStreaming, options: RequestOptions): Promise<Response> {
		const { betas, user_profile_id, workspace_id, ...body } = params;
		const headers = new Headers();
		headers.set("accept", "application/json");
		headers.set("content-type", "application/json");
		headers.set("anthropic-version", "2023-06-01");
		if (this.client.apiKey) headers.set("x-api-key", this.client.apiKey);
		if (this.client.authToken) headers.set("authorization", "Bearer " + this.client.authToken);
		for (const [name, value] of Object.entries(this.client.defaultHeaders ?? {})) {
			if (value === null) headers.delete(name);
			else headers.set(name, value);
		}
		if (betas) headers.set("anthropic-beta", betas.join(","));
		if (user_profile_id) headers.set("anthropic-user-profile-id", user_profile_id);
		if (workspace_id) headers.set("anthropic-workspace-id", workspace_id);

		const base = this.client.baseURL.replace(/\/$/, "");
		const send = this.client.fetch ?? globalThis.fetch;
		const limit = new AbortController();
		const signal = options.signal ? AbortSignal.any([options.signal, limit.signal]) : limit.signal;
		const timeout = setTimeout(() => limit.abort(), options.timeout ?? 600000);
		let response: Response;
		try {
			response = await send(base + "/v1/messages?beta=true", {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal,
			});
		} catch (error) {
			if (options.signal?.aborted) throw new APIError("Request was aborted.");
			if (limit.signal.aborted) throw new APIError("Request timed out.");
			const failure = new APIError("Connection error.");
			failure.cause = error;
			throw failure;
		} finally {
			clearTimeout(timeout);
		}
		if (!response.ok) throw await statusError(response);
		return response;
	}
}

export default class Anthropic {
	readonly beta: { messages: Messages };

	constructor(options: ClientOptions) {
		if (options.config) throw new Error("Anthropic workload identity federation requires the full SDK");
		this.beta = { messages: new Messages(options) };
	}

	protected _shouldResolveDefaultCredentials(): boolean {
		return false;
	}

	withOptions(_options: Partial<ClientOptions>): Anthropic {
		throw new Error("Anthropic workload identity federation requires the full SDK");
	}
}
