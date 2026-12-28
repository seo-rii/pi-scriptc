/**
 * Type checks only (`npm run typecheck`): Pi must provide everything that the plugin host's view of its extension API
 * (scripts/plugin-types.mjs) promises, so that code compiled against the view also runs in Pi.
 */
import type * as view from "pi-src/coding-agent/src/core/extensions/plugin-types.ts";
import type * as pi from "pi-src/coding-agent/src/core/extensions/types.ts";

type Extends<Narrow extends Wide, Wide> = Narrow;
// Renderers do not run in a host, and the view lets them return anything.
type NotCompared = "registerTool" | "registerToolRenderer";
type Renderers = "renderCall" | "renderResult";

export type Checked = [
	Extends<Omit<pi.ExtensionAPI, NotCompared>, Omit<view.ExtensionAPI, NotCompared>>,
	Extends<Omit<view.ToolDefinition, Renderers>, Omit<pi.ToolDefinition, Renderers>>,
	Extends<pi.ExtensionContext, view.ExtensionContext>,
	Extends<pi.ExtensionToolContext, view.ExtensionToolContext>,
	Extends<pi.ExtensionCommandContext, view.ExtensionCommandContext>,
];
