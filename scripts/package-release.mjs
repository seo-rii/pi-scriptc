#!/usr/bin/env node
// Pack a finished native build into a release archive:
//   pi-native-<release>-<platform>[-<variant>].tar.gz (Linux) or .zip (Windows)
// The archive holds one directory of the same name with the worker, what it needs at run time, BUILD-INFO.json,
// README.txt and the licenses of everything the build put into it.
//
// Usage: node scripts/package-release.mjs --release v1.2.3 [--from out/native] [--out out/release]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { adapterLicenses, packageLicenses, runtimeLicenses } from "./licenses.mjs";
import { findVariant, variants } from "./variants.mjs";

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
	options: {
		release: { type: "string" },
		from: { type: "string", default: join(root, "out/native") },
		out: { type: "string", default: join(root, "out/release") },
	},
});
const { release } = values;
if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(release ?? "")) throw new Error("Pass --release with a version such as v1.2.3");
const from = resolve(values.from);
const out = resolve(values.out);

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
// BUILD-INFO.json names a commit, so the archive must come from exactly that commit.
const changes = git("status", "--porcelain", "--untracked-files=no");
if (changes) throw new Error(`Commit these changes before packaging:\n${changes}`);

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const build = readJson(join(from, "build.json"));
const variant = findVariant(build.variant);
const windows = /windows/.test(build.target);
const platform = `${windows ? "windows" : "linux"}-${build.target.startsWith("aarch64") ? "arm64" : "x64"}`;
const executable = windows ? "pi-native.exe" : "pi-native";
const nameOf = (variantName) => `pi-native-${release}-${platform}${variantName === "full" ? "" : `-${variantName}`}`;
const name = nameOf(build.variant);
const icu = "icudt78l.dat";
const pi = readJson(join(from, "pi-package/package.json"));

const target = join(out, name);
fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(join(target, "licenses/scriptc-runtime"), { recursive: true });
// scriptc links ICU for the terminal's word boundaries and number formats. A worker without it does not name the file.
const usesIcu = fs.readFileSync(join(from, executable)).includes(icu);
const files = [executable, ...(usesIcu ? [icu] : []), ...(variant.nodeHosts ? ["pi-ext-host.mjs"] : [])];
for (const file of files) fs.copyFileSync(join(from, file), join(target, file));
if (!windows) fs.chmodSync(join(target, executable), 0o755);
fs.cpSync(join(from, "pi-package"), join(target, "pi-package"), { recursive: true });

// The oldest C library that has every symbol the executable imports.
function glibcVersion() {
	const symbols = execFileSync("objdump", ["-T", join(target, executable)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	const versions = [...symbols.matchAll(/GLIBC_(\d+)\.(\d+)/g)].map(([, major, minor]) => [Number(major), Number(minor)]);
	return versions.sort((a, b) => a[0] - b[0] || a[1] - b[1]).at(-1).join(".");
}
const glibc = windows ? undefined : glibcVersion();

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
fs.writeFileSync(join(target, "BUILD-INFO.json"), `${JSON.stringify({
	project: "pi-scriptc",
	release,
	variant: build.variant,
	platform,
	commit: git("rev-parse", "HEAD"),
	sourceTree: git("rev-parse", "HEAD^{tree}"),
	piVersion: pi.version,
	piRevision: git("rev-parse", "HEAD:upstream/pi"),
	compiler: `scriptc ${readJson(join(root, "toolchain/node_modules/scriptc/package.json")).version}`,
	target: build.target,
	glibc,
	pgo: build.pgo,
	terminal: variant.terminal,
	nodeHosts: variant.nodeHosts,
	sha256: Object.fromEntries(files.map((file) => [file, sha256(join(target, file))])),
}, null, 2)}\n`);

const licenses = join(target, "licenses");
fs.copyFileSync(join(root, "third-party/pi.LICENSE"), join(licenses, "Pi-MIT.txt"));
fs.writeFileSync(join(licenses, "Adapters.txt"), adapterLicenses());
fs.writeFileSync(join(licenses, "JavaScript.txt"), packageLicenses(build.packages));
for (const { name: file, file: source } of runtimeLicenses(build.target)) {
	fs.copyFileSync(source, join(licenses, "scriptc-runtime", file));
}
// The Windows runtime also contains ICU and C++ libraries from a separate overlay. Its checkout provides their notices.
if (windows) {
	const overlay = process.env.SCRIPTC_INTL_WINDOWS;
	if (!overlay) throw new Error("Set SCRIPTC_INTL_WINDOWS to the scriptc-intl-windows checkout used for this build");
	fs.mkdirSync(join(licenses, "scriptc-intl-windows"));
	for (const file of ["LICENSE", "NOTICE", "licenses"]) {
		fs.cpSync(join(overlay, file), join(licenses, "scriptc-intl-windows", file), { recursive: true });
	}
}

// Wrap at about 78 columns. Text files in the archive open in plain editors and terminals.
function wrap(text) {
	const lines = [""];
	for (const word of text.split(/\s+/)) {
		if (lines.at(-1) && lines.at(-1).length + word.length + 1 > 78) lines.push("");
		lines[lines.length - 1] += (lines.at(-1) ? " " : "") + word;
	}
	return lines.join("\n");
}
const run = windows ? ".\\pi-native.exe" : "./pi-native";
const list = (items) => new Intl.ListFormat("en").format(items);
const traits = [
	...(glibc ? [`glibc ${glibc} or later`] : []),
	...(build.pgo ? ["profile-guided optimization"] : []),
	...(variant.terminal ? [] : ["no terminal UI"]),
	...(variant.nodeHosts ? [] : ["no Node components"]),
];
const paragraphs = [
	`pi-scriptc ${release} for ${windows ? "Windows" : "Linux"} ${platform.split("-")[1]}${traits.length ? `\n${wrap(list(traits))}` : ""}\nBundled Pi version ${pi.version}`,
	wrap(`Extract the whole archive into a fresh directory and keep ${list([...files, "pi-package"])} together.
		To run the worker from other projects, add the extracted directory to PATH.`),
];
if (variant.terminal) {
	paragraphs.push(
		wrap(`Start in a terminal. No Node installation or login is needed to open the UI. Press Ctrl+D on an empty input
			line to exit. Select a saved session with the arrow keys and Enter or press Esc to cancel.`),
		`    ${run}\n    ${run} --resume\n    ${run} --help`,
	);
} else {
	paragraphs.push(wrap(`This build answers a prompt given on the command line and serves JSON and RPC. It has no terminal
		UI and no --resume picker. Open a saved session with --continue or --session.${variant.nodeHosts
			? " With Node installed, --node-tui opens the upstream UI." : ""}`));
}
paragraphs.push(
	wrap(`Set OPENAI_API_KEY or ANTHROPIC_API_KEY in your environment, or configure a local server in models.json.`),
	`    ${run} -p --model openai/gpt-4o "Summarize this project"\n    ${run} -p --model anthropic/claude-sonnet-4-6 "Summarize this project"`,
);
if (variant.nodeHosts) {
	paragraphs.push(wrap(`The --node-tui option, auth, --list-models, saved OAuth accounts in headless modes, image transforms and
		extensions loaded from source require Node 22.19 or later. Node is not included. Set PI_SCRIPTC_NODE to choose a
		Node executable. To skip extensions from your settings and projects, pass --no-extensions.`));
} else {
	paragraphs.push(wrap(`This build does not use Node. It works with API keys, the extensions compiled into it and native plugins.
		Extensions loaded from source, OAuth accounts, --list-models and image conversion need the
		${nameOf(variant.terminal ? "full" : "headless")} archive. If your settings or project name such extensions, pass --no-extensions.`));
}
paragraphs.push(
	wrap(`A native plugin is a directory that "plugin build" made from an extension in a pi-scriptc checkout, for this platform
		and Pi version. Add one with: ${run} install DIRECTORY`),
	wrap(`The shell tool uses Bash. For the grep and find tools, install ripgrep (rg) and fd. Pi can modify files and run
		commands in the current project. Only load extensions you trust.`),
	wrap(`The --version option prints the bundled Pi version. BUILD-INFO.json identifies the pi-scriptc release, the variant,
		the commit and the checksums. Attributions and license texts are in licenses/.`),
	`Manual and build instructions\nhttps://github.com/seo-rii/pi-scriptc/blob/${release}/README.md`,
	`Source, release notes and the other variants (${Object.keys(variants).filter((other) => other !== build.variant).join(", ")})\nhttps://github.com/seo-rii/pi-scriptc/releases/tag/${release}`,
);
const newline = windows ? "\r\n" : "\n";
fs.writeFileSync(join(target, "README.txt"), `${paragraphs.join("\n\n")}\n`.replaceAll("\n", newline));

// The commit's date and a fixed order and owner, so that packing the same files again gives the same archive.
const archive = join(out, `${name}${windows ? ".zip" : ".tar.gz"}`);
fs.rmSync(archive, { force: true });
const date = Number(git("log", "-1", "--format=%ct"));
if (windows) {
	const entries = [];
	(function visit(path) {
		fs.utimesSync(join(out, path), date, date);
		if (!fs.statSync(join(out, path)).isDirectory()) return void entries.push(path);
		for (const entry of fs.readdirSync(join(out, path)).sort()) visit(`${path}/${entry}`);
	})(name);
	execFileSync("zip", ["-9", "-X", "-q", "-@", archive], { cwd: out, input: entries.join("\n"), env: { ...process.env, TZ: "UTC" } });
} else {
	const tar = execFileSync("tar", [
		"--sort=name", "--owner=0", "--group=0", "--numeric-owner", `--mtime=@${date}`, "--format=gnu", "-cf", "-", name,
	], { cwd: out, maxBuffer: 1024 * 1024 * 1024 });
	fs.writeFileSync(archive, execFileSync("gzip", ["-9n"], { input: tar, maxBuffer: 1024 * 1024 * 1024 }));
}
fs.rmSync(target, { recursive: true });
console.log(`${archive} (${(fs.statSync(archive).size / 1024 / 1024).toFixed(1)} MiB)`);
