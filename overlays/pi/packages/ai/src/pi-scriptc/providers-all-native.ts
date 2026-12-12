/**
 * pi-scriptc native profile: stands in for providers/all.ts (`@earendil-works/pi-ai/providers/all`).
 *
 * The profile has no built-in provider catalog: models come from the user's models.json (OpenAI-compatible
 * endpoints) and from extensions. Every export keeps its upstream signature (the types still come from the
 * generated catalog, as type-only imports), so callers compile unchanged; the catalogs are simply empty.
 */
import type { CLASSIFIER_MODELS, IMAGE_MODELS, MODELS } from "../models.generated.ts";
import { type CreateModelsOptions, createModels, createProvider, type MutableModels, type Provider } from "../models.ts";
import type { GoogleAiUltraClient } from "../providers/google-ai-ultra.ts";
import type { RadiusProviderOptions } from "../providers/radius.ts";
import type { AnyModel, ClassifierModel, ImageModel, Model } from "../types.ts";

export type BuiltinProvider = keyof typeof MODELS;

type BuiltinChatModelId<TProvider extends BuiltinProvider> = keyof (typeof MODELS)[TProvider];
type BuiltinImageModelId<TProvider extends BuiltinProvider> = keyof (typeof IMAGE_MODELS)[TProvider];
type BuiltinClassifierModelId<TProvider extends BuiltinProvider> = keyof (typeof CLASSIFIER_MODELS)[TProvider];
type CatalogApi<TEntry> = TEntry extends { api: infer TApi extends string } ? TApi : never;

const NOT_IN_PROFILE = "is not available: the pi-scriptc native profile has no built-in provider catalog (use models.json)";

export function getBuiltinModel<TProvider extends BuiltinProvider, TModelId extends BuiltinChatModelId<TProvider>>(
	_provider: TProvider,
	_modelId: TModelId,
): Model<CatalogApi<(typeof MODELS)[TProvider][TModelId]>> {
	return undefined as unknown as Model<CatalogApi<(typeof MODELS)[TProvider][TModelId]>>;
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
	_provider: TProvider,
	_modelId: TModelId,
): ClassifierModel<CatalogApi<(typeof CLASSIFIER_MODELS)[TProvider][TModelId]>> {
	return undefined as unknown as ClassifierModel<CatalogApi<(typeof CLASSIFIER_MODELS)[TProvider][TModelId]>>;
}

export function getBuiltinProviders(): BuiltinProvider[] {
	return [];
}

export function getBuiltinModelDataGeneratedAt(): number | undefined {
	return undefined;
}

export function getBuiltinModels<TProvider extends BuiltinProvider>(
	_provider: TProvider,
): Model<CatalogApi<(typeof MODELS)[TProvider][BuiltinChatModelId<TProvider>]>>[] {
	return [];
}

export function getBuiltinImageModels<TProvider extends BuiltinProvider>(
	_provider: TProvider,
): ImageModel<CatalogApi<(typeof IMAGE_MODELS)[TProvider][BuiltinImageModelId<TProvider>]>>[] {
	return [];
}

export function getBuiltinClassifierModels<TProvider extends BuiltinProvider>(
	_provider: TProvider,
): ClassifierModel<CatalogApi<(typeof CLASSIFIER_MODELS)[TProvider][BuiltinClassifierModelId<TProvider>]>>[] {
	return [];
}

export function getAllBuiltinModels<TProvider extends BuiltinProvider>(_provider: TProvider): AnyModel[] {
	return [];
}

export function builtinProviders(): Provider[] {
	return [];
}

export function builtinModels(options?: CreateModelsOptions): MutableModels {
	return createModels(options);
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
