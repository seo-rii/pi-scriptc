// Child process for test/ignore-lite.test.mjs: runs the ignore-lite corpus with process.platform set to "win32", so
// that index.js installs its Windows path handling (setupWindows: backslashes become slashes, "C:/..." is absolute)
// and the adapter's IS_WINDOWS is true. Both read the platform when they load, so it is set before either is loaded.
//
//   node test/fixtures/ignore-lite-win32.mjs <adapter bundle> <corpus bundle> <ignore package dir>
//
// Prints one JSON object: { platform, real: string[], lite: string[] }.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

Object.defineProperty(process, "platform", { value: "win32" });

const [adapterPath, corpusPath, realDir] = process.argv.slice(2);
const realIgnore = createRequire(pathToFileURL(realDir).href)(realDir);
const adapter = await import(pathToFileURL(adapterPath).href);
const corpus = await import(pathToFileURL(corpusPath).href);

// Paths whose handling depends on the Windows conversion: backslash separators, drive letters (either slash), the
// `\\?\` long-path prefix and characters that stop the conversion (`"<>|` and C0 controls).
const WIN_PATHS = [
	"a\\b",
	"a\\b\\",
	"a\\b\\c.js",
	"a/b\\c",
	"a\\\\b",
	"\\a",
	"\\\\a\\b",
	"\\\\?\\C:\\a",
	"\\\\?\\a",
	"\\\\.\\a",
	"C:\\a",
	"c:\\a",
	"C:/a",
	"C:a",
	"C:",
	"1:/a",
	"CC:/a",
	"a\\b\"",
	"a\\b<",
	"a\\b>",
	"a\\b|",
	"a\\b\t",
	"a\\b\n",
	"a\\b\u001F",
	"a\\b\u007F",
	".\\a",
	"..\\a",
	"..\\",
	".\\",
	"a\\..\\b",
	"node_modules\\x\\y.js",
	"build\\",
	"build\\x",
	"x\\build\\y",
	"a\\b\\c\\d.js",
	"skills\\foo\\tmp\\x.md",
	"abc\\",
	"\\",
];

const WIN_RULE_SETS = [
	["b"],
	["a/b"],
	["/a"],
	["a\\b"],
	["a\\\\b"],
	["build/", "!build/x"],
	["*", "!*/", "!*.js"],
	["node_modules", "x/"],
	["a/**", "!a/b/"],
	["tmp/", "!tmp/keep"],
];

function run(factory, isPathValid) {
	const lines = corpus.digest(factory);
	const outcome = (run) => {
		try {
			return JSON.stringify(run());
		} catch (error) {
			return `${error.constructor.name}: ${error.message}`;
		}
	};
	const result = (value) => (value && typeof value === "object" ? { i: value.ignored, u: value.unignored, r: value.rule?.pattern } : value);
	WIN_RULE_SETS.forEach((set, index) => {
		for (const options of [undefined, { allowRelativePaths: true }, { ignorecase: false }]) {
			const ig = factory(options);
			ig.add(set);
			for (const path of WIN_PATHS) {
				lines.push(
					`W${index} ${JSON.stringify(options)} ${JSON.stringify(path)} ${outcome(() => ig.ignores(path))} ${outcome(() => result(ig.test(path)))} ${outcome(() => result(ig.checkIgnore(path)))} ${outcome(() => result(ig.checkIgnore(`${path}/`)))}`,
				);
			}
		}
	});
	for (const path of WIN_PATHS) {
		lines.push(`WV ${JSON.stringify(path)} ${outcome(() => isPathValid(path))}`);
	}
	for (const seed of [11, 22, 33]) {
		lines.push(...corpus.fuzzDigest(factory, seed, 2000));
	}
	return lines;
}

process.stdout.write(
	JSON.stringify({
		platform: process.platform,
		real: run(realIgnore, realIgnore.isPathValid),
		lite: run(adapter.default, adapter.isPathValid),
	}),
);
