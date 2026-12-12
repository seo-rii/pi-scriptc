// Native check for hosted-git-info-lite: runs test/fixtures/hosted-git-info-lite-corpus.ts through
// `hostedGitInfo.fromUrl` and Pi's parseGitUrl (utils/git.ts) and prints one line per case. In the native profile
// (tsconfig.json paths) "hosted-git-info" is the adapter, hosted-git-info-lite.ts; test/hosted-git-info-lite.test.mjs
// bundles this same entry for Node twice, with "hosted-git-info" as the adapter and as the real package, builds it
// with scriptc, and compares all three outputs byte for byte.
//
//   export PATH="$PWD/toolchain/node_modules/.bin:$PATH"
//   scriptc build test/fixtures/hosted-git-info-lite-native.ts -o out/hosted-git-info-lite/hosted-git-info-lite-native
import process from "node:process";
import hostedGitInfo, { type GitHost, type HostedGitInfoOptions } from "hosted-git-info";
import { parseGitUrl } from "../../.stage/pi/packages/coding-agent/src/utils/git.ts";
import { digest, fuzzDigest, lruDigest, parseUrlDigest, piDigest } from "./hosted-git-info-lite-corpus.ts";

const fromUrl = (url: string, opts?: HostedGitInfoOptions): GitHost | undefined => hostedGitInfo.fromUrl(url, opts);

const lines = [
	...piDigest((source: string) => parseGitUrl(source)),
	...digest(fromUrl),
	...parseUrlDigest((url: string): URL | undefined => hostedGitInfo.parseUrl(url)),
	...fuzzDigest(fromUrl, 0x5eed, 3000),
	...lruDigest(fromUrl, "a"),
	...lruDigest(fromUrl, "b"),
];

process.stdout.write(`${lines.join("\n")}\n`);
