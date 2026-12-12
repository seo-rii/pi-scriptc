// pi-scriptc adapter for "highlight.js/lib/core.js" and "highlight.js/lib/index.js" (tsconfig paths map both
// here). highlight.js is CommonJS that scriptc can only run as a Node island, so this profile highlights nothing:
// highlight() returns the code HTML-escaped with no spans, which Pi's renderer shows as plain text. Languages
// still register by name, so supportsLanguage() answers as with the real library for the eager grammars.
// Syntax colouring only matters to the interactive TUI, which is outside this build profile.

export interface HighlightLiteResult {
	value: string;
}

export interface HighlightLiteOptions {
	language: string;
	ignoreIllegals?: boolean;
}

export interface HighlightLiteLanguage {
	readonly name?: string;
}

export type HighlightLiteLanguageFactory = (hljs: HighlightLite) => HighlightLiteLanguage;

function escapeHtml(code: string): string {
	return code.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

export class HighlightLite {
	private readonly languages = new Map<string, HighlightLiteLanguage>();

	highlight(code: string, options: HighlightLiteOptions): HighlightLiteResult {
		if (!this.languages.has(options.language)) {
			throw new Error(`Unknown language: "${options.language}"`);
		}
		return { value: escapeHtml(code) };
	}

	highlightAuto(code: string, _languageSubset?: string[]): HighlightLiteResult {
		return { value: escapeHtml(code) };
	}

	getLanguage(name: string): HighlightLiteLanguage | undefined {
		return this.languages.get(name);
	}

	listLanguages(): string[] {
		return [...this.languages.keys()];
	}

	registerLanguage(name: string, language: HighlightLiteLanguageFactory): void {
		this.languages.set(name, language(this));
	}
}

const hljs = new HighlightLite();
export default hljs;
