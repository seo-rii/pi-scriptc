// pi-scriptc adapter for "hosted-git-info" (tsconfig paths map it here in the native profile).
//
// A port of hosted-git-info@9.0.3 (https://github.com/npm/hosted-git-info), lib/index.js, lib/hosts.js,
// lib/from-url.js and lib/parse-url.js, ISC License:
//
//   Copyright (c) 2015, Rebecca Turner
//
//   Permission to use, copy, modify, and/or distribute this software for any
//   purpose with or without fee is hereby granted, provided that the above
//   copyright notice and this permission notice appear in all copies.
//
//   THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
//   WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
//   MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
//   ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
//   WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
//   ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
//   OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
//
// Natively the package cannot run: GitHost.addHost writes dynamic keys into the static private records #gitHosts and
// #protocols (a runtime fence), and index.js calls it at module load, so the worker would throw as soon as the module
// initializes; the constructor uses Object.assign, and the cache is lru-cache (a gap island). This port keeps the
// parsing (protocol correction, scp-style correction, GitHub shorthand detection, the WHATWG URL parse and its
// fallback, every host's protocols and extract function, auth, the shortcut branch, URIError handling) and changes
// only the shapes scriptc refuses:
//
//   - the gitHosts / byDomain / byShortcut / protocols tables are Maps, filled at module load by `addHost`
//   - `byDomain[hostname]` on a plain object also finds Object.prototype members; for those hostnames
//     ("constructor", "__proto__", "hasOwnProperty", ...) the original goes on with an undefined host and throws
//     `TypeError: Cannot read properties of undefined (reading 'protocols')`, which this port throws too
//   - the LRUCache({ max: 1000 }) is a Map kept in recency order: has() does not touch recency, get() does, a set of
//     `undefined` (no result) stores nothing, and the least recently used entry is evicted -- so fromUrl returns the
//     same instance for a repeated input exactly when the original does
//   - `arr[i]` past the end of a split (undefined in JS) is read through `at`, and `decodeURIComponent(undefined)`
//     (GitHub `/tree` with no ref) is the string "undefined", as in the original
//
// Surface (what Pi's utils/git.ts uses, plus the data the instance carries): `GitHost.fromUrl(url, opts?)` returning a
// GitHost with type, user, auth, project, committish, default, opts, and the host's protocols, domain, treepath,
// blobpath and editpath; hash(), getDefaultRepresentation(); `GitHost.parseUrl`. Not ported (Pi never calls them;
// git.ts reads only domain, user, project and committish): the URL templates and the methods built on them (ssh,
// sshurl, browse, browseFile, docs, bugs, https, git, shortcut, path, tarball, file, edit, toString), fromManifest,
// and a public addHost. A non-string `giturl` (undefined in the original) is excluded by the parameter type.

export type HostName = "github" | "bitbucket" | "gitlab" | "gist" | "sourcehut";

export interface HostedGitInfoOptions {
	noCommittish?: boolean;
	noGitPlus?: boolean;
}

interface Segments {
	user: string | null;
	project: string;
	// undefined only for GitHub `/tree` without a ref; the original decodes it to "undefined".
	committish: string | undefined;
}

interface HostInfo {
	protocols: readonly string[];
	domain: string;
	treepath: string | undefined;
	blobpath: string | undefined;
	editpath: string | undefined;
	extract: (url: URL) => Segments | undefined;
}

interface ProtocolInfo {
	// "" where the original entry has no name
	name: string;
	auth: boolean;
}

// `const [, a, b, c] = s.split("/", n)`: a missing element is undefined.
function at(parts: readonly string[], index: number): string | undefined {
	return index < parts.length ? parts[index] : undefined;
}

// ----- hosts.js -----

function extractGithub(url: URL): Segments | undefined {
	const parts = url.pathname.split("/", 5);
	const user = at(parts, 1);
	let project = at(parts, 2);
	const type = at(parts, 3);
	let committish = at(parts, 4);
	if (type && type !== "tree") {
		return undefined;
	}

	if (!type) {
		committish = url.hash.slice(1);
	}

	if (project && project.endsWith(".git")) {
		project = project.slice(0, -4);
	}

	if (!user || !project) {
		return undefined;
	}

	return { user, project, committish };
}

function extractBitbucket(url: URL): Segments | undefined {
	const parts = url.pathname.split("/", 4);
	const user = at(parts, 1);
	let project = at(parts, 2);
	const aux = at(parts, 3);
	if (aux === "get") {
		return undefined;
	}

	if (project && project.endsWith(".git")) {
		project = project.slice(0, -4);
	}

	if (!user || !project) {
		return undefined;
	}

	return { user, project, committish: url.hash.slice(1) };
}

function extractGitlab(url: URL): Segments | undefined {
	const path = url.pathname.slice(1);
	if (path.includes("/-/") || path.includes("/archive.tar.gz")) {
		return undefined;
	}

	const segments = path.split("/");
	let project = segments.pop() ?? "";
	if (project.endsWith(".git")) {
		project = project.slice(0, -4);
	}

	const user = segments.join("/");
	if (!user || !project) {
		return undefined;
	}

	return { user, project, committish: url.hash.slice(1) };
}

function extractGist(url: URL): Segments | undefined {
	const parts = url.pathname.split("/", 4);
	let user: string | null | undefined = at(parts, 1);
	let project = at(parts, 2);
	const aux = at(parts, 3);
	if (aux === "raw") {
		return undefined;
	}

	if (!project) {
		if (!user) {
			return undefined;
		}

		project = user;
		user = null;
	}

	if (project.endsWith(".git")) {
		project = project.slice(0, -4);
	}

	// `user` is a string here unless it was moved to `project` (then null).
	return { user: user ?? null, project, committish: url.hash.slice(1) };
}

function extractSourcehut(url: URL): Segments | undefined {
	const parts = url.pathname.split("/", 4);
	const user = at(parts, 1);
	let project = at(parts, 2);
	const aux = at(parts, 3);

	// tarball url
	if (aux === "archive") {
		return undefined;
	}

	if (project && project.endsWith(".git")) {
		project = project.slice(0, -4);
	}

	if (!user || !project) {
		return undefined;
	}

	return { user, project, committish: url.hash.slice(1) };
}

const HOST_LIST: readonly [HostName, HostInfo][] = [
	[
		"github",
		{
			// First two are insecure and generally shouldn't be used any more, but
			// they are still supported.
			protocols: ["git:", "http:", "git+ssh:", "git+https:", "ssh:", "https:"],
			domain: "github.com",
			treepath: "tree",
			blobpath: "blob",
			editpath: "edit",
			extract: extractGithub,
		},
	],
	[
		"bitbucket",
		{
			protocols: ["git+ssh:", "git+https:", "ssh:", "https:"],
			domain: "bitbucket.org",
			treepath: "src",
			blobpath: "src",
			editpath: "?mode=edit",
			extract: extractBitbucket,
		},
	],
	[
		"gitlab",
		{
			protocols: ["git+ssh:", "git+https:", "ssh:", "https:"],
			domain: "gitlab.com",
			treepath: "tree",
			blobpath: "tree",
			editpath: "-/edit",
			extract: extractGitlab,
		},
	],
	[
		"gist",
		{
			protocols: ["git:", "git+ssh:", "git+https:", "ssh:", "https:"],
			domain: "gist.github.com",
			treepath: undefined,
			blobpath: undefined,
			editpath: "edit",
			extract: extractGist,
		},
	],
	[
		"sourcehut",
		{
			protocols: ["git+ssh:", "https:"],
			domain: "git.sr.ht",
			treepath: "tree",
			blobpath: "tree",
			editpath: undefined,
			extract: extractSourcehut,
		},
	],
];

// ----- index.js: the static tables -----

const gitHosts = new Map<string, HostInfo>();
const byDomain = new Map<string, HostName>();
const byShortcut = new Map<string, HostName>();
const protocols = new Map<string, ProtocolInfo>([
	["git+ssh:", { name: "sshurl", auth: false }],
	["ssh:", { name: "sshurl", auth: false }],
	["git+https:", { name: "https", auth: true }],
	["git:", { name: "", auth: true }],
	["http:", { name: "", auth: true }],
	["https:", { name: "", auth: true }],
	["git+http:", { name: "", auth: true }],
]);

function addHost(name: HostName, host: HostInfo): void {
	gitHosts.set(name, host);
	byDomain.set(host.domain, name);
	byShortcut.set(`${name}:`, name);
	protocols.set(`${name}:`, { name, auth: false });
}

for (const [name, host] of HOST_LIST) {
	addHost(name, host);
}

// The own properties of Object.prototype: `gitHosts.byDomain[hostname]` finds them on a plain object.
const OBJECT_PROTOTYPE_KEYS = new Set<string>([
	"constructor",
	"__defineGetter__",
	"__defineSetter__",
	"hasOwnProperty",
	"__lookupGetter__",
	"__lookupSetter__",
	"isPrototypeOf",
	"propertyIsEnumerable",
	"toString",
	"valueOf",
	"__proto__",
	"toLocaleString",
]);

// ----- parse-url.js -----

// `str.lastIndexOf(char, str.indexOf(beforeChar))`, or over the whole string when there is no beforeChar
// (`char` is one character, and the one at the cut is beforeChar).
function lastIndexOfBefore(str: string, char: string, beforeChar: string): number {
	const startPosition = str.indexOf(beforeChar);
	return startPosition > -1 ? str.slice(0, startPosition + 1).lastIndexOf(char) : str.lastIndexOf(char);
}

function safeUrl(u: string): URL | undefined {
	try {
		return new URL(u);
	} catch {
		// this fn should never throw
		return undefined;
	}
}

// accepts input like git:github.com:user/repo and inserts the // after the first :
function correctProtocol(arg: string): string {
	const firstColon = arg.indexOf(":");
	const proto = arg.slice(0, firstColon + 1);
	if (protocols.has(proto)) {
		return arg;
	}

	// `arg.substr(firstColon, 3)`: with no colon that is the last character, never "://".
	if (firstColon > -1 && arg.slice(firstColon, firstColon + 3) === "://") {
		// If arg is given as <foo>://<bar>, then this is already a valid URL.
		return arg;
	}

	const firstAt = arg.indexOf("@");
	if (firstAt > -1) {
		if (firstAt > firstColon) {
			// URL has the form of <foo>:<bar>@<baz>. Assume this is a git+ssh URL.
			return `git+ssh://${arg}`;
		} else {
			// URL has the form 'git@github.com:npm/hosted-git-info.git'.
			return arg;
		}
	}

	// Correct <foo>:<bar> to <foo>://<bar>
	return `${arg.slice(0, firstColon + 1)}//${arg.slice(firstColon + 1)}`;
}

// attempt to correct an scp style url so that it will parse with `new URL()`
function correctUrl(input: string): string {
	let giturl = input;
	// ignore @ that come after the first hash since the denotes the start
	// of a committish which can contain @ characters
	const firstAt = lastIndexOfBefore(giturl, "@", "#");
	// ignore colons that come after the hash since that could include colons such as:
	// git@github.com:user/package-2#semver:^1.0.0
	const lastColonBeforeHash = lastIndexOfBefore(giturl, ":", "#");

	if (lastColonBeforeHash > firstAt) {
		// the last : comes after the first @ (or there is no @)
		// like it would in:
		// proto://hostname.com:user/repo
		// username@hostname.com:user/repo
		// :password@hostname.com:user/repo
		// username:password@hostname.com:user/repo
		// proto://username@hostname.com:user/repo
		// proto://:password@hostname.com:user/repo
		// proto://username:password@hostname.com:user/repo
		// then we replace the last : with a / to create a valid path
		giturl = `${giturl.slice(0, lastColonBeforeHash)}/${giturl.slice(lastColonBeforeHash + 1)}`;
	}

	if (lastIndexOfBefore(giturl, ":", "#") === -1 && giturl.indexOf("//") === -1) {
		// we have no : at all
		// as it would be in:
		// username@hostname.com/user/repo
		// then we prepend a protocol
		giturl = `git+ssh://${giturl}`;
	}

	return giturl;
}

function parseUrl(giturl: string, withProtocols: boolean): URL | undefined {
	const withProtocol = withProtocols ? correctProtocol(giturl) : giturl;
	return safeUrl(withProtocol) ?? safeUrl(correctUrl(withProtocol));
}

// ----- from-url.js -----

// look for github shorthand inputs, such as npm/cli
function isGitHubShorthand(arg: string): boolean {
	// it cannot contain whitespace before the first #
	// it cannot start with a / because that's probably an absolute file path
	// but it must include a slash since repos are username/repository
	// it cannot start with a . because that's probably a relative file path
	// it cannot start with an @ because that's a scoped package if it passes the other tests
	// it cannot contain a : before a # because that tells us that there's a protocol
	// a second / may not exist before a #
	const firstHash = arg.indexOf("#");
	const firstSlash = arg.indexOf("/");
	const secondSlash = arg.indexOf("/", firstSlash + 1);
	const firstColon = arg.indexOf(":");
	const firstSpace = /\s/.exec(arg);
	const firstAt = arg.indexOf("@");

	const spaceOnlyAfterHash = !firstSpace || (firstHash > -1 && firstSpace.index > firstHash);
	const atOnlyAfterHash = firstAt === -1 || (firstHash > -1 && firstAt > firstHash);
	const colonOnlyAfterHash = firstColon === -1 || (firstHash > -1 && firstColon > firstHash);
	const secondSlashOnlyAfterHash = secondSlash === -1 || (firstHash > -1 && secondSlash > firstHash);
	const hasSlash = firstSlash > 0;
	// if a # is found, what we really want to know is that the character
	// immediately before # is not a /
	// (`arg[-1]` is undefined and `charAt(-1)` is "": neither is "/")
	const doesNotEndWithSlash = firstHash > -1 ? arg.charAt(firstHash - 1) !== "/" : !arg.endsWith("/");
	const doesNotStartWithDot = !arg.startsWith(".");

	return (
		spaceOnlyAfterHash &&
		hasSlash &&
		doesNotEndWithSlash &&
		doesNotStartWithDot &&
		atOnlyAfterHash &&
		colonOnlyAfterHash &&
		secondSlashOnlyAfterHash
	);
}

interface HostArgs {
	type: HostName;
	user: string | null;
	auth: string | null;
	project: string;
	committish: string | null;
	defaultRepresentation: string;
}

// `decodeURIComponent(undefined)` decodes the string "undefined".
function decodeMaybe(value: string | undefined): string {
	return decodeURIComponent(value === undefined ? "undefined" : value);
}

function hostArgsFromUrl(giturl: string): HostArgs | undefined {
	if (!giturl) {
		return undefined;
	}

	const correctedUrl = isGitHubShorthand(giturl) ? `github:${giturl}` : giturl;
	const parsed = parseUrl(correctedUrl, true);
	if (!parsed) {
		return undefined;
	}

	const gitHostShortcut = byShortcut.get(parsed.protocol);
	const domain = parsed.hostname.startsWith("www.") ? parsed.hostname.slice(4) : parsed.hostname;
	const gitHostDomain = byDomain.get(domain);
	if (gitHostShortcut === undefined && gitHostDomain === undefined && !OBJECT_PROTOTYPE_KEYS.has(domain)) {
		return undefined;
	}

	let auth: string | null = null;
	const protocol = protocols.get(parsed.protocol);
	if (protocol !== undefined && protocol.auth && (parsed.username || parsed.password)) {
		auth = `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}`;
	}

	let committish: string | null = null;
	let user: string | null = null;
	let project = "";
	let defaultRepresentation = "";

	try {
		if (gitHostShortcut !== undefined) {
			let pathname = parsed.pathname.startsWith("/") ? parsed.pathname.slice(1) : parsed.pathname;
			const firstAt = pathname.indexOf("@");
			// we ignore auth for shortcuts, so just trim it out
			if (firstAt > -1) {
				pathname = pathname.slice(firstAt + 1);
			}

			const lastSlash = pathname.lastIndexOf("/");
			if (lastSlash > -1) {
				user = decodeURIComponent(pathname.slice(0, lastSlash));
				// we want nulls only, never empty strings
				if (!user) {
					user = null;
				}
				project = decodeURIComponent(pathname.slice(lastSlash + 1));
			} else {
				project = decodeURIComponent(pathname);
			}

			if (project.endsWith(".git")) {
				project = project.slice(0, -4);
			}

			if (parsed.hash) {
				committish = decodeURIComponent(parsed.hash.slice(1));
			}

			defaultRepresentation = "shortcut";
			return { type: gitHostShortcut, user, auth, project, committish, defaultRepresentation };
		}

		const gitHostInfo = gitHostDomain === undefined ? undefined : gitHosts.get(gitHostDomain);
		if (gitHostDomain === undefined || gitHostInfo === undefined) {
			// The hostname named an Object.prototype member: the original reads `.protocols` of undefined here.
			throw new TypeError("Cannot read properties of undefined (reading 'protocols')");
		}

		if (!gitHostInfo.protocols.includes(parsed.protocol)) {
			return undefined;
		}

		const segments = gitHostInfo.extract(parsed);
		if (!segments) {
			return undefined;
		}

		user = segments.user && decodeURIComponent(segments.user);
		project = decodeURIComponent(segments.project);
		committish = decodeMaybe(segments.committish);
		defaultRepresentation = protocol?.name || parsed.protocol.slice(0, -1);
		return { type: gitHostDomain, user, auth, project, committish, defaultRepresentation };
	} catch (err) {
		/* istanbul ignore else */
		if (err instanceof URIError) {
			return undefined;
		} else {
			throw err;
		}
	}
}

// ----- index.js: GitHost and the cache -----

export class GitHost {
	type: HostName;
	user: string | null;
	auth: string | null;
	project: string;
	committish: string | null;
	default: string;
	opts: HostedGitInfoOptions;
	protocols: readonly string[];
	domain: string;
	treepath: string | undefined;
	blobpath: string | undefined;
	editpath: string | undefined;

	constructor(
		type: HostName,
		user: string | null,
		auth: string | null,
		project: string,
		committish: string | null,
		defaultRepresentation: string,
		opts?: HostedGitInfoOptions,
	) {
		const host = gitHosts.get(type);
		if (host === undefined) {
			throw new TypeError(`unknown git host ${type}`);
		}
		this.protocols = host.protocols;
		this.domain = host.domain;
		this.treepath = host.treepath;
		this.blobpath = host.blobpath;
		this.editpath = host.editpath;
		this.type = type;
		this.user = user;
		this.auth = auth;
		this.project = project;
		this.committish = committish;
		this.default = defaultRepresentation;
		this.opts = opts ?? {};
	}

	static fromUrl(giturl: string, opts?: HostedGitInfoOptions): GitHost | undefined {
		const key = giturl + JSON.stringify(opts ?? {});

		if (!cacheHas(key)) {
			const hostArgs = hostArgsFromUrl(giturl);
			cacheSet(
				key,
				hostArgs
					? new GitHost(
							hostArgs.type,
							hostArgs.user,
							hostArgs.auth,
							hostArgs.project,
							hostArgs.committish,
							hostArgs.defaultRepresentation,
							opts,
						)
					: undefined,
			);
		}

		return cacheGet(key);
	}

	static parseUrl(url: string): URL | undefined {
		return parseUrl(url, false);
	}

	hash(): string {
		return this.committish ? `#${this.committish}` : "";
	}

	getDefaultRepresentation(): string {
		return this.default;
	}
}

// LRUCache({ max: 1000 }) as hosted-git-info uses it: has() leaves recency alone, get() makes the entry the most
// recent, set(key, undefined) deletes, and a new entry beyond `max` evicts the least recently used one.
const CACHE_MAX = 1000;
const cache = new Map<string, GitHost>();

function cacheHas(key: string): boolean {
	return cache.has(key);
}

function cacheSet(key: string, value: GitHost | undefined): void {
	if (value === undefined) {
		cache.delete(key);
		return;
	}
	if (cache.has(key)) {
		cache.delete(key);
	} else if (cache.size >= CACHE_MAX) {
		for (const oldest of cache.keys()) {
			cache.delete(oldest);
			break;
		}
	}
	cache.set(key, value);
}

function cacheGet(key: string): GitHost | undefined {
	const value = cache.get(key);
	if (value !== undefined) {
		cache.delete(key);
		cache.set(key, value);
	}
	return value;
}

export default GitHost;
