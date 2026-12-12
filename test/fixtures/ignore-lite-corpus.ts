// Fixed corpus for ignore-lite (overlays/pi/packages/coding-agent/src/pi-scriptc/ignore-lite.ts), the native port of
// ignore@7.0.8. `digest(factory)` runs every case through the given `ignore` factory and returns one stable text line
// per case, so the real package, the adapter under Node and the adapter compiled by scriptc can be compared line by
// line (test/ignore-lite.test.mjs, test/fixtures/ignore-lite-native.ts). No randomness.

export interface IgnoreLike {
	add(patterns: string | readonly string[]): IgnoreLike;
	ignores(path: string): boolean;
	test(path: string): IgnoreResult;
	checkIgnore(path: string): IgnoreResult;
}

export interface IgnoreResult {
	ignored: boolean;
	unignored: boolean;
	rule?: { pattern: string };
}

export interface IgnoreOptions {
	ignorecase?: boolean;
	ignoreCase?: boolean;
	allowRelativePaths?: boolean;
}

export type IgnoreFactory = (options?: IgnoreOptions) => IgnoreLike;

// Single patterns, one rule set each. Covers every REPLACERS step, the bracket scanner and checkPattern.
export const PATTERNS: string[] = [
	// plain names, dotfiles, case
	"abc",
	"ABC",
	"a",
	"b",
	"abc.js",
	".git",
	".gitignore",
	".env",
	"node_modules",
	"node_modules/",
	"dist/",
	"*.log",
	"important.log",
	// BOM, line terminators left on array elements
	"\uFEFFabc",
	"\uFEFF#abc",
	"abc\n",
	"abc\r\n",
	"abc\r",
	"\n",
	"a\nb",
	"\r\n",
	// trailing spaces and escaped spaces
	"abc ",
	"abc  ",
	"abc\\ ",
	"abc \\ ",
	"abc\\\\ ",
	"abc\\\\\\ ",
	"a b",
	"a\\ b",
	"a\\  ",
	"abc\t",
	"\t",
	"a\tb",
	"   ",
	" ",
	" abc",
	"foo bar",
	"foo\\ bar ",
	"with space/",
	// comments
	"#abc",
	"\\#abc",
	" #abc",
	"#",
	"\\#",
	"#!abc",
	// negation
	"!abc",
	"\\!abc",
	"!!abc",
	"!",
	"!/abc",
	"!\\!abc",
	"!\\#abc",
	"!abc/",
	// backslash escapes
	"\\*",
	"a\\*",
	"\\?",
	"a\\?b",
	"\\d",
	"\\b",
	"\\1",
	"\\/a",
	"a\\/b",
	"\\.",
	"\\a\\b\\c",
	"\\[abc]",
	"\\[a",
	"a\\]",
	"\\[a-z]",
	"\\[a-z\\]",
	"a\\[b\\\\]",
	"\\\\",
	"a\\\\",
	"\\\\\\",
	"a\\\\\\",
	"a\\",
	"\\",
	"\\\\*",
	"\\\\\\*",
	"a\\\\\\\\*",
	"\\**",
	"*\\*",
	"a\\\\*",
	"\\$",
	"\\^",
	// regex metacharacters taken literally
	"a.b",
	"a+b",
	"a(b)",
	"a{1}",
	"a^b",
	"a$b",
	"a|b",
	"$",
	"^",
	"(",
	")",
	"{",
	"}",
	"a]b",
	"]",
	"+",
	".",
	"..",
	// question mark
	"?",
	"a?",
	"?.js",
	"a?c",
	"??",
	"a/?",
	"?/",
	// slashes
	"/",
	"/abc",
	"abc/",
	"/abc/",
	"a/b",
	"/a/b",
	"a/b/",
	"a//b",
	"//a",
	"abc//",
	"/a/",
	// double star
	"**",
	"**/",
	"**/abc",
	"**/a/b",
	"a/**",
	"a/**/",
	"a/**/b",
	"a/**/**/b",
	"/**/a",
	"**/**",
	"a**b",
	"**a",
	"a**",
	"a/**b",
	"a**/b",
	"***",
	"**/*",
	"**/*.js",
	"a/**/*.js",
	"**/a/**",
	"**/a/",
	"/**",
	"/**/",
	"a/**/b/**/c",
	"**/node_modules/**",
	"build/**/*.map",
	// single star
	"*",
	"*.js",
	"*.JS",
	"a*",
	"*a*",
	"a*b*c",
	"*/",
	"*/a",
	"a/*",
	"a/*/",
	"/*",
	"/*.js",
	"a/*/b",
	"*.*",
	".*",
	"*~",
	"a*/b*",
	"*.min.*",
	"a*b*c*d*e",
	"x*y*",
	"*.",
	"a*.",
	"*b",
	"*/*",
	"*/*/",
	".*rc",
	".env*",
	"*.[jt]s",
	// bracket expressions
	"[abc]",
	"[a-z]",
	"[a-z].js",
	"[!a-c]",
	"[^a-c]",
	"[]a]",
	"[!]a]",
	"[a-]",
	"[-a]",
	"[z-a]",
	"[c-a]",
	"[a-c-e]",
	"[[:alpha:]]",
	"[[:digit:]]*",
	"[[:space:]]",
	"[[:upper:][:digit:]]",
	"[[:foo:]]",
	"[[:alpha:]",
	"[[:alpha]",
	"[[:]]",
	"[[::]]",
	"[[:constructor:]]",
	"[[:__proto__:]]",
	"[[:toString:]]",
	"[[:hasOwnProperty:]]",
	"[abc",
	"a[",
	"[",
	"[]",
	"[!]",
	"[\\]]",
	"[a\\-z]",
	"[\\",
	"[a-\\z]",
	"[a-\\\\]",
	"[*?.]",
	"[/]",
	"[!/]",
	"[a/b]",
	"a[/]b",
	"[.-0]",
	"[[]",
	"[[:x]",
	"[a-[:digit:]]",
	"[\\!a]",
	"[[:punct:]]",
	"[[:graph:]]",
	"[[:print:]]",
	"[[:cntrl:]]",
	"[[:xdigit:]]",
	"[[:lower:]]",
	"[[:blank:]]",
	"[[:alnum:]]",
	"[^[:alpha:]]",
	"x[0-9]y",
	"[a-c]*/",
	"*[!.]",
	"[^]]",
	"[]-a]",
	"[\\--a]",
	"[!-^]",
	// unicode, placeholder and marker characters
	"ü*",
	"日本",
	"日本/*",
	"ÄBC",
	"😀",
	"*😀*",
	"é.txt",
	"[é]*",
	"a\u0000b",
	"a\uE000",
	"\uE000",
	"\uE000*",
	// realistic .gitignore lines
	"/build",
	"coverage/",
	"*.tsbuildinfo",
	"!keep.log",
	".DS_Store",
	"logs/*.log",
	"src/**/*.test.ts",
];

// Paths checked against every pattern: files, nested files, directories (trailing slash), dotfiles, unicode,
// spaces, special characters, brackets.
export const PATHS: string[] = [
	"abc",
	"abc/",
	"ABC",
	"Abc.JS",
	"a",
	"a/",
	"b",
	"c",
	"d",
	"e",
	"z",
	"1",
	"a/b",
	"a/b/",
	"a/b/c",
	"a/b/c/",
	"a/b/c/d.js",
	"a/b/c/d.map",
	"a/x/b",
	"a/x/y/b",
	"a/x/y/b/",
	"a/b/x/c",
	"x/a/b",
	"x/a/",
	"x/a/b/c",
	"abc/def",
	"abc/def/",
	"abc/x/y/",
	"def/abc",
	"def/abc/",
	"x/abc",
	"x/abcd",
	"abcd",
	"ab",
	"abc.js",
	"a.js",
	"a.JS",
	"x/a.js",
	"x/y/a.js",
	"a.js/",
	".js",
	"abc.min.js",
	"a.b",
	"axb",
	"aXb",
	"a.",
	"a+b",
	"a(b)",
	"a{1}",
	"a^b",
	"a$b",
	"a|b",
	"a]b",
	"$",
	"^",
	"*",
	"a*",
	"?",
	"a?b",
	"a/xb",
	"b/1",
	"#abc",
	"!abc",
	"abc ",
	"abc\t",
	"a b",
	"a  b",
	"a ",
	"foo bar",
	"foo bar/",
	"with space/",
	"with space/x",
	"abc\\",
	"\\",
	"a\\b",
	"a\\",
	".git",
	".git/",
	".git/config",
	".gitignore",
	".env",
	".env.local",
	".bashrc",
	".hidden/",
	"node_modules",
	"node_modules/",
	"node_modules/foo/index.js",
	"x/node_modules/y",
	"x/node_modules/",
	"dist/",
	"dist/a.js",
	"src/dist/",
	"src/a.test.ts",
	"src/x/y/a.test.ts",
	"build",
	"build/",
	"build/x/y.map",
	"build/y.map",
	"debug.log",
	"important.log",
	"keep.log",
	"logs/important.log",
	"logs/x/debug.log",
	"coverage/",
	"coverage/lcov.info",
	"[abc]",
	"[a",
	"a]",
	"]",
	"(",
	"{",
	"x0y",
	"x/y/z/w",
	"a//b",
	"a//b/",
	"ü",
	"üx",
	"Üx",
	"日本",
	"日本/a",
	"日本/a/b",
	"äbc",
	"ÄBC",
	"😀",
	"x😀y",
	"é.txt",
	"É.txt",
	"E.txt",
	"a\tb",
	"\t",
	"-",
	"a-",
	"a/.js",
	"foo~",
	"a/**b",
	"a\uE000",
	"\uE000",
	"a.tsbuildinfo",
	".DS_Store",
	"x/.DS_Store",
	"function",
	"f }]",
	"/",
	"...",
	"..a",
	".a",
	"a/..",
	"a/./b",
	"a.b.c/",
	"rc",
	".rc",
	"x.rc",
];

// Paths that ignores() refuses (TypeError / RangeError), plus a few that look close but are valid.
export const PATH_CHECKS: string[] = [
	"",
	"/abc",
	"/",
	"//",
	"./abc",
	"./",
	".",
	"..",
	"../abc",
	"../",
	"...",
	"..abc",
	".abc",
	"abc/..",
	"abc/.",
	"a/../b",
	"C:\\abc",
	"c:/abc",
	"\\abc",
];

// Rule sets added as one array (negation, re-inclusion, parent directory checks, ordering, duplicates).
export const RULE_SETS: string[][] = [
	["*", "!*.js"],
	["*", "!*/", "!*.js"],
	["abc/", "!abc/def"],
	["abc", "!abc/def"],
	["/a", "!a/b"],
	["a/*", "!a/b"],
	["a/*", "!a/b/"],
	["node_modules", "!node_modules/foo"],
	["node_modules/*", "!node_modules/foo"],
	["*.log", "!important.log", "logs/"],
	["*.log", "!important.log"],
	["**/b", "!a/b"],
	["a/**", "!a/b/**", "a/b/c"],
	["a/**", "!a/b"],
	["!abc", "abc"],
	["abc", "!abc", "abc"],
	["abc", "!abc"],
	["abc", "abc", "!abc", "abc"],
	[".*", "!.gitignore"],
	["dist", "!dist/a.js"],
	["*", "!a/", "!a/b"],
	["*", "!a", "!a/b"],
	["/*", "!/a", "/a/*", "!/a/b"],
	["a/", "!a/b/", "a/b/c"],
	["*.js", "!x/*.js", "x/y/*.js"],
	["build/**/*.map", "!build/x/"],
	["#abc", "\\#abc", "!\\#abc"],
	["!abc", "!a"],
	["", "  ", "#", "abc"],
	["abc ", "!abc\\ "],
	["[abc]", "![b]"],
	["**", "!**/"],
	["**", "!**/", "!*.js"],
	["*", "!*/", "!a/b", "a/b/c"],
	["a/b", "!a"],
	["a", "!a/b"],
	["x", "!x/"],
	["x/", "!x"],
	["ABC", "!abc"],
	["\uFEFFabc", "!abc"],
	["a\nb", "b"],
	["ü*", "!üx"],
	["日本", "!日本/a"],
	["*.tsbuildinfo", ".DS_Store", "/build", "coverage/", "!coverage/lcov.info"],
	["src/**/*.test.ts", "!src/a.test.ts"],
	["*", "!abc/", "abc/x/"],
];

// Pattern text added as one string (split on CRLF/LF, blank lines and comments dropped).
export const STRING_SETS: string[] = [
	"a\nb\r\n!c\n# comment\n\n  \n",
	"*\n!*.js\n",
	"\uFEFF*.log\r\n!important.log\r\n",
	"abc\\\n!abc",
	"node_modules\n/build\ncoverage/\n*.tsbuildinfo\n!keep.log\n*.log\n",
	"",
	"\n\n",
	"# only comments\n#\n",
	"abc \nabc\\ \n",
	"a\r\r\nb",
];

// Pi-like scenario: skills.ts / package-manager.ts read each ignore file, prefix every line with the directory it
// sits in (prefixIgnorePattern, copied from .stage/pi/packages/coding-agent/src/core/skills.ts) and add the array.
export function prefixIgnorePattern(line: string, prefix: string): string | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("#") && !trimmed.startsWith("\\#")) return null;

	let pattern = line;
	let negated = false;

	if (pattern.startsWith("!")) {
		negated = true;
		pattern = pattern.slice(1);
	} else if (pattern.startsWith("\\!")) {
		pattern = pattern.slice(1);
	}

	if (pattern.startsWith("/")) {
		pattern = pattern.slice(1);
	}

	const prefixed = prefix ? `${prefix}${pattern}` : pattern;
	return negated ? `!${prefixed}` : prefixed;
}

export interface IgnoreFile {
	prefix: string;
	content: string;
}

export const PI_IGNORE_FILES: IgnoreFile[] = [
	{ prefix: "", content: "node_modules\n*.log\n!keep.log\n/build\n# comment\n\n.DS_Store\ntmp/\n" },
	{ prefix: "skills/", content: "draft-*\n!draft-keep\n/private\n*.bak\n" },
	{ prefix: "skills/foo/", content: "tmp/\n!tmp/keep\n\\#lit\n\\!bang\n/rooted\nnested/**/*.md\n   \n" },
	{ prefix: "skills/bar/", content: "*\n!SKILL.md\n!*/\n" },
	{ prefix: "extensions/", content: "*.js\n!index.js\ndist/\n[Tt]est*\n" },
];

export const PI_PATHS: string[] = [
	"skills/foo/SKILL.md",
	"skills/foo/tmp/x.md",
	"skills/foo/tmp/keep",
	"skills/foo/tmp/",
	"skills/foo/#lit",
	"skills/foo/!bang",
	"skills/foo/rooted",
	"skills/foo/x/rooted",
	"skills/foo/nested/a/b.md",
	"skills/foo/nested/b.md",
	"skills/foo/nested/b.txt",
	"skills/draft-1/SKILL.md",
	"skills/draft-keep/SKILL.md",
	"skills/draft-keep/",
	"skills/private/SKILL.md",
	"skills/x/private/SKILL.md",
	"skills/a.bak",
	"skills/bar/SKILL.md",
	"skills/bar/other.md",
	"skills/bar/sub/",
	"skills/bar/sub/SKILL.md",
	"skills/bar/sub/x.md",
	"extensions/index.js",
	"extensions/a.js",
	"extensions/dist/",
	"extensions/dist/index.js",
	"extensions/test-a.ts",
	"extensions/Test.ts",
	"extensions/sub/index.js",
	"node_modules/",
	"node_modules/x/SKILL.md",
	"a/node_modules/",
	"debug.log",
	"keep.log",
	"skills/keep.log",
	"build/",
	"skills/build/",
	"tmp/",
	"skills/tmp/",
	".DS_Store",
	"skills/.DS_Store",
	"README.md",
];

function errorText(error: unknown): string {
	if (error instanceof Error) {
		return `${error.name}: ${error.message}`;
	}
	return `thrown: ${String(error)}`;
}

function quote(text: string): string {
	return JSON.stringify(text);
}

// One character per path: 1 ignored, 0 not, E threw (the error text follows on the line).
function ignoresRow(ig: IgnoreLike, paths: readonly string[]): string {
	let bits = "";
	let errors = "";
	for (const path of paths) {
		try {
			bits += ig.ignores(path) ? "1" : "0";
		} catch (error) {
			bits += "E";
			errors += ` ${quote(path)}=${quote(errorText(error))}`;
		}
	}
	return bits + errors;
}

// Two characters per path, ignored and unignored, from test() (or checkIgnore()).
function testRow(ig: IgnoreLike, paths: readonly string[], check: boolean): string {
	let bits = "";
	let errors = "";
	for (const path of paths) {
		try {
			const result = check ? ig.checkIgnore(path) : ig.test(path);
			bits += (result.ignored ? "1" : "0") + (result.unignored ? "1" : "0") + " ";
		} catch (error) {
			bits += "EE ";
			errors += ` ${quote(path)}=${quote(errorText(error))}`;
		}
	}
	return bits + errors;
}

function tryAdd(ig: IgnoreLike, patterns: string | readonly string[]): string {
	try {
		ig.add(patterns);
		return "";
	} catch (error) {
		return ` add-threw=${quote(errorText(error))}`;
	}
}

export function digest(factory: IgnoreFactory): string[] {
	const lines: string[] = [];
	const dirPaths = PATHS.filter((path: string): boolean => path.endsWith("/"));

	PATTERNS.forEach((pattern: string, index: number): void => {
		const ig = factory();
		const added = tryAdd(ig, [pattern]);
		lines.push(`P${index} ${quote(pattern)}${added} ${ignoresRow(ig, PATHS)}`);

		const strict = factory({ ignorecase: false });
		tryAdd(strict, [pattern]);
		lines.push(`C${index} ${ignoresRow(strict, PATHS)}`);

		const legacy = factory({ ignoreCase: false });
		tryAdd(legacy, [pattern]);
		lines.push(`L${index} ${ignoresRow(legacy, PATHS.slice(0, 12))}`);

		// test() reports unignored too; checkIgnore() uses checkRegex for directory paths.
		const negated = factory();
		tryAdd(negated, ["*", `!${pattern}`]);
		lines.push(`N${index} ${ignoresRow(negated, PATHS)}`);
		lines.push(`T${index} ${testRow(negated, PATHS, false)}`);
		lines.push(`K${index} ${testRow(ig, dirPaths, true)}`);
	});

	RULE_SETS.forEach((set: string[], index: number): void => {
		const ig = factory();
		const added = tryAdd(ig, set);
		lines.push(`R${index} ${set.map((pattern: string): string => quote(pattern)).join(",")}${added} ${ignoresRow(ig, PATHS)}`);
		lines.push(`RT${index} ${testRow(ig, PATHS, false)}`);
		lines.push(`RK${index} ${testRow(ig, dirPaths, true)}`);

		// The same rules added one at a time, chained; and in reverse order.
		const chained = factory();
		for (const pattern of set) {
			chained.add(pattern).add([]);
		}
		lines.push(`RC${index} ${ignoresRow(chained, PATHS)}`);
		const reversed = factory();
		tryAdd(reversed, set.slice().reverse());
		lines.push(`RR${index} ${ignoresRow(reversed, PATHS)}`);
	});

	STRING_SETS.forEach((text: string, index: number): void => {
		const ig = factory();
		const added = tryAdd(ig, text);
		lines.push(`S${index} ${quote(text)}${added} ${ignoresRow(ig, PATHS)}`);
	});

	// Results stay right when rules are added after paths were already checked (the result cache is reset).
	{
		const ig = factory();
		ig.add("abc");
		const before = ignoresRow(ig, PATHS);
		ig.add(["!abc", "a/"]);
		const after = ignoresRow(ig, PATHS);
		ig.add("# nothing\n\n");
		const unchanged = ignoresRow(ig, PATHS);
		lines.push(`CACHE ${before} | ${after} | ${unchanged}`);
	}

	// Path validation: the error each check throws, with and without allowRelativePaths.
	for (const path of PATH_CHECKS) {
		const strict = factory();
		strict.add(["abc", "*.js", "a*"]);
		const relaxed = factory({ allowRelativePaths: true });
		relaxed.add(["abc", "*.js", "a*", "/x"]);
		lines.push(
			`V ${quote(path)} ${ignoresRow(strict, [path])} ${testRow(strict, [path], false)} ${ignoresRow(relaxed, [path])} ${testRow(relaxed, [path], false)}`,
		);
	}

	// Pi-like scenario: prefixed patterns from nested ignore files, one add() per file.
	{
		const ig = factory();
		for (const file of PI_IGNORE_FILES) {
			const patterns = file.content
				.split(/\r?\n/)
				.map((line: string): string | null => prefixIgnorePattern(line, file.prefix))
				.filter((line): line is string => Boolean(line));
			if (patterns.length > 0) {
				ig.add(patterns);
			}
			lines.push(`PI ${patterns.map((pattern: string): string => quote(pattern)).join(",")}`);
		}
		lines.push(`PIR ${ignoresRow(ig, PI_PATHS)}`);
		lines.push(`PIT ${testRow(ig, PI_PATHS, false)}`);
	}

	for (const line of adversarialDigest(factory)) {
		lines.push(line);
	}

	return lines;
}

// ---------------------------------------------------------------------------------------------------------------------
// Adversarial cases (verify pass). Each group targets a place where ignore-lite is built differently from index.js
// (the exec-loop `replaceWith`, the placeholder restore, the pinWildcards tokens, the charAt reads, the Map caches,
// the parent-directory walk) or where a native regular expression / string engine could disagree with V8 (case
// folding under the `i` flag without `u`, `.` against line terminators, surrogate halves in classes).

// Single patterns, run like PATTERNS but against ADV_PATHS.
export const ADV_PATTERNS: string[] = [
	// case folding without the `u` flag: non-ASCII characters never fold onto ASCII ones
	"ſ",
	"s",
	"S",
	"k",
	"K",
	"\u212A",
	"µ",
	"μ",
	"σ",
	"Σ",
	"ß",
	"SS",
	"İ",
	"ı",
	"i",
	"I",
	"ǅ",
	"ﬀ",
	"[Z-a]",
	"[Z-a]x",
	"[^Z-a]",
	"[A-Z]",
	"[!A-Z]",
	"[[:upper:]]",
	"[[:lower:]]x",
	"[ſ]",
	"[a-z]x",
	"ω",
	"\u2126",
	"[ω]",
	// `.` and `$` against line terminators in paths
	"a/**",
	"**/b",
	"a/**/b",
	"**/",
	"*",
	"?",
	"a?b",
	"[^a]",
	"a*",
	"\u2028",
	"a\u2028",
	// surrogate halves in classes and wildcards
	"[😀]",
	"[a-😀]",
	"[😀-a]",
	"[!😀]",
	"😀*",
	"\\😀",
	"?😀",
	"*😀",
	"[\uD83D]",
	// ten and more held-aside pieces (placeholder indices of two digits)
	"[a][b][c][d][e][f][g][h][i][j][k][l]",
	"\\a\\b\\c\\d\\e\\f\\g\\h\\i\\j\\k\\l",
	"[a]*[b]*[c]*[d]*[e]*[f]*[g]*[h]*[i]*[j]*[k]*",
	"[a]1[b]2[c]3[d]4[e]5[f]6[g]7[h]8[i]9[j]0[k]",
	"\\(\\)\\{\\}\\.\\+\\|\\^\\$\\?\\#\\!",
	// pinWildcards token shapes
	"*\\.*",
	"*?*",
	"*[ab]*",
	"*\\[*",
	"*.*.*",
	"a*\\**",
	"**a*b",
	"*(*",
	"*)*",
	"*a*/",
	"*a*/*b*",
	"a/**/*b*c*",
	"*[]*",
	"*[!a]*b",
	"a**b**c",
	"*\\\\*",
	// escape and trailing-space corners
	"\\\\\\",
	"a\\\\\\",
	"\\\\\\\\\\",
	"\\ ",
	"\\  ",
	" \\ ",
	"\\\t",
	"\\\u0000",
	"\\\uE000",
	"\\\uFEFF",
	"\uFEFF\uFEFFa",
	"\\\\\\\\\\*",
	"a\\\\\\\\\\\\*",
	"/\\*",
	"/\\\\*",
	"a\\ \\ ",
	"a \\  ",
	"a\\\\  ",
	// negation and comment corners
	"#!",
	"\\#!",
	"!#a",
	"!\\!",
	"!!",
	"!\\#",
	"! a",
	"!\\ ",
	// line terminators left on one array element
	"a\r",
	"a\rb",
	"a\n\r",
	"\r",
	"a\r\n\r\n",
	"a\\\n",
	// globstar corners
	"/**/*",
	"**/**/a",
	"a/**/**",
	"**/a/**/b/**",
	"a/**/",
	"**/a/",
	// dot segments (taken literally)
	"a/./b",
	"a/../b",
	"./a",
	"../a",
	".",
	"*/..",
	// an escaped backslash before a regex metacharacter: index.js unescapes the metacharacter as well, so the rule is a
	//   broken or different regular expression (a SyntaxError from ignores(), an alternation, a quantifier)
	"a\\\\)",
	"\\\\(",
	"a\\\\(b",
	"a\\\\|b",
	"\\\\|",
	"a\\\\+",
	"a\\\\.b",
	"a\\\\$",
	"a\\\\^b",
	"a\\\\{2}",
	"a\\\\{2,1}",
	"a\\\\{1,2}",
	"a\\\\{",
	"a\\\\}",
	"a\\\\{1,}b",
	"a\\\\)|(b",
	"[a]\\\\)",
	"a/\\\\(",
	// Object.prototype member names
	"__proto__",
	"constructor",
	"toString/",
	"[[:valueOf:]]",
	"[[:__defineGetter__:]]",
	"[[:toLocaleString:]]",
	"[[:propertyIsEnumerable:]]",
	// an Object.prototype expansion ends the class early, so what follows it is regex syntax: valid, or a
	//   SyntaxError thrown by add() (the class probe)
	"[[:toString:](]",
	"[[:toString:])]",
	"[[:constructor:]{2,1}]",
	"[[:valueOf:]\\(]",
	"[[:valueOf:]*]",
	"[[:valueOf:]+]",
	"[[:valueOf:]?]",
	"[[:valueOf:]|]",
	"[[:valueOf:]$]",
	"[[:valueOf:]^]",
	"[[:valueOf:]a-z]",
	"[[:__proto__:]b-a]",
];

// Paths for ADV_PATTERNS and the groups below.
export const ADV_PATHS: string[] = [
	"s",
	"S",
	"ſ",
	"k",
	"K",
	"\u212A",
	"µ",
	"μ",
	"Μ",
	"σ",
	"ς",
	"Σ",
	"ß",
	"SS",
	"ss",
	"ẞ",
	"İ",
	"ı",
	"i",
	"I",
	"ǅ",
	"ǆ",
	"Ǆ",
	"ﬀ",
	"ff",
	"Z",
	"z",
	"_",
	"`",
	"^",
	"[",
	"\\",
	"A",
	"a",
	"x",
	"ax",
	"Ax",
	"_x",
	"a\nb",
	"a/\n",
	"a/\nb",
	"\n/b",
	"x\ny/b",
	"a/b\n",
	"a/\u2028",
	"a/\r",
	"a/\u2029/b",
	"a\u2028b",
	"\u2028",
	"a\u2028",
	"😀",
	"\uD83D",
	"\uDE00",
	"a😀",
	"😀x",
	"x/😀",
	"x😀",
	"b",
	"b/",
	"a/",
	"a/b",
	"a/b/",
	"a/x/b",
	"a/x/b/",
	"a/b/c",
	"a/b/c/b",
	"a/x/a/y/b/z",
	"a.b",
	"a.b.c",
	"aXb.cd",
	"a\u0000b",
	"\u0000",
	"a\uE000",
	"\uE000",
	"\uFEFFa",
	"a b",
	"a  ",
	"a ",
	" ",
	"a\t",
	"\t",
	"__proto__",
	"constructor",
	"toString",
	"toString/",
	"hasOwnProperty",
	"__proto__/a",
	"constructor/",
	"valueOf",
	"abcdefghijkl",
	"x/abcdefghijkl",
	"a1b2c3d4e5f6g7h8i9j0k",
	"aabbccddeeffgghhiijjkk",
	"()[]{}.+|^$?#!",
	"a/./b",
	"a/../b",
	"a/..",
	"a..b",
	"x.y",
	"x.y.z",
	"xy",
	"(",
	")",
	"a(b",
	"a)b",
	"ab*",
	"a*b",
	"a**b",
	"aXbYc",
	"aXbYcZ",
	"a\\b",
	"a\\",
	"\\\\",
	"a\\\\b",
	"a\\xb",
	"a\\{",
	"a\\}",
	"a\\$",
	"a\\^b",
	"a\\\\",
	"a\\\\\\b",
	"a\\)",
	"a\\(b",
	"a\\|b",
	"a\\+",
	"a\\.b",
	"a\\{2}",
	"a\r",
	"a\rb",
	"#a",
	"!",
	"!a",
	"#!",
	" a",
	"x/a/y/b/",
	"[]",
	"*",
	"x[]y",
	"ab",
	"bb",
	"cb",
	"a.",
	"..",
	"...",
	"f",
	"function Object() { [native code] }",
	"o",
	"t",
	"[object Object]",
	"}",
	"}}",
	"]",
	"x]",
	"e }]",
	"e }}]",
	"e ]",
	"e }",
	"b-a",
	"a/\u0085",
	"a/\u000B",
	"a/\u000C",
	"\u0085/b",
	"\u2126",
	"ω",
	"Ω",
];

// Rule sets (ADV_PATHS): the basename shortcut on and off, Object.prototype names in the caches, negation corners.
export const ADV_RULE_SETS: string[][] = [
	// fewer than half basename-only: the full path is matched against every rule
	["a/b", "c/d", "x/y", "b"],
	["a/b", "c/d", "b", "!x/b"],
	["x/", "a/b", "c/d/", "!a/b/x"],
	// half or more basename-only: basename-only rules see the last segment
	["b", "x", "a/b", "!a/x/b"],
	["b/", "!a/b/", "x"],
	["*", "!*/", "a/b"],
	// Object.prototype names as rules and as cached paths
	["__proto__", "!constructor"],
	["toString/", "valueOf"],
	["*", "!*/", "!__proto__", "!constructor/"],
	["__proto__/", "!__proto__/a"],
	// case folding across rules
	["S", "!ſ"],
	["k", "!\u212A"],
	["σ", "!ς"],
	["[Z-a]", "!A"],
	// globstar and line terminators
	["a/**", "!a/\n"],
	["**/b", "!x\ny/b"],
	// negation corners
	["!*", "*", "!a"],
	["a", "!a/", "a/b"],
	["*", "!a", "a/*", "!a/b", "a/b/*", "!a/b/c"],
	["a/**/b", "!a/x/b", "a/x/b/"],
];

// Directory paths for checkIgnore(), which never runs the relative-path check on a path that ends in a slash.
export const ADV_CHECK_PATHS: string[] = [
	"/",
	"//",
	"///",
	"/a/",
	"/a/b/",
	"./a/",
	"./",
	"../",
	"../a/b/",
	"a//b/",
	"a//",
	"//a//b//",
	"a/b/",
	"a/",
	"b/",
	"__proto__/",
	"a\\b/",
	"C:/a/",
	"",
	"a",
	"/a",
	"./a",
];

export const ADV_CHECK_RULE_SETS: string[][] = [
	["a/"],
	["a/*"],
	["*"],
	["/a"],
	["**/b/"],
	["a/", "!a/b/"],
	["b", "!a/b"],
	["/a/b/", "a//"],
	["*/", "!a/"],
	[""],
];

// Option combinations (ignorecase is the legacy spelling; ignoreCase wins when both are given).
export const ADV_OPTIONS: IgnoreOptions[] = [
	{},
	{ ignorecase: false },
	{ ignoreCase: false },
	{ ignorecase: false, ignoreCase: true },
	{ ignorecase: true, ignoreCase: false },
	{ ignorecase: false, ignoreCase: undefined },
	{ ignorecase: undefined, ignoreCase: undefined },
	{ allowRelativePaths: false },
	{ allowRelativePaths: true },
	{ allowRelativePaths: true, ignoreCase: false },
];

export const ADV_OPTION_PATHS: string[] = [
	"abc",
	"ABC",
	"Abc/",
	"xay",
	"XAY",
	"x/Y",
	"/abc",
	"./abc",
	"../ABC",
	"",
	".",
	"..",
	"abc/..",
	"/",
	"//abc",
	"./",
	"a//abc",
];

// add() inputs: the result is the add outcome and the ignores() row after it.
export const ADV_ADD_INPUTS: string[] = [
	"",
	"\r",
	"\r\n",
	"\n\r",
	"a\\",
	"a\\\nb",
	"a\r\rb",
	"\uFEFFa\nb",
	"a\n\n\n!a",
	"  \n\t\n\\ \n",
	"#a\n\\#a\n!#a",
	"a\u2028b",
	"a\u2029b\nc",
];

// Interleaved calls on one instance: the result caches (ignores, test, the test cache shared with checkIgnore) and
//   their reset on add().
function interleaved(factory: IgnoreFactory): string {
	const ig = factory();
	const steps: string[] = [];
	const record = (label: string, run: () => string): void => {
		try {
			steps.push(`${label}=${run()}`);
		} catch (error) {
			steps.push(`${label}=!${errorText(error)}`);
		}
	};
	const res = (result: IgnoreResult): string =>
		`${result.ignored ? 1 : 0}${result.unignored ? 1 : 0}${result.rule ? `:${result.rule.pattern}` : ""}`;
	ig.add("a/");
	record("k1", () => res(ig.checkIgnore("a/b/")));
	record("t1", () => res(ig.test("a/b")));
	record("i1", () => (ig.ignores("a/b") ? "1" : "0"));
	record("k2", () => res(ig.checkIgnore("a/")));
	ig.add(["!a/b", "!a/"]);
	record("t2", () => res(ig.test("a/b")));
	record("i2", () => (ig.ignores("a/b") ? "1" : "0"));
	record("k3", () => res(ig.checkIgnore("a/b/")));
	record("k4", () => res(ig.checkIgnore("a/")));
	ig.add(["", "# c", "x\\"]);
	record("t3", () => res(ig.test("a/b")));
	ig.add("__proto__/\n!constructor");
	record("i3", () => (ig.ignores("__proto__/x") ? "1" : "0"));
	record("i4", () => (ig.ignores("__proto__") ? "1" : "0"));
	record("i5", () => (ig.ignores("__proto__/") ? "1" : "0"));
	record("t4", () => res(ig.test("constructor")));
	record("k5", () => res(ig.checkIgnore("__proto__/")));
	record("k6", () => res(ig.checkIgnore("__proto__/x/")));
	record("t5", () => res(ig.test("toString")));
	record("i6", () => (ig.ignores("hasOwnProperty/x") ? "1" : "0"));
	// test() first fills the shared test cache with a parent; checkIgnore() then reads it
	const ig2 = factory();
	ig2.add(["d/*", "!d/e/"]);
	record("u1", () => res(ig2.test("d/e/f")));
	record("u2", () => res(ig2.checkIgnore("d/e/f/")));
	record("u3", () => res(ig2.checkIgnore("d/e/")));
	record("u4", () => res(ig2.test("d/e/")));
	record("u5", () => res(ig2.test("d/e")));
	record("u6", () => (ig2.ignores("d/e/f") ? "1" : "0"));
	record("u7", () => (ig2.ignores("d/e") ? "1" : "0"));
	return steps.join(" ");
}

// test() with the matched rule's pattern: which rule wins, and that a re-inclusion clears it.
function ruleRow(ig: IgnoreLike, paths: readonly string[]): string {
	const cells: string[] = [];
	for (const path of paths) {
		try {
			const result = ig.test(path);
			cells.push(result.rule ? quote(result.rule.pattern) : "-");
		} catch {
			cells.push("E");
		}
	}
	return cells.join(",");
}

// A small deterministic generator (xorshift32), so the fuzz cases are the same in Node and native.
class Xorshift {
	private state: number;

	constructor(seed: number) {
		this.state = seed >>> 0 || 1;
	}

	next(): number {
		let x = this.state;
		x ^= x << 13;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5;
		x >>>= 0;
		this.state = x;
		return x;
	}

	below(limit: number): number {
		return this.next() % limit;
	}

	pick(items: readonly string[]): string {
		return items[this.below(items.length)] ?? "";
	}
}

const FUZZ_PATTERN_PIECES: string[] = [
	"a", "b", "A", "/", "/", "*", "*", "*", "?", "[", "]", "!", "#", "\\", "\\", " ", "\t", "-", "^", ":", ".", "$",
	"(", ")", "{", "}", "+", "|", "\n", "\r", "\uFEFF", "\u0000", "\uE000", "ü", "Ü", "[:alpha:]", "[:digit:]", "**",
	"/**/", "0", "9", "z", "Z", "`", "😀", "\uD83D", "ſ", "K",
];

const FUZZ_PATH_PIECES: string[] = [
	"a", "b", "A", "B", "/", "/", "/", ".", "..", "-", "*", "?", "[", "]", "\\", " ", "\t", "ü", "Ü", "0", "z", "Z", "_",
	"`", "\n", "\u2028", "😀", "\uDE00", "ſ", "s", "S", "k", "K", "#", "!", ":",
];

function fuzzText(random: Xorshift, pieces: readonly string[], most: number): string {
	let count = 1 + random.below(most);
	let text = "";
	while (count-- > 0) {
		text += random.pick(pieces);
	}
	return text;
}

function fuzzPath(random: Xorshift): string {
	if (random.below(2) === 0) {
		return fuzzText(random, FUZZ_PATH_PIECES, 8);
	}
	const segments: string[] = [];
	const count = 1 + random.below(4);
	for (let index = 0; index < count; index++) {
		segments.push(fuzzText(random, FUZZ_PATH_PIECES, 3));
	}
	return segments.join("/") + (random.below(3) === 0 ? "/" : "");
}

const FUZZ_OPTIONS: IgnoreOptions[] = [{}, { ignorecase: false }, { allowRelativePaths: true }, { ignoreCase: false, allowRelativePaths: true }];

export interface FuzzCase {
	patterns: string[];
	options: IgnoreOptions;
	asString: boolean;
	paths: string[];
}

// Random rule sets (1-4 patterns, some negated, added as an array or as one string) with random paths.
export function fuzzCases(seed: number, count: number): FuzzCase[] {
	const random = new Xorshift(seed);
	const cases: FuzzCase[] = [];
	for (let iteration = 0; iteration < count; iteration++) {
		const patterns: string[] = [];
		const rules = 1 + random.below(4);
		for (let index = 0; index < rules; index++) {
			patterns.push((random.below(5) === 0 ? "!" : "") + fuzzText(random, FUZZ_PATTERN_PIECES, 7));
		}
		const options = FUZZ_OPTIONS[random.below(FUZZ_OPTIONS.length)] ?? {};
		const asString = random.below(5) === 0;
		const paths: string[] = [];
		for (let index = 0; index < 10; index++) {
			paths.push(fuzzPath(random));
		}
		cases.push({ patterns, options, asString, paths });
	}
	return cases;
}

export function fuzzDigest(factory: IgnoreFactory, seed: number, count: number): string[] {
	const lines: string[] = [];
	fuzzCases(seed, count).forEach((fuzz: FuzzCase, iteration: number): void => {
		const ig = factory(fuzz.options);
		const added = tryAdd(ig, fuzz.asString ? fuzz.patterns.join("\n") : fuzz.patterns);
		const paths = fuzz.paths;
		lines.push(
			`F${iteration} ${fuzz.patterns.map((pattern: string): string => quote(pattern)).join(",")}${added} ${ignoresRow(ig, paths)} | ${testRow(ig, paths, false)}| ${testRow(ig, paths, true)}| ${ruleRow(ig, paths)}`,
		);
	});
	return lines;
}

export function adversarialDigest(factory: IgnoreFactory): string[] {
	const lines: string[] = [];
	const dirPaths = ADV_PATHS.filter((path: string): boolean => path.endsWith("/"));

	ADV_PATTERNS.forEach((pattern: string, index: number): void => {
		const ig = factory();
		const added = tryAdd(ig, [pattern]);
		lines.push(`AP${index} ${quote(pattern)}${added} ${ignoresRow(ig, ADV_PATHS)}`);
		const strict = factory({ ignorecase: false });
		tryAdd(strict, [pattern]);
		lines.push(`AC${index} ${ignoresRow(strict, ADV_PATHS)}`);
		const negated = factory();
		tryAdd(negated, ["*", `!${pattern}`]);
		lines.push(`AT${index} ${testRow(negated, ADV_PATHS, false)}`);
		lines.push(`AK${index} ${testRow(ig, dirPaths, true)} ${testRow(ig, ADV_CHECK_PATHS, true)}`);
		lines.push(`AU${index} ${ruleRow(negated, ADV_PATHS)}`);
		// The same pattern behind three slash rules (basename shortcut off) and a string add.
		const full = factory();
		tryAdd(full, `q/r\ns/t\nu/v\n${pattern}`);
		lines.push(`AF${index} ${ignoresRow(full, ADV_PATHS)}`);
	});

	ADV_RULE_SETS.forEach((set: string[], index: number): void => {
		const ig = factory();
		const added = tryAdd(ig, set);
		lines.push(`AR${index} ${set.map((pattern: string): string => quote(pattern)).join(",")}${added} ${ignoresRow(ig, ADV_PATHS)}`);
		lines.push(`ART${index} ${testRow(ig, ADV_PATHS, false)}`);
		lines.push(`ARK${index} ${testRow(ig, dirPaths, true)}`);
		lines.push(`ARU${index} ${ruleRow(ig, ADV_PATHS)}`);
		// ignores() after test() on the same instance: the two caches are separate.
		lines.push(`ARI${index} ${ignoresRow(ig, ADV_PATHS)}`);
	});

	ADV_CHECK_RULE_SETS.forEach((set: string[], index: number): void => {
		const ig = factory();
		tryAdd(ig, set);
		lines.push(`ACK${index} ${testRow(ig, ADV_CHECK_PATHS, true)}`);
		// checkIgnore() first, then test()/ignores() over the shared and the separate cache
		lines.push(`ACT${index} ${testRow(ig, ADV_CHECK_PATHS, false)} ${ignoresRow(ig, ADV_CHECK_PATHS)}`);
		const relaxed = factory({ allowRelativePaths: true });
		tryAdd(relaxed, set);
		lines.push(`ACR${index} ${testRow(relaxed, ADV_CHECK_PATHS, false)} ${ignoresRow(relaxed, ADV_CHECK_PATHS)} ${testRow(relaxed, ADV_CHECK_PATHS, true)}`);
	});

	ADV_OPTIONS.forEach((options: IgnoreOptions, index: number): void => {
		const ig = factory(options);
		ig.add(["ABC", "x*Y", "!xA*"]);
		lines.push(`AO${index} ${ignoresRow(ig, ADV_OPTION_PATHS)} ${testRow(ig, ADV_OPTION_PATHS, false)} ${ruleRow(ig, ADV_OPTION_PATHS)}`);
	});

	ADV_ADD_INPUTS.forEach((text: string, index: number): void => {
		const ig = factory();
		const added = tryAdd(ig, text);
		const asArray = factory();
		tryAdd(asArray, [text]);
		lines.push(`AA${index} ${quote(text)}${added} ${ignoresRow(ig, ADV_PATHS)} ${ignoresRow(asArray, ADV_PATHS)}`);
	});

	lines.push(`AI ${interleaved(factory)}`);

	for (const line of fuzzDigest(factory, 0x9e3779b9, 1500)) {
		lines.push(line);
	}

	return lines;
}
