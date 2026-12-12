/**
 * pi-scriptc native profile: stands in for providers/openrouter.ts (`@earendil-works/pi-ai/providers/openrouter`).
 * Pi's model runtime imports only `personalizeOpenRouterCatalog`, for the built-in OpenRouter provider, which the
 * profile does not have (see providers-all-native.ts). Same signature; the catalog is returned unchanged.
 */
import type { RefreshModelsContext } from "../models.ts";
import type { AnyModel } from "../types.ts";

export async function personalizeOpenRouterCatalog(
	catalog: readonly AnyModel[],
	_context: RefreshModelsContext,
): Promise<readonly AnyModel[]> {
	return catalog;
}
