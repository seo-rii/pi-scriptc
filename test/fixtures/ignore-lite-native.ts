// Native check for ignore-lite: runs test/fixtures/ignore-lite-corpus.ts through `ignore` and prints one line per case.
// In the native profile (tsconfig.json paths) "ignore" is the adapter, ignore-lite.ts; test/ignore-lite.test.mjs bundles
// this same entry for Node twice, with "ignore" as the adapter and as the real package, builds it with scriptc, and
// compares all three outputs byte for byte.
//
//   export PATH="$PWD/toolchain/node_modules/.bin:$PATH"
//   scriptc build test/fixtures/ignore-lite-native.ts -o out/ignore-lite/ignore-lite-native
import ignore from "ignore";
import { digest, type IgnoreLike, type IgnoreOptions } from "./ignore-lite-corpus.ts";

const factory = (options?: IgnoreOptions): IgnoreLike => ignore(options);

const lines = digest(factory);

// The shape skills.ts and package-manager.ts use: the matcher type, an optional shared matcher, add(string[]).
type IgnoreMatcher = ReturnType<typeof ignore>;

function walk(paths: readonly string[], ignoreMatcher?: IgnoreMatcher): string {
	const ig = ignoreMatcher ?? ignore();
	ig.add(["*.md", "!SKILL.md", "sub/"]);
	return paths.map((path: string): string => (ig.ignores(path) ? "1" : "0")).join("");
}

const shared: IgnoreMatcher = ignore().add(["x/"]);
const walked = ["a.md", "SKILL.md", "sub/SKILL.md", "x/SKILL.md", "y/z.md"];
lines.push(`WALK ${walk(walked)} ${walk(walked, shared)}`);

process.stdout.write(`${lines.join("\n")}\n`);
