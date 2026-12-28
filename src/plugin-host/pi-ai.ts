/**
 * `@earendil-works/pi-ai` for a separately compiled plugin: the package's main entry, and what Pi adds to it for
 * extensions (core/extensions/pi-ai-extension-view.ts). Pi's own view also has the older pi-ai/compat API, which
 * registers every provider when it loads. A plugin that needs it can import "@earendil-works/pi-ai/compat".
 */

import { Type } from "typebox";

export * from "pi-src/ai/src/index.ts";
export type { Static, TSchema } from "typebox";
export { Type };
export { StringEnum } from "./string-enum.ts";
