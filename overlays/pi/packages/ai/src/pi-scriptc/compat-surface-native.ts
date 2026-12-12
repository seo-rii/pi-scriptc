/**
 * pi-scriptc native profile: stands in for compat-surface.ts (patch 0016). The profile has one API
 * (openai-completions, registered by builtin-apis-native.ts) and no image generation, so compat.ts re-exports
 * none of the per-API lazy wrappers, image modules or legacy aliases.
 */
export {};
