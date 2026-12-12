// pi-scriptc adapter for "highlight.js/lib/languages/*.js": every grammar is an empty definition (see
// highlight-lite.ts), registered under the name Pi gives it.
import type { HighlightLiteLanguage } from "./highlight-lite.ts";

export default function language(_hljs: unknown): HighlightLiteLanguage {
	return {};
}
