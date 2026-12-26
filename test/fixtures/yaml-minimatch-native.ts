// Native check for the yaml and minimatch fences that `scriptc coverage` lists in the worker (yaml@2.9.0
// Document.js:276 `delete this.directives` in setSchema(null); minimatch@11.0.13 index.js:223, the class extending
// `orig.Minimatch` inside minimatch.defaults). Pi reaches neither: it calls yaml only as `parse(text)` through
// utils/frontmatter.ts (the version is always "1.1" or "1.2" there), and minimatch only as `minimatch(path, pattern)`,
// `minimatch(id, glob, { nocase: true })` and `new Minimatch(pattern, { dot, noext, nocase }).match(path)`, never
// `defaults`. This entry runs representative inputs through exactly those calls, one line per case;
// test/yaml-minimatch-native.test.mjs runs it under Node and natively and compares the outputs byte for byte.
//
//   export PATH="$PWD/toolchain/node_modules/.bin:$PATH"
//   scriptc build test/fixtures/yaml-minimatch-native.ts -o out/yaml-minimatch/yaml-minimatch-native
import { Minimatch, minimatch } from "minimatch";
import { parseFrontmatter, stripFrontmatter } from "../../.stage/pi/packages/coding-agent/src/utils/frontmatter.ts";

const out: string[] = [];

// ---- yaml through Pi's frontmatter parser (skills, prompt templates, agent-session's stripFrontmatter) ----
const FRONTMATTER: readonly string[] = [
	"---\nname: my-skill\ndescription: Does a thing\n---\n# Body\n\ntext\n",
	"---\nname: pdf\ndescription: >\n  Folded description\n  over lines.\nlicense: MIT\nallowed-tools:\n  - Read\n  - Bash(git:*)\nmetadata:\n  version: 1.2\n  tags: [a, b, 'c d']\n---\nBody",
	"---\ndescription: |\n  Literal\n    indented\n  block\nargument-hint: \"<file> [--flag]\"\n---\nUse $1 and $@\n",
	"\uFEFF---\r\nname: crlf\r\ndescription: with BOM and CRLF\r\n---\r\nbody line\r\n",
	"---\n---\nempty frontmatter",
	"---\n# only a comment\n---\nbody",
	"no frontmatter at all\n---\nx: 1\n---\n",
	"---\nunterminated: true\nbody without closing fence\n",
	"---\nnumbers: [1, -2, 3.5, 1e3, 0x1F, 0o17, .inf, -.inf, .nan, -0]\nbools: [true, false, True, yes, no, on, off]\nnulls: [null, ~, Null, ]\n---\n",
	"---\nstrings:\n  single: 'it''s'\n  double: \"tab\\tnewline\\n\\u00e9 \\U0001F600\"\n  plain: 'hello: world'\n  unicode: héllo 日本語 😀\n---\n",
	"---\nbase: &base\n  a: 1\n  b: 2\nderived:\n  <<: *base\n  b: 3\nlist: [*base, *base]\n---\n",
	"---\n%YAML 1.1\n---\nyes11: yes\noct: 0755\ndate: 2001-12-14\nsexagesimal: 1:20\n---\n",
	"---\n%YAML 1.2\n---\nyes12: yes\n---\n",
	"---\nexplicit: !!str 123\nint: !!int \"42\"\nfloat: !!float 1\nseq: !!seq [a]\nmap: !!map {k: v}\n---\n",
	"---\n? complex key\n: value\n\"quoted key\": 1\n123: numeric key\nnull: null key\n---\n",
	"---\nnested:\n  - name: a\n    items:\n      - x\n      - y: [1, {z: 2}]\n  - name: b\n---\n",
	"---\nflow: {a: 1, b: [2, 3], c: {d: e}}\nempty_map: {}\nempty_list: []\n---\n",
	"---\nlong: this is a very long plain scalar that continues\n  on the next line and the next\n  and is folded into one\n---\n",
	"---\nkeep: |+\n  trailing\n\nstrip: |-\n  no newline\nindent: |2\n    two extra\n---\n",
	"---\na: 1\na: 2\n---\nduplicate keys",
	"---\nkey: [unclosed\n---\n",
	"---\nkey: \"unterminated string\n---\n",
	"---\n  bad:\n indentation: here\n---\n",
	"---\n- just\n- a\n- list\n---\nbody",
	"---\njust a scalar\n---\nbody",
	"---\nkey: value # trailing comment\n# full line comment\nother: 'x' # c\n---\n",
	"---\nwindows_path: C:\\Users\\me\\skills\nregex: ^a.*b$\nurl: https://example.com/a?b=c#d\n---\n",
	"---\nmultidoc: 1\n---\nsecond: 2\n---\n",
	"---\nanchor_scalar: &s shared\nalias_scalar: *s\n---\n",
	"---\nbig: 12345678901234567890\nneg_exp: -1.5e-10\nstring_num: '007'\n---\n",
	"---\nname: \u201Csmart\u201D\ndescription: tab\there\n---\n",
	"---\r\nname: x\r\n---",
	"---\nname: x\n---",
	"---name: no newline after fence\n---\n",
];

for (let i = 0; i < FRONTMATTER.length; i++) {
	const text = FRONTMATTER[i];
	try {
		const { frontmatter, body } = parseFrontmatter(text);
		out.push(`Y${i} ok ${JSON.stringify(frontmatter)} body=${JSON.stringify(body)} strip=${JSON.stringify(stripFrontmatter(text))}`);
	} catch (error) {
		out.push(`Y${i} error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
	}
}

// ---- minimatch as package-manager.ts, model-resolver.ts and find.ts call it ----
const PATTERNS: readonly string[] = [
	"*.md",
	"SKILL.md",
	"skills/**",
	"skills/*",
	"**/SKILL.md",
	"skills/*/SKILL.md",
	"prompts/*.md",
	"src/**/*.ts",
	"**/*.test.ts",
	"**",
	"*",
	"?",
	"foo?.md",
	"[abc]*.ts",
	"[!abc]*.ts",
	"[a-z]*",
	"*.{ts,js}",
	"{a,b}/{c,d}",
	"{1..3}.txt",
	".hidden/*",
	"**/.hidden/**",
	"a/**/b",
	"a/b/c",
	"./skills/x",
	"/abs/path/*.md",
	"/home/user/project/skills/**",
	"C:/Users/*/skills/**",
	"src\\*.ts",
	"a\\*b",
	"*.MD",
	"+(a|b).md",
	"@(x|y).md",
	"!(*.md)",
	"*(a|b)",
	"?(a).md",
	"#comment",
	"",
	"!negated/*",
	"*sonnet*",
	"anthropic/*",
	"*gpt-4*",
	"claude-*-4*",
	"openai/gpt-[45]*",
	"*/claude-opus-*",
	"**/node_modules/**",
	"dir/",
	"dir/**/",
	"[[:alpha:]]*",
	"*.[ch]",
	"日本/*.md",
];

const PATHS: readonly string[] = [
	"README.md",
	"SKILL.md",
	"readme.MD",
	"skills",
	"skills/foo",
	"skills/foo/SKILL.md",
	"skills/foo/bar/SKILL.md",
	"skills/.hidden/SKILL.md",
	".hidden/x",
	".hidden",
	"prompts/a.md",
	"prompts/sub/a.md",
	"src/a.ts",
	"src/a/b/c.ts",
	"src/a.test.ts",
	"src/.d/e.ts",
	"a.ts",
	"b.js",
	"d.ts",
	"z.ts",
	"a/c",
	"b/d",
	"a/b",
	"a/x/y/b",
	"a/b/c",
	"1.txt",
	"4.txt",
	"foo1.md",
	"foo12.md",
	"a.md",
	"x.md",
	"aab",
	"a*b",
	"a\\*b",
	"src\\a.ts",
	"/abs/path/a.md",
	"/home/user/project/skills/x/SKILL.md",
	"C:/Users/me/skills/s/SKILL.md",
	"anthropic/claude-sonnet-4-5",
	"anthropic/Claude-Sonnet-4",
	"claude-opus-4-1",
	"openai/gpt-4o",
	"openai/gpt-5",
	"openrouter/openai/gpt-4.1",
	"node_modules/x/y.js",
	"pkg/node_modules/z",
	"dir",
	"dir/x",
	"x.c",
	"x.h",
	"日本/テキスト.md",
	"",
];

interface Variant {
	label: string;
	run: (path: string, pattern: string) => boolean;
}

const VARIANTS: readonly Variant[] = [
	// package-manager.ts matchesAnyPattern: default options.
	{ label: "default", run: (path: string, pattern: string): boolean => minimatch(path, pattern) },
	// model-resolver.ts: case-insensitive model globs.
	{ label: "nocase", run: (path: string, pattern: string): boolean => minimatch(path, pattern, { nocase: true }) },
	// The same two on Windows, where minimatch's default platform is win32 (an explicit platform emulates it).
	{ label: "win32", run: (path: string, pattern: string): boolean => minimatch(path, pattern, { platform: "win32" }) },
	{
		label: "win32-nocase",
		run: (path: string, pattern: string): boolean => minimatch(path, pattern, { nocase: true, platform: "win32" }),
	},
	// find.ts on Windows: new Minimatch(pattern with a trailing '/**' turned into '/**/*', { dot, noext, nocase }).
	{
		label: "find",
		run: (path: string, pattern: string): boolean =>
			new Minimatch(pattern.replace(/\/\*\*$/, "/**/*"), {
				dot: true,
				noext: true,
				nocase: pattern === pattern.toLowerCase(),
				platform: "win32",
			}).match(path),
	},
];

for (const variant of VARIANTS) {
	for (const pattern of PATTERNS) {
		let bits = "";
		for (const path of PATHS) {
			try {
				bits += variant.run(path, pattern) ? "1" : "0";
			} catch (error) {
				bits += "E";
			}
		}
		out.push(`M ${variant.label} ${JSON.stringify(pattern)} ${bits}`);
	}
}

// A Minimatch is reused for many paths in find.ts: one instance, many matches.
const reused = new Minimatch("src/**/*.ts", { dot: true, noext: true, nocase: true, platform: "win32" });
out.push(`R ${PATHS.map((path: string): string => (reused.match(path) ? "1" : "0")).join("")}`);
out.push(`COUNTS yaml=${FRONTMATTER.length} patterns=${PATTERNS.length} paths=${PATHS.length} variants=${VARIANTS.length}`);
process.stdout.write(`${out.join("\n")}\n`);
