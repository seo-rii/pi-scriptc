// Corpus for the hosted-git-info-lite differential test (test/hosted-git-info-lite.test.mjs) and its native entry
// (test/fixtures/hosted-git-info-lite-native.ts). Plain TypeScript that scriptc compiles: no dynamic keys, explicit
// return types on callbacks, every value printed through `q`.
//
// `digest(fromUrl)` prints, for every input and every options variant, whether fromUrl returns nothing, throws, or a
// GitHost, and then every field of it (type, domain, user, auth, project, committish, default, opts, protocols,
// treepath, blobpath, editpath, hash(), getDefaultRepresentation()) and whether a second call returns the same
// instance. `lruDigest` checks the cache's eviction order (which inputs give back the same instance), and `piDigest`
// runs Pi's own parseGitUrl (utils/git.ts) over PI_SOURCES.
import type { GitHost, HostedGitInfoOptions } from "hosted-git-info";
import type { GitSource } from "../../.stage/pi/packages/coding-agent/src/utils/git.ts";

export type FromUrl = (url: string, opts?: HostedGitInfoOptions) => GitHost | undefined;

export type ParseUrl = (url: string) => URL | undefined;

export type ParseGitUrl = (source: string) => GitSource | null;

export function q(value: string | null | undefined): string {
	if (value === undefined) return "undefined";
	if (value === null) return "null";
	return JSON.stringify(value);
}

// ----- inputs -----

const SHORTCUTS: readonly string[] = ["github", "gitlab", "bitbucket", "gist", "sourcehut"];

const SHORTCUT_TAILS: readonly string[] = [
	"u/p",
	"u/p.git",
	"u/p#c0ffee",
	"u/p#semver:^1.0.0",
	"u/p#feature%2Fx",
	"u/p#%E0%A4%A",
	"u/p%",
	"%E0%A4%A/p",
	"p",
	"p.git",
	"",
	"/u/p",
	"//u/p",
	"user@u/p",
	"user:pw@u/p#v1",
	"a/b/c",
	"g/sub/p.git#main",
	"u%20x/p",
	"U/P",
	"/p",
	"u/",
	"u/p#",
	"u/p#a#b",
	"~u/p",
	"u/p?q=1#r",
];

const DOMAINS: readonly string[] = [
	"github.com",
	"gitlab.com",
	"bitbucket.org",
	"gist.github.com",
	"git.sr.ht",
	"www.github.com",
	"GitHub.COM",
	"www.gitlab.com",
	"example.com",
];

const PATHS: readonly string[] = ["u/p", "u/p.git", "~u/p", "g/sub/p", "abc123", "u/abc123.git"];

// Each form takes a domain and a path.
const FORMS: readonly ((domain: string, path: string) => string)[] = [
	(d: string, p: string): string => `https://${d}/${p}`,
	(d: string, p: string): string => `https://${d}/${p}#c0ffee`,
	(d: string, p: string): string => `https://${d}/${p}/`,
	(d: string, p: string): string => `http://${d}/${p}`,
	(d: string, p: string): string => `git://${d}/${p}#v1`,
	(d: string, p: string): string => `git+ssh://git@${d}/${p}`,
	(d: string, p: string): string => `git+ssh://git@${d}:${p}#main`,
	(d: string, p: string): string => `git+https://${d}/${p}`,
	(d: string, p: string): string => `git+https://tok@${d}/${p}`,
	(d: string, p: string): string => `ssh://git@${d}/${p}`,
	(d: string, p: string): string => `git@${d}:${p}`,
	(d: string, p: string): string => `git@${d}:${p}#semver:^2`,
	(d: string, p: string): string => `${d}/${p}`,
	(d: string, p: string): string => `${d}:${p}`,
	(d: string, p: string): string => `https://user:pw@${d}/${p}`,
	(d: string, p: string): string => `git+http://${d}/${p}`,
	(d: string, p: string): string => `https://${d}:8443/${p}`,
];

const SPECIAL: readonly string[] = [
	// empty, whitespace, nonsense
	"",
	" ",
	"\t",
	"\n",
	"   github:u/p",
	"github:u/p ",
	"u/p ",
	" u/p",
	"u /p",
	"u/p #c",
	"u/p# c",
	"u/p#c d",
	"u\u00a0x/p",
	"u/p\u00a0",
	"u\u2028/p",
	"u\ufeff/p",
	"u\u3000/p",
	":",
	"#",
	"@",
	"/",
	"//",
	"://",
	"a",
	"a:",
	"a:b",
	"a@b",
	"a:b@c",
	"a@b:c",
	"a@b:c/d",
	"a:b@c:d/e",
	// GitHub shorthand and its near misses
	"u/p",
	"u/p.git",
	"u/p#c0ffee",
	"u/p#semver:^1.2.3",
	"u/p#feature/x",
	"u/p#a@b",
	"u/p#a:b",
	"u/p#",
	"u/p/",
	"u/p/#c",
	"u//p",
	"u/p/q",
	"u/p/q#r",
	"u/p#r/s",
	"/u/p",
	"./u/p",
	".u/p",
	"../u/p",
	"u./p",
	"-/p",
	"u/-",
	"u/p@1.2.3",
	"@u/p",
	"@scope/pkg",
	"@scope/pkg@1.2.3",
	"pkg",
	"pkg@1.2.3",
	"pkg@^1",
	"pkg@latest",
	"npm:pkg@1",
	"npm:@scope/pkg@1",
	"u%20x/p",
	"u/p%20q",
	"u/p%",
	"u/p#%",
	"u/p#%E0%A4%A",
	"u/p#%C0%80",
	"u/p#%ED%A0%80",
	"u/p#%F0%9F%98%80",
	"%E2%82%AC/p",
	"u/p#\u00e9",
	"\u00e9/p",
	"u\\p",
	"u/p\\q",
	// GitHub paths
	"https://github.com/u/p/tree/main",
	"https://github.com/u/p/tree/feature/x",
	"https://github.com/u/p/tree",
	"https://github.com/u/p/tree/",
	"https://github.com/u/p/blob/main/README.md",
	"https://github.com/u/p/issues",
	"https://github.com/u/p/tree/main#frag",
	"https://github.com/u/p#",
	"https://github.com/u",
	"https://github.com/",
	"https://github.com",
	"https://github.com//p",
	"https://github.com/u//",
	"https://github.com/u/.git",
	"https://github.com/u/p.git.git",
	"https://github.com/u/p?x=1#h",
	"https://github.com/%7Eu/p%2Fq",
	"https://github.com/u/p%",
	"https://github.com/u/p#%E0%A4%A",
	"https://github.com/u/p/tree/%E0%A4%A",
	"https://github.com/u/p#a%20b",
	"https://github.com/u/p#a b",
	"https://github.com/u p/q",
	"https://github.com\\u\\p",
	"https://github.com:443/u/p",
	"https://github.com:/u/p",
	"http://github.com:80/u/p",
	"https://[::1]/u/p",
	"https://127.0.0.1/u/p",
	"https://gïthub.com/u/p",
	"https://xn--gthub-zsa.com/u/p",
	"https://github.com./u/p",
	"https://api.github.com/u/p",
	"https://raw.githubusercontent.com/u/p/main/x",
	"https://codeload.github.com/u/p/tar.gz/main",
	"https://www.www.github.com/u/p",
	"https://WWW.GITHUB.COM/U/P",
	"git+ssh://git@Github.Com/U/P",
	"git+ssh://git@www.github.com/u/p",
	"git+ssh://GIT@github.com/u/p",
	"git+ssh://a:b:c@github.com/u/p",
	"https://a@b@github.com/u/p",
	"https://:pw@github.com/u/p",
	"https://user:@github.com/u/p",
	"https://us%20er:p%40ss@github.com/u/p",
	"git://user:pw@github.com/u/p",
	"ssh://user:pw@github.com/u/p",
	"git+ssh://user:pw@github.com/u/p",
	"git+https://user:pw@github.com/u/p",
	"git+http://user:pw@github.com/u/p",
	"git+https://user:pw@gist.github.com/abc123",
	"ssh://git@github.com:22/u/p",
	"ssh://git@github.com:u/p",
	"git+ssh://git@github.com:22:u/p",
	"git@github.com:u/p.git#semver:^1.0.0",
	"git@github.com:u/package-2#semver:^1.0.0",
	"git@github.com:/u/p",
	"git@github.com:u",
	"git@github.com:",
	"git@github.com",
	"user@github.com/u/p",
	"user:pw@github.com:u/p",
	":pw@github.com:u/p",
	"github.com:u/p#a@b",
	"github.com/u/p#a:b",
	"git:github.com:u/p",
	"git:github.com/u/p",
	"git:u/p",
	"http:github.com/u/p",
	"https:github.com/u/p",
	"https:/github.com/u/p",
	"git+ssh:github.com:u/p",
	"git+ssh:git@github.com:u/p",
	"ssh:git@github.com:u/p",
	"foo:bar@github.com/u/p",
	"svn://github.com/u/p",
	"ftp://github.com/u/p",
	"git:///u/p",
	"https:///u/p",
	"github://u/p",
	"GITHUB:u/p",
	"Github:u/p",
	"github:u/p/extra",
	"gitlab:g/sub/sub2/p",
	"github:@/p",
	"github:////p",
	"gitlab:x@/p#c",
	"github:///p",
	"gist:u/abc123#rev",
	// GitLab
	"https://gitlab.com/g/sub/p",
	"https://gitlab.com/g/sub/sub2/p.git#v1",
	"https://gitlab.com/g/p/-/tree/main",
	"https://gitlab.com/g/p/repository/archive.tar.gz",
	"https://gitlab.com/g/p/archive.tar.gz?ref=x",
	"https://gitlab.com/g",
	"https://gitlab.com/g/",
	"https://gitlab.com//p",
	"https://gitlab.com/g/.git",
	"git@gitlab.com:g/sub/p.git",
	"git://gitlab.com/g/p",
	"http://gitlab.com/g/p",
	// Bitbucket
	"https://bitbucket.org/u/p/get/v1.tar.gz",
	"https://bitbucket.org/u/p/src/main",
	"https://bitbucket.org/u",
	"git@bitbucket.org:u/p.git#c",
	"git://bitbucket.org/u/p",
	// gist
	"https://gist.github.com/abc123",
	"https://gist.github.com/u/abc123",
	"https://gist.github.com/u/abc123/raw/x",
	"https://gist.github.com/u/abc123/raw",
	"https://gist.github.com/u/abc123/rev",
	"https://gist.github.com/",
	"https://gist.github.com//abc123",
	"https://gist.github.com/abc123.git#rev",
	"git://gist.github.com/abc123.git",
	"git://gist.github.com",
	"git@gist.github.com:abc123.git",
	"git@gist.github.com:/abc123.git",
	"http://gist.github.com/abc123",
	"gist:abc123",
	"gist:abc123#rev",
	"gist:u/abc123",
	"gist:",
	// sourcehut
	"https://git.sr.ht/~u/p",
	"https://git.sr.ht/~u/p/archive/v1.tar.gz",
	"https://git.sr.ht/~u/p/tree/main",
	"https://git.sr.ht/~u",
	"git+ssh://git@git.sr.ht/~u/p",
	"git+https://git.sr.ht/~u/p",
	"git@git.sr.ht:~u/p",
	"sourcehut:~u/p#c",
	// unknown hosts and file paths
	"https://codeberg.org/u/p",
	"https://example.com/private.git",
	"git@example.com:u/p",
	"file:/tmp/repo",
	"file:///tmp/repo",
	"file:///C:/x/repo",
	"file:C:/x/repo",
	"C:\\x\\repo",
	"C:/x/repo",
	"/abs/repo",
	"./rel/repo",
	"../rel/repo",
	"~/repo",
	// hostnames that are Object.prototype members (the original throws TypeError)
	"git+ssh://git@constructor/u/p",
	"https://constructor/u/p",
	"https://www.constructor/u/p",
	"git+ssh://git@hasOwnProperty/u/p",
	"git+ssh://git@toString/u/p",
	"git://valueOf/u/p",
	"ssh://git@__proto__/u/p",
	"https://__proto__/u/p",
	"git+ssh://git@isPrototypeOf/u/p",
	"git+ssh://git@__defineGetter__/u/p",
	"git+ssh://git@propertyIsEnumerable/u/p",
	"git+ssh://git@toLocaleString/u/p",
	"git+ssh://git@__lookupSetter__/u/p",
	"git@constructor:u/p",
	"constructor:u/p",
	"tostring:u/p",
	"https://tostring/u/p",
	"https://hasownproperty/u/p",
	"git+ssh://git@byDomain/u/p",
	"git+ssh://git@github/u/p",
	"git+ssh://git@gist/u/p",
];

// The exact strings Pi's parseGitUrl passes to fromUrl for PI_SOURCES (checked by the Node test with a recorder).
const PI_CANDIDATES: readonly string[] = [
	"https://github.com/user/repo",
	"https://github.com/user/repo.git",
	"https://github.com/user/repo#v1.0.0",
	"https://github.com/user/repo#feature/branch",
	"https://github.com/user/repo#main",
	"http://github.com/user/repo",
	"HTTPS://GitHub.com/User/Repo",
	"ssh://git@github.com/user/repo",
	"ssh://git@github.com/user/repo#v1",
	"ssh://git@github.com:22/user/repo",
	"//github.com/user/repo",
	"https:////github.com/user/repo",
	"git@github.com:user/repo",
	"git@github.com:user/repo.git",
	"git@github.com:user/repo#v1.0.0",
	"github.com/user/repo",
	"github.com/user/repo#v1",
	"github.com/user/repo@v1",
	"https://github.com/user/repo#v1",
	"https://github.com/user/repo#v2",
	"user/repo",
	"user/repo#v1",
	"github:user/repo",
	"gitlab:group/sub/repo",
	"gist:abc123",
	"gitlab.com/group/sub/repo#main",
	"gitlab.com/group/sub/repo@main",
	"https://gitlab.com/group/sub/repo#main",
	"bitbucket.org/user/repo#v1",
	"bitbucket.org/user/repo@v1",
	"https://bitbucket.org/user/repo#v1",
	"git.sr.ht/~user/repo",
	"https://git.sr.ht/~user/repo",
	"git@gitlab.com:group/sub/repo.git#v3",
	"git@evil.example:../../victim/repo",
	"https://git@evil.example:../../victim/repo",
	"https://evil.example/..%2F..%2Fvictim/repo",
	"https://https://evil.example/..%2F..%2Fvictim/repo",
	"https://evil.example/..%2F..%2Fvictim/repo%",
	"https://https://evil.example/..%2F..%2Fvictim/repo%",
	"git@evil.example:/absolute/repo",
	"https://git@evil.example:/absolute/repo",
	"git@evil.example:user\\repo/name",
	"https://git@evil.example:user\\repo/name",
	"git@evil.example:user/repo\u0000name",
	"https://git@evil.example:user/repo\u0000name",
	"https://bitbucket.org/user/repo",
	"https://codeberg.org/user/repo",
	"https://https://codeberg.org/user/repo",
	"https://example.com/private.git",
	"https://https://example.com/private.git",
	"https://gitlab.com/user/repo",
	"https://gitlab.com/group/sub/repo#v1",
	"https://gist.github.com/abc123",
	"https://git.sr.ht/~user/repo#main",
	"https://github.com/user/repo@",
	"https://github.com/@v1",
	"https://https://github.com/@v1",
	"https://user:token@github.com/user/repo#v1",
	"https://github.com/user/re%40po#v1",
	"https://github.com/user/re%40po@v1",
	"https://https://github.com/user/re%40po#v1",
	"https://https://github.com/user/re%40po@v1",
	"https://github.com/user/repo#%E0%A4%A",
	"https://https://github.com/user/repo#%E0%A4%A",
	"https://constructor/u/p",
	"localhost/user/repo",
	"https://localhost/user/repo",
];

export const PI_SOURCES: readonly string[] = [
	"https://github.com/user/repo",
	"https://github.com/user/repo.git",
	"https://github.com/user/repo@v1.0.0",
	"https://github.com/user/repo@feature/branch",
	"https://github.com/user/repo@main",
	"https://github.com/user/repo#main",
	"http://github.com/user/repo",
	"HTTPS://GitHub.com/User/Repo",
	"ssh://git@github.com/user/repo",
	"ssh://git@github.com/user/repo@v1",
	"ssh://git@github.com:22/user/repo",
	"git://github.com/user/repo",
	"git:git@github.com:user/repo",
	"git:git@github.com:user/repo.git",
	"git:git@github.com:user/repo@v1.0.0",
	"git:github.com/user/repo",
	"git:github.com/user/repo@v1",
	"git: github.com/user/repo",
	"git:https://github.com/user/repo",
	"git:https://github.com/user/repo@v2",
	"git:user/repo",
	"git:user/repo@v1",
	"git:github:user/repo",
	"git:gitlab:group/sub/repo",
	"git:gist:abc123",
	"git:gitlab.com/group/sub/repo@main",
	"git:bitbucket.org/user/repo@v1",
	"git:git.sr.ht/~user/repo",
	"git:git@gitlab.com:group/sub/repo.git@v3",
	"git:git@evil.example:../../victim/repo",
	"https://evil.example/..%2F..%2Fvictim/repo",
	"https://evil.example/..%2F..%2Fvictim/repo%",
	"git:git@evil.example:/absolute/repo",
	"git:git@evil.example:user\\repo/name",
	"git:git@evil.example:user/repo\u0000name",
	"git@github.com:user/repo",
	"github.com/user/repo",
	"user/repo",
	"https://bitbucket.org/user/repo",
	"https://codeberg.org/user/repo",
	"https://example.com/private.git",
	"https://gitlab.com/user/repo",
	"https://gitlab.com/group/sub/repo@v1",
	"https://gist.github.com/abc123",
	"https://git.sr.ht/~user/repo@main",
	"https://github.com/user/repo@",
	"https://github.com/@v1",
	"https://user:token@github.com/user/repo@v1",
	"https://github.com/user/re%40po@v1",
	"https://github.com/user/repo#%E0%A4%A",
	"git:https://constructor/u/p",
	"git:localhost/user/repo",
	"",
	"   ",
];

function unique(values: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		if (!seen.has(value)) {
			seen.add(value);
			out.push(value);
		}
	}
	return out;
}

function buildInputs(): string[] {
	const all: string[] = [];
	for (const shortcut of SHORTCUTS) {
		for (const tail of SHORTCUT_TAILS) {
			all.push(`${shortcut}:${tail}`);
		}
	}
	for (const domain of DOMAINS) {
		for (const path of PATHS) {
			for (const form of FORMS) {
				all.push(form(domain, path));
			}
		}
	}
	for (const value of SPECIAL) all.push(value);
	for (const value of PI_CANDIDATES) all.push(value);
	for (const value of PI_SOURCES) all.push(value);
	return unique(all);
}

export const INPUTS: readonly string[] = buildInputs();

// Options variants; the keys are in declaration order (scriptc's JSON.stringify writes declared members first).
export const OPTIONS: readonly (HostedGitInfoOptions | undefined)[] = [
	undefined,
	{},
	{ noCommittish: true },
	{ noCommittish: false, noGitPlus: true },
];

function describe(info: GitHost): string {
	return [
		`type=${info.type}`,
		`domain=${q(info.domain)}`,
		`user=${q(info.user)}`,
		`auth=${q(info.auth)}`,
		`project=${q(info.project)}`,
		`committish=${q(info.committish)}`,
		`default=${q(info.default)}`,
		`opts=${JSON.stringify(info.opts)}`,
		`protocols=${info.protocols.join(",")}`,
		`treepath=${q(info.treepath)}`,
		`blobpath=${q(info.blobpath)}`,
		`editpath=${q(info.editpath)}`,
		`hash=${q(info.hash())}`,
		`rep=${q(info.getDefaultRepresentation())}`,
	].join(" ");
}

function errorText(error: unknown): string {
	if (error instanceof TypeError) return `TypeError: ${error.message}`;
	if (error instanceof Error) return `Error: ${error.message}`;
	return "non-error";
}

export function digest(fromUrl: FromUrl): string[] {
	const lines: string[] = [];
	for (let o = 0; o < OPTIONS.length; o++) {
		const opts = OPTIONS[o];
		for (let index = 0; index < INPUTS.length; index++) {
			const input = INPUTS[index] ?? "";
			let line: string;
			try {
				const info = opts === undefined ? fromUrl(input) : fromUrl(input, opts);
				if (info === undefined) {
					line = "undefined";
				} else {
					const again = opts === undefined ? fromUrl(input) : fromUrl(input, opts);
					line = `${describe(info)} same=${again === info ? "yes" : "no"}`;
				}
			} catch (error) {
				line = `throws ${errorText(error)}`;
			}
			lines.push(`H${o} ${index} ${q(input)} => ${line}`);
		}
	}
	return lines;
}

// GitHost.parseUrl: parse-url.js without the protocol table (only the scp-style correction).
export function parseUrlDigest(parseUrl: ParseUrl): string[] {
	const lines: string[] = [];
	for (let index = 0; index < INPUTS.length; index++) {
		const input = INPUTS[index] ?? "";
		const url = parseUrl(input);
		lines.push(
			`P ${index} ${q(input)} => ${
				url === undefined
					? "undefined"
					: [url.href, url.protocol, url.username, url.password, url.hostname, url.pathname, url.hash]
							.map((part: string): string => q(part))
							.join(" ")
			}`,
		);
	}
	return lines;
}

// The cache (max 1000, least recently used evicted): fill it with fresh keys, touch some, overflow it, then report
// which of the first keys still give back the same instance. `tag` keeps the keys of separate runs apart.
export function lruDigest(fromUrl: FromUrl, tag: string): string[] {
	const key = (i: number): string => `github:lru${tag}u${i}/p`;
	const first: (GitHost | undefined)[] = [];
	for (let i = 0; i < 1000; i++) first.push(fromUrl(key(i)));
	// get() refreshes recency: these survive the overflow below.
	for (let i = 0; i < 1000; i += 7) fromUrl(key(i));
	// A miss stores nothing (set(key, undefined) deletes), so it evicts nothing either.
	for (let i = 0; i < 50; i++) fromUrl(`not a url ${tag} ${i}`);
	for (let i = 1000; i < 1300; i++) fromUrl(key(i));
	const lines: string[] = [];
	let kept = "";
	for (let i = 0; i < 1000; i++) {
		const again = fromUrl(key(i));
		kept += again === first[i] ? "1" : "0";
		if (i % 100 === 99) {
			lines.push(`LRU ${i - 99}-${i} ${kept}`);
			kept = "";
		}
	}
	// Options are part of the key: a different options object is a different instance.
	const plain = fromUrl(`github:lru${tag}/opts`);
	const withOpts = fromUrl(`github:lru${tag}/opts`, { noCommittish: true });
	const withOptsAgain = fromUrl(`github:lru${tag}/opts`, { noCommittish: true });
	lines.push(`OPTS ${plain === withOpts ? "same" : "distinct"} ${withOpts === withOptsAgain ? "same" : "distinct"}`);
	return lines;
}

export function piDigest(parseGitUrl: ParseGitUrl): string[] {
	const lines: string[] = [];
	for (let index = 0; index < PI_SOURCES.length; index++) {
		const source = PI_SOURCES[index] ?? "";
		let line: string;
		try {
			const result = parseGitUrl(source);
			line =
				result === null
					? "null"
					: `repo=${q(result.repo)} host=${q(result.host)} path=${q(result.path)} ref=${q(result.ref)} pinned=${result.pinned ? "yes" : "no"}`;
		} catch (error) {
			line = `throws ${errorText(error)}`;
		}
		lines.push(`PI ${index} ${q(source)} => ${line}`);
	}
	return lines;
}

// ----- seeded fuzz -----

// A small deterministic generator (xorshift32, as in ignore-lite-corpus.ts), so the cases are the same in Node and
// native.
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

const FUZZ_PREFIXES: readonly string[] = [
	"",
	"",
	"https://",
	"http://",
	"git://",
	"git+ssh://",
	"git+https://",
	"git+http://",
	"ssh://",
	"github:",
	"gitlab:",
	"bitbucket:",
	"gist:",
	"sourcehut:",
	"git:",
	"https:",
	"file:",
	"foo://",
	"GITHUB:",
];
const FUZZ_AUTH: readonly string[] = ["", "", "", "git@", "user:pw@", ":pw@", "u@", "a:b@c@", "us%20er@"];
const FUZZ_HOSTS: readonly string[] = [
	"",
	"github.com",
	"github.com",
	"gitlab.com",
	"bitbucket.org",
	"gist.github.com",
	"git.sr.ht",
	"www.github.com",
	"GitHub.com",
	"example.com",
	"constructor",
	"localhost",
	"github.com:22",
	"[::1]",
];
const FUZZ_SEPARATORS: readonly string[] = ["/", "/", "/", ":", "//", ""];
const FUZZ_SEGMENTS: readonly string[] = [
	"u",
	"p",
	"p.git",
	"~u",
	"g",
	"sub",
	"abc123",
	"tree",
	"get",
	"raw",
	"archive",
	"-",
	"",
	"a%20b",
	"%E0%A4%A",
	"%",
	"@",
	"u@v1",
	".",
	"..",
	"x y",
	"é",
];
const FUZZ_FRAGMENTS: readonly string[] = ["", "", "", "#", "#main", "#v1.0.0", "#semver:^1", "#a/b", "#%E0%A4%A", "#a b", "#@x"];

export function fuzzInputs(seed: number, count: number): string[] {
	const random = new Xorshift(seed);
	const out: string[] = [];
	for (let i = 0; i < count; i++) {
		let value = random.pick(FUZZ_PREFIXES) + random.pick(FUZZ_AUTH) + random.pick(FUZZ_HOSTS);
		const segments = random.below(4);
		for (let s = 0; s < segments; s++) {
			value += random.pick(FUZZ_SEPARATORS) + random.pick(FUZZ_SEGMENTS);
		}
		if (random.below(8) === 0) value += "/";
		value += random.pick(FUZZ_FRAGMENTS);
		if (random.below(16) === 0) value = ` ${value}`;
		out.push(value);
	}
	return out;
}

export function fuzzDigest(fromUrl: FromUrl, seed: number, count: number): string[] {
	const lines: string[] = [];
	const inputs = fuzzInputs(seed, count);
	for (let index = 0; index < inputs.length; index++) {
		const input = inputs[index] ?? "";
		let line: string;
		try {
			const info = fromUrl(input);
			line = info === undefined ? "undefined" : describe(info);
		} catch (error) {
			line = `throws ${errorText(error)}`;
		}
		lines.push(`F${seed} ${index} ${q(input)} => ${line}`);
	}
	return lines;
}
