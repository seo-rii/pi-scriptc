// Its own module, like string-enum.ts: a plugin that needs one function must not compile the whole SDK.
import {
	type BashToolOptions,
	createBashToolDefinition,
	createBashTool as createPiBashTool,
} from "pi-src/coding-agent/src/core/tools/bash.ts";

/**
 * Pi's tool also carries these two at run time, and extensions that spread it into their own tool rely on that. A
 * compiled spread copies only what the type declares.
 */
export function createBashTool(
	cwd: string,
	options?: BashToolOptions,
): ReturnType<typeof createPiBashTool> & { promptSnippet?: string; promptGuidelines?: string[] } {
	const { promptSnippet, promptGuidelines } = createBashToolDefinition(cwd, options);
	return { ...createPiBashTool(cwd, options), promptSnippet, promptGuidelines };
}
