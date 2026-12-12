// Bundled by test/ext-host.test.mjs with esbuild: everything the test needs from Pi's original sources plus the
// native-side client, in one module.
export { startDynamicExtensionHost, runDefaultAction } from "../../src/plugins/dynamic-host-client.ts";
export { createEventBus } from "pi-src/coding-agent/src/core/event-bus.ts";
export { createExtensionRuntime, loadExtensions } from "pi-src/coding-agent/src/core/extensions/loader.ts";
export { ExtensionRunner } from "pi-src/coding-agent/src/core/extensions/runner.ts";
export { wrapRegisteredTool } from "pi-src/coding-agent/src/core/extensions/wrapper.ts";
export { SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
export { AuthStorage } from "pi-src/coding-agent/src/core/auth-storage.ts";
export { ModelRegistry } from "pi-src/coding-agent/src/core/model-registry.ts";
export { ModelRuntime } from "pi-src/coding-agent/src/core/model-runtime.ts";
