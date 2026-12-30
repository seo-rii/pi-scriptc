// Pi's Chat Completions and Responses providers use this subset of the OpenAI SDK.
// Both share a fetch transport, an SSE decoder and SDK-compatible errors.
//
// Pi calls:
//   new OpenAI({ apiKey, baseURL, fetch, defaultHeaders, dangerouslyAllowBrowser })
//   client.{chat.completions,responses}.create(params, { signal, timeout, maxRetries }).withResponse()
//   errors carrying `status`, `headers` (a Headers), `error` (the parsed body) and the SDK's message format.
// Matching the SDK (openai@7.59.0, core/error.mjs, core/streaming.mjs, client.mjs makeStatusError) is tested by
// test/openai-lite.test.mjs against the real SDK on the same fixture server.
import type {
	ChatCompletionChunk,
	ChatCompletionCreateParamsStreaming as RealCreateParamsStreaming,
	ChatCompletionTool as RealChatCompletionTool,
	ChatCompletionToolChoiceOption as RealToolChoiceOption,
} from "./openai-chat-types.ts";
import type {
	ResponseCreateParamsStreaming,
	ResponseStatus as RealResponseStatus,
	ResponseStreamEvent,
} from "openai/resources/responses/responses.js";

export const OPENAI_LITE_SDK_VERSION = "7.59.0";
const DEFAULT_TIMEOUT_MS = 600000;

type JsonRecord = { [key: string]: unknown };

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function makeMessage(status: number | undefined, error: unknown, message: string | undefined): string {
	let msg: string | undefined;
	if (isRecord(error) && error.message) {
		msg = typeof error.message === "string" ? error.message : JSON.stringify(error.message);
	} else if (error) {
		msg = JSON.stringify(error);
	} else {
		msg = message;
	}
	if (status && msg) return `${status} ${msg}`;
	if (status) return `${status} status code (no body)`;
	if (msg) return msg;
	return "(no status code or body)";
}

export class OpenAIError extends Error {}

export class APIError extends OpenAIError {
	readonly status: number | undefined;
	readonly headers: Headers | undefined;
	readonly requestID: string | null | undefined;
	readonly error: unknown;
	readonly code: unknown;
	readonly param: unknown;
	readonly type: unknown;

	constructor(status: number | undefined, error: unknown, message: string | undefined, headers: Headers | undefined) {
		super(makeMessage(status, error, message));
		this.status = status;
		this.headers = headers;
		this.requestID = headers === undefined ? undefined : headers.get("x-request-id");
		this.error = error;
		this.code = isRecord(error) ? error.code : undefined;
		this.param = isRecord(error) ? error.param : undefined;
		this.type = isRecord(error) ? error.type : undefined;
	}
}

export class APIUserAbortError extends APIError {
	constructor(message?: string) {
		super(undefined, undefined, message || "Request was aborted.", undefined);
	}
}

export class APIConnectionError extends APIError {
	constructor(message: string | undefined, cause: unknown) {
		super(undefined, undefined, message || "Connection error.", undefined);
		if (cause !== undefined) this.cause = cause;
	}
}

export class APIConnectionTimeoutError extends APIConnectionError {
	constructor() {
		super("Request timed out.", undefined);
	}
}

export class BadRequestError extends APIError {}
export class AuthenticationError extends APIError {}
export class PermissionDeniedError extends APIError {}
export class NotFoundError extends APIError {}
export class ConflictError extends APIError {}
export class UnprocessableEntityError extends APIError {}
export class RateLimitError extends APIError {}
export class InternalServerError extends APIError {}

function generateError(status: number, errorResponse: unknown, message: string | undefined, headers: Headers): APIError {
	const error = isRecord(errorResponse) ? errorResponse.error : undefined;
	if (status === 400) return new BadRequestError(status, error, message, headers);
	if (status === 401) return new AuthenticationError(status, error, message, headers);
	if (status === 403) return new PermissionDeniedError(status, error, message, headers);
	if (status === 404) return new NotFoundError(status, error, message, headers);
	if (status === 409) return new ConflictError(status, error, message, headers);
	if (status === 422) return new UnprocessableEntityError(status, error, message, headers);
	if (status === 429) return new RateLimitError(status, error, message, headers);
	if (status >= 500) return new InternalServerError(status, error, message, headers);
	return new APIError(status, error, message, headers);
}

// client.mjs makeStatusError: a body without an `error` member is wrapped as `{ error: body }`.
function makeStatusError(status: number, body: unknown, message: string | undefined, headers: Headers): APIError {
	const normalized = isRecord(body) && (body.error === null || body.error === undefined) ? { error: body } : body;
	return generateError(status, normalized, message, headers);
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

export interface ClientOptions {
	apiKey?: string;
	baseURL?: string;
	fetch?: typeof globalThis.fetch;
	defaultHeaders?: { [key: string]: string | null | undefined };
	dangerouslyAllowBrowser?: boolean;
	timeout?: number;
	maxRetries?: number;
	/** Azure client options: accepted so Pi's Azure provider typechecks; AzureOpenAI itself is not in this profile. */
	apiVersion?: string;
	endpoint?: string;
	deployment?: string;
}

export interface RequestOptions {
	signal?: AbortSignal;
	timeout?: number;
	maxRetries?: number;
}

interface SseMessage {
	event: string | undefined;
	data: string;
}

// SSE framing (the HTML living standard, as the SDK's LineDecoder/SSEDecoder implement it): lines end in LF, CR or
// CRLF; a blank line dispatches the event; `data:` lines are joined with LF; one leading space after the colon is
// dropped; lines starting with a colon are comments.
class SseDecoder {
	private buffer = "";
	private dataLines: string[] = [];
	private event: string | undefined = undefined;
	private pendingCr = false;

	push(text: string, out: SseMessage[]): void {
		// A decoder read may yield no characters. Keep a pending CR until more text arrives.
		if (text === "") return;
		let chunk = text;
		if (this.pendingCr && chunk.startsWith("\n")) chunk = chunk.slice(1);
		this.pendingCr = false;
		// A complete line followed by a blank line needs no split or normalization.
		const cr = chunk.indexOf("\r");
		if (this.buffer === "") {
			const delimiter = cr < 0 ? "\n\n" : "\r\n\r\n";
			const end = chunk.length - delimiter.length;
			if ((cr < 0 || cr === end) && chunk.endsWith(delimiter) && chunk.indexOf("\n") === end + (cr < 0 ? 0 : 1)) {
				this.line(chunk.slice(0, end), out);
				this.line("", out);
				return;
			}
		}
		// Normalize newlines once per chunk. Searching the remaining text for both
		// delimiters on every line rescans the whole tail of LF-only responses.
		if (cr >= 0) {
			this.pendingCr = chunk.endsWith("\r");
			chunk = chunk.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
		}
		const lines = chunk.split("\n");
		if (lines.length === 1) {
			this.buffer += chunk;
			return;
		}
		this.line(this.buffer + lines[0], out);
		for (let i = 1; i < lines.length - 1; i++) this.line(lines[i], out);
		this.buffer = lines[lines.length - 1];
	}

	flush(out: SseMessage[]): void {
		if (this.buffer.length > 0) {
			const rest = this.buffer;
			this.buffer = "";
			this.line(rest, out);
		}
		this.line("", out);
	}

	private line(line: string, out: SseMessage[]): void {
		if (line === "") {
			if (this.dataLines.length === 0 && this.event === undefined) return;
			out.push({ event: this.event, data: this.dataLines.join("\n") });
			this.dataLines = [];
			this.event = undefined;
			return;
		}
		if (line.startsWith(":")) return;
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		let value = colon < 0 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		if (field === "event") this.event = value;
		else if (field === "data") this.dataLines.push(value);
	}
}

interface ChunkRead {
	done: boolean;
	value: Uint8Array | undefined;
}

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, isUserAborted: () => boolean): Promise<ChunkRead> {
	try {
		const { done, value } = await reader.read();
		return { done, value };
	} catch (error) {
		if (isUserAborted()) throw new APIUserAbortError();
		throw new APIConnectionError(undefined, error);
	}
}

class ChunkStream {
	private readonly response: Response;
	private readonly controller: AbortController;
	private readonly isUserAborted: () => boolean;
	private consumed = false;

	constructor(response: Response, controller: AbortController, isUserAborted: () => boolean) {
		this.response = response;
		this.controller = controller;
		this.isUserAborted = isUserAborted;
	}

	// Cast the generator at the endpoint, never each payload. Providers can
	// emit extra SSE event kinds and Pi handles them during iteration.
	async *iterate(): AsyncGenerator<unknown> {
		if (this.consumed) {
			throw new OpenAIError("Cannot iterate over a consumed stream, use `.tee()` to split the stream.");
		}
		this.consumed = true;
		const body = this.response.body;
		if (body === null) throw new OpenAIError("Attempted to iterate over a response with no body");
		const reader = body.getReader();
		const decoder = new TextDecoder();
		const sse = new SseDecoder();
		let finished = false;
		try {
			for (;;) {
				const result = await readChunk(reader, this.isUserAborted);
				const messages: SseMessage[] = [];
				if (result.done) {
					sse.push(decoder.decode(), messages);
					sse.flush(messages);
				} else {
					if (result.value !== undefined) sse.push(decoder.decode(result.value, { stream: true }), messages);
				}
				for (const message of messages) {
					if (message.data === "[DONE]") {
						finished = true;
						return;
					}
					let data: unknown;
					try {
						data = JSON.parse(message.data);
					} catch {
						throw new SyntaxError("Error reading response: malformed server-sent event JSON.");
					}
					if (message.event === "error") {
						const payload = isRecord(data) && data.error !== undefined ? data.error : data;
						throw new APIError(undefined, payload, undefined, this.response.headers);
					}
					if (isRecord(data) && data.error) {
						throw new APIError(undefined, data.error, undefined, this.response.headers);
					}
					yield data;
				}
				if (result.done) {
					finished = true;
					return;
				}
			}
		} finally {
			// Leaving early (break, throw in the consumer) aborts the request, as the SDK's Stream does.
			if (!finished) this.controller.abort();
			reader.releaseLock();
		}
	}
}

export interface StreamWithResponse<T> {
	data: AsyncIterable<T>;
	response: Response;
}

// The SDK's APIPromise is also thenable; Pi only calls withResponse(), so that is all this provides.
class APIPromise<T> {
	private readonly responsePromise: Promise<StreamWithResponse<T>>;

	constructor(responsePromise: Promise<StreamWithResponse<T>>) {
		this.responsePromise = responsePromise;
	}

	withResponse(): Promise<StreamWithResponse<T>> {
		return this.responsePromise;
	}
}

/**
 * Serialize a native chat request. The params type has an index signature, and scriptc copies such a record, with
 * everything in it, into a dynamic object before it serializes the values. The message list grows with the
 * conversation, so it is serialized on its own and only the other members are copied.
 */
export function stringifyChatParams(params: RealCreateParamsStreaming): string {
	const { messages, ...rest } = params;
	// A payload hook can replace the request with one without a message list.
	if (!Array.isArray(messages)) return stringifyDynamic(params);
	const tail = stringifyDynamic(rest);
	return `{"messages":${stringifyDynamic(messages)}${tail === "{}" ? "}" : `,${tail.slice(1)}`}`;
}

/**
 * Serialize a value as `unknown`. The serializer that scriptc 0.5.2 generates for the declared type of the messages
 * also covers every type that converts to a part of it anywhere in the program. In the worker these include tool
 * definitions, whose optional functions it rejects (SC3001).
 */
function stringifyDynamic(value: unknown): string {
	return JSON.stringify(value);
}

class Completions {
	private readonly client: OpenAI;

	constructor(client: OpenAI) {
		this.client = client;
	}

	create(params: RealCreateParamsStreaming, options?: RequestOptions): APIPromise<ChatCompletionChunk> {
		return new APIPromise<ChatCompletionChunk>(this.post(params, options));
	}

	private async post(params: RealCreateParamsStreaming, options?: RequestOptions): Promise<StreamWithResponse<ChatCompletionChunk>> {
		// Node payload hooks can define toJSON on the request or depend on the "messages" property key.
		const body = process.env.PI_SCRIPTC_NATIVE === "1" ? stringifyChatParams(params) : stringifyDynamic(params);
		const result = await this.client.postStream("/chat/completions", body, options);
		return { data: result.data.iterate() as AsyncGenerator<ChatCompletionChunk>, response: result.response };
	}
}

class Responses {
	private readonly client: OpenAI;

	constructor(client: OpenAI) {
		this.client = client;
	}

	create(params: ResponseCreateParamsStreaming, options?: RequestOptions): APIPromise<ResponseStreamEvent> {
		return new APIPromise<ResponseStreamEvent>(this.post(params, options));
	}

	private async post(params: ResponseCreateParamsStreaming, options?: RequestOptions): Promise<StreamWithResponse<ResponseStreamEvent>> {
		const result = await this.client.postStream("/responses", stringifyDynamic(params), options);
		return { data: result.data.iterate() as AsyncGenerator<ResponseStreamEvent>, response: result.response };
	}
}

class Chat {
	readonly completions: Completions;

	constructor(client: OpenAI) {
		this.completions = new Completions(client);
	}
}

class OpenAI {
	readonly apiKey: string;
	readonly baseURL: string;
	readonly chat: Chat;
	readonly responses: Responses;
	private readonly fetchImpl: typeof globalThis.fetch | undefined;
	private readonly defaultHeaders: { [key: string]: string | null | undefined };
	private readonly timeoutMs: number;

	constructor(options: ClientOptions = {}) {
		const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
		if (apiKey === undefined) {
			throw new OpenAIError(
				"The OPENAI_API_KEY environment variable is missing or empty; either provide it, or instantiate the OpenAI client with an apiKey option, like new OpenAI({ apiKey: 'My API Key' }).",
			);
		}
		this.apiKey = apiKey;
		this.baseURL = options.baseURL ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
		this.fetchImpl = options.fetch;
		this.defaultHeaders = options.defaultHeaders ?? {};
		this.timeoutMs = options.timeout ?? DEFAULT_TIMEOUT_MS;
		this.chat = new Chat(this);
		this.responses = new Responses(this);
	}

	buildHeaders(): Headers {
		const headers = new Headers();
		headers.set("accept", "application/json");
		headers.set("content-type", "application/json");
		headers.set("user-agent", `OpenAI/JS ${OPENAI_LITE_SDK_VERSION}`);
		headers.set("authorization", `Bearer ${this.apiKey}`);
		for (const key of Object.keys(this.defaultHeaders)) {
			const value = this.defaultHeaders[key];
			if (value === null) headers.delete(key);
			else if (value !== undefined) headers.set(key, value);
		}
		return headers;
	}

	buildUrl(path: string): string {
		const base = this.baseURL.endsWith("/") ? this.baseURL.slice(0, -1) : this.baseURL;
		return `${base}${path}`;
	}

	async postStream(path: string, body: string, options?: RequestOptions): Promise<{ data: ChunkStream; response: Response }> {
		const signal = options?.signal;
		if (signal?.aborted) throw new APIUserAbortError();
		const controller = new AbortController();
		let userAborted = false;
		const onAbort = () => {
			userAborted = true;
			controller.abort();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, options?.timeout ?? this.timeoutMs);
		const doFetch = this.fetchImpl ?? globalThis.fetch;
		let response: Response;
		try {
			response = await doFetch(this.buildUrl(path), {
				method: "POST",
				headers: this.buildHeaders(),
				body,
				signal: controller.signal,
			});
		} catch (error) {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (userAborted) throw new APIUserAbortError();
			if (timedOut) throw new APIConnectionTimeoutError();
			throw new APIConnectionError(undefined, error);
		}
		clearTimeout(timer);
		if (!response.ok) {
			signal?.removeEventListener("abort", onAbort);
			const text = await response.text().catch(() => "");
			const json = safeJson(text);
			throw makeStatusError(response.status, json, json === undefined ? text : undefined, response.headers);
		}
		const stream = new ChunkStream(response, controller, () => userAborted);
		return { data: stream, response };
	}
}

/** Azure's authentication and endpoint selection require its separate client. */
export class AzureOpenAI extends OpenAI {
	constructor(_options: ClientOptions = {}) {
		super({ apiKey: "unused" });
		throw new OpenAIError("AzureOpenAI is not included in the pi-scriptc native build profile");
	}
}

// Types Pi reads through the default export's namespace (`OpenAI.Chat.Completions.ChatCompletionTool`, ...).
// biome-ignore lint/style/noNamespace: mirrors the SDK's class + namespace declaration merging, types only.
declare namespace OpenAI {
	namespace Chat {
		namespace Completions {
			type ChatCompletionTool = RealChatCompletionTool;
			type ChatCompletionToolChoiceOption = RealToolChoiceOption;
			type ChatCompletionCreateParamsStreaming = RealCreateParamsStreaming;
		}
	}
	namespace Responses {
		type ResponseStatus = RealResponseStatus;
	}
}

export { OpenAI };
export default OpenAI;
