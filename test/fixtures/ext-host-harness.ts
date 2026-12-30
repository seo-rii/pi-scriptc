// Bundled twice by test/ext-host.test.mjs with esbuild: everything the test needs from Pi's original sources, in one
// module. The "reference" bundle resolves the loader's jiti-loader.ts / jiti-static-loader.ts to upstream's originals
// (real jiti, in-process); the "factory" bundle keeps the staged overlays, i.e. the native build's sidecar importer.
export { createEventBus } from "pi-src/coding-agent/src/core/event-bus.ts";
export {
	clearExtensionCache,
	createExtensionRuntime,
	loadExtensions,
	loadExtensionsCached,
} from "pi-src/coding-agent/src/core/extensions/loader.ts";
export { ExtensionRunner } from "pi-src/coding-agent/src/core/extensions/runner.ts";
export { wrapRegisteredTool } from "pi-src/coding-agent/src/core/extensions/wrapper.ts";
export { SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
export { AuthStorage } from "pi-src/coding-agent/src/core/auth-storage.ts";
export { ModelRegistry } from "pi-src/coding-agent/src/core/model-registry.ts";
export { configureNativeCatalog } from "pi-src/ai/src/pi-scriptc/providers-all-native.ts";
export { ModelRuntime } from "pi-src/coding-agent/src/core/model-runtime.ts";
export { normalizeBuildSystemPromptOptions } from "pi-src/coding-agent/src/core/system-prompt.ts";
export { initTheme, theme } from "pi-src/coding-agent/src/modes/interactive/theme/theme.ts";
export {
	isExtensionSidecarRunning,
	setExtensionSidecarStderr,
	shutdownExtensionSidecar,
} from "pi-src/coding-agent/src/pi-scriptc/ext-sidecar.ts";
