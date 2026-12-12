/**
 * pi-scriptc: stands in for core/extensions/extension-module-resolution.ts (patch 0014) in the native profile.
 *
 * The overlay createJiti (ext-sidecar.ts) hands the module path to the Node extension host, and the host loads it
 * with real jiti and Pi's own resolution options. Nothing in this process resolves extension imports, so there are
 * no options to compute, and the CommonJS require and the virtual module table stay out of the binary.
 */
export async function getExtensionModuleResolutionOptions(
	_usesEmbeddedModules: boolean,
	_isTypeScriptSourceRuntime: boolean,
): Promise<Record<string, unknown>> {
	return {};
}
