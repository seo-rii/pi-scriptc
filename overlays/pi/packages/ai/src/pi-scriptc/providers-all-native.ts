/**
 * pi-scriptc native profile: stands in for providers/all.ts (`@earendil-works/pi-ai/providers/all`).
 *
 * Keep Pi's catalog signatures and the metadata for the two supported providers.
 * The original factories also import SDKs, OAuth flows and classifiers outside the
 * native worker. Reuse the registered streams and Pi's API-key resolver instead.
 */
import { envApiKeyAuth } from "../auth/helpers.ts";
import type { ApiKeyAuth } from "../auth/types.ts";
import { ANTHROPIC_API_KEY_ENV, ANTHROPIC_AUTH_TOKEN_ENV, ANTHROPIC_OAUTH_TOKEN_ENV } from "../env-api-keys.ts";
import type { CLASSIFIER_MODELS, IMAGE_MODELS, MODELS } from "../models.generated.ts";
import { type CreateModelsOptions, createModels, createProvider, type MutableModels, type Provider } from "../models.ts";
import manifest from "../providers/data/.manifest.json" with { type: "json" };
import anthropic from "../providers/data/anthropic.json" with { type: "json" };
import openai from "../providers/data/openai.json" with { type: "json" };
import type { GoogleAiUltraClient } from "../providers/google-ai-ultra.ts";
import type { RadiusProviderOptions } from "../providers/radius.ts";
import type { AnyModel, Api, ClassifierModel, ImageModel, Model, ProviderStreams } from "../types.ts";
import { BUILTIN_APIS } from "./builtin-apis-native.ts";

export type BuiltinProvider = keyof typeof MODELS;

type BuiltinChatModelId<TProvider extends BuiltinProvider> = keyof (typeof MODELS)[TProvider];
type BuiltinImageModelId<TProvider extends BuiltinProvider> = keyof (typeof IMAGE_MODELS)[TProvider];
type BuiltinClassifierModelId<TProvider extends BuiltinProvider> = keyof (typeof CLASSIFIER_MODELS)[TProvider];
type CatalogApi<TEntry> = TEntry extends { api: infer TApi extends string } ? TApi : never;

const NOT_IN_PROFILE = "is not available in this native worker";

// Select providers before ModelRuntime.create(). A process runs one worker, including
// re-created runtimes after session changes. Skip unused catalogs on local one-shot runs.
let useAnthropic = false;
let useOpenAI = false;

export function nativeCatalogProvider(provider: string | undefined, model: string | undefined): string | undefined {
	if (provider) return provider.toLowerCase();
	const ref = model?.toLowerCase() ?? "";
	const slash = ref.indexOf("/");
	return slash > 0 ? ref.slice(0, slash) : undefined;
}

export function configureNativeCatalog(
	named: string | undefined,
	inlineKey: boolean,
	storedProviders: string[],
	needsCatalog = false,
): void {
	// Pi resolves fuzzy model names, models.json overrides and ambiguous inline
	// keys against the known providers. Leave the config file to ModelRuntime.
	const resolveBoth = needsCatalog || (!named && inlineKey);
	useAnthropic =
		named === "anthropic" ||
		resolveBoth ||
		storedProviders.includes("anthropic") ||
		Boolean(process.env[ANTHROPIC_AUTH_TOKEN_ENV] || process.env[ANTHROPIC_OAUTH_TOKEN_ENV] || process.env[ANTHROPIC_API_KEY_ENV]);
	useOpenAI =
		named === "openai" || resolveBoth || storedProviders.includes("openai") || Boolean(process.env.OPENAI_API_KEY);
}

function chatModels(provider: string): Model<Api>[] {
	// The pinned files group models by API. OpenAI also publishes a classifier
	// group in the same file, which isn't a Responses model.
	if (provider === "anthropic") return Object.values(anthropic["anthropic-messages"]) as Model<"anthropic-messages">[];
	if (provider === "openai") return Object.values(openai["openai-responses"]) as Model<"openai-responses">[];
	return [];
}

// A models.json replacement may inherit its API and URL from a built-in
// classifier. Keep the metadata without registering a classifier implementation.
function classifierModels(provider: string): ClassifierModel<"openai-decisions">[] {
	if (provider === "openai") return Object.values(openai["openai-decisions"]) as ClassifierModel<"openai-decisions">[];
	return [];
}

export function getBuiltinModel<TProvider extends BuiltinProvider, TModelId extends BuiltinChatModelId<TProvider>>(
	provider: TProvider,
	modelId: TModelId,
): Model<CatalogApi<(typeof MODELS)[TProvider][TModelId]>> {
	return chatModels(provider).find((model) => model.id === modelId) as Model<CatalogApi<(typeof MODELS)[TProvider][TModelId]>>;
}

export function getBuiltinImageModel<
	TProvider extends BuiltinProvider,
	TModelId extends BuiltinImageModelId<TProvider>,
>(_provider: TProvider, _modelId: TModelId): ImageModel<CatalogApi<(typeof IMAGE_MODELS)[TProvider][TModelId]>> {
	return undefined as unknown as ImageModel<CatalogApi<(typeof IMAGE_MODELS)[TProvider][TModelId]>>;
}

export function getBuiltinClassifierModel<
	TProvider extends BuiltinProvider,
	TModelId extends BuiltinClassifierModelId<TProvider>,
>(
	provider: TProvider,
	modelId: TModelId,
): ClassifierModel<CatalogApi<(typeof CLASSIFIER_MODELS)[TProvider][TModelId]>> {
	return classifierModels(provider).find((model) => model.id === modelId) as ClassifierModel<
		CatalogApi<(typeof CLASSIFIER_MODELS)[TProvider][TModelId]>
	>;
}

export function getBuiltinProviders(): BuiltinProvider[] {
	return ["anthropic", "openai"];
}

export function getBuiltinModelDataGeneratedAt(): number | undefined {
	const generatedAt = Date.parse(manifest.generatedAt);
	return Number.isNaN(generatedAt) ? undefined : generatedAt;
}

export function getBuiltinModels<TProvider extends BuiltinProvider>(
	provider: TProvider,
): Model<CatalogApi<(typeof MODELS)[TProvider][BuiltinChatModelId<TProvider>]>>[] {
	return chatModels(provider) as Model<CatalogApi<(typeof MODELS)[TProvider][BuiltinChatModelId<TProvider>]>>[];
}

export function getBuiltinImageModels<TProvider extends BuiltinProvider>(
	_provider: TProvider,
): ImageModel<CatalogApi<(typeof IMAGE_MODELS)[TProvider][BuiltinImageModelId<TProvider>]>>[] {
	return [];
}

export function getBuiltinClassifierModels<TProvider extends BuiltinProvider>(
	provider: TProvider,
): ClassifierModel<CatalogApi<(typeof CLASSIFIER_MODELS)[TProvider][BuiltinClassifierModelId<TProvider>]>>[] {
	return classifierModels(provider) as ClassifierModel<
		CatalogApi<(typeof CLASSIFIER_MODELS)[TProvider][BuiltinClassifierModelId<TProvider>]>
	>[];
}

export function getAllBuiltinModels<TProvider extends BuiltinProvider>(provider: TProvider): AnyModel[] {
	return [...chatModels(provider), ...classifierModels(provider)];
}

function api(name: string): ProviderStreams {
	for (const [id, streams] of BUILTIN_APIS) {
		if (name === id) return streams;
	}
	throw new Error(`Missing native API implementation for ${name}`);
}

function anthropicApiKeyAuth(): ApiKeyAuth {
	const standard = envApiKeyAuth("Anthropic API key", [ANTHROPIC_OAUTH_TOKEN_ENV, ANTHROPIC_API_KEY_ENV]);
	return {
		...standard,
		resolve: async (input) => {
			// Match Pi's order: stored or inline key, bearer token, OAuth token, API key.
			// ANTHROPIC_AUTH_TOKEN is a header, never an x-api-key value.
			if (!input.credential?.key) {
				input.signal.throwIfAborted();
				const token = await input.ctx.env(ANTHROPIC_AUTH_TOKEN_ENV);
				input.signal.throwIfAborted();
				if (token) return { auth: { headers: { Authorization: `Bearer ${token}` } }, source: ANTHROPIC_AUTH_TOKEN_ENV };
			}
			return standard.resolve(input);
		},
	};
}

export function builtinProviders(): Provider[] {
	const providers: Provider[] = [];
	if (useAnthropic) {
		providers.push(createProvider({
			id: "anthropic",
			name: "Anthropic",
			baseUrl: "https://api.anthropic.com",
			auth: { apiKey: anthropicApiKeyAuth() },
			models: chatModels("anthropic"),
			api: api("anthropic-messages"),
		}));
	}
	if (useOpenAI) {
		providers.push(createProvider({
			id: "openai",
			name: "OpenAI",
			baseUrl: "https://api.openai.com/v1",
			auth: { apiKey: envApiKeyAuth("OpenAI API key", ["OPENAI_API_KEY"]) },
			models: getAllBuiltinModels("openai"),
			api: api("openai-responses"),
		}));
	}
	return providers;
}

export function builtinModels(options?: CreateModelsOptions): MutableModels {
	const models = createModels(options);
	for (const provider of builtinProviders()) models.setProvider(provider);
	return models;
}

/**
 * Pi's model runtime always adds this provider. The profile keeps the provider id (so settings that name it still
 * resolve to a known provider) with no models and no way to configure it: Google sign-in is outside the profile.
 * Its stream functions are never reached, since a provider without models is never selected.
 */
export function googleAiUltraProvider(_client: GoogleAiUltraClient): Provider<"google-interactions"> {
	return createProvider<"google-interactions">({
		id: "google-ai-ultra",
		name: "Google AI Ultra plan",
		auth: { apiKey: { name: "Google AI Ultra plan", resolve: async () => undefined } },
		models: [],
		api: { stream: unavailableStream, streamSimple: unavailableStream },
	});
}

function unavailableStream(): never {
	throw new Error(`google-ai-ultra ${NOT_IN_PROFILE}`);
}

export function radiusProvider(_options: RadiusProviderOptions = {}): Provider<"pi-messages"> {
	throw new Error(`radius ${NOT_IN_PROFILE}`);
}
