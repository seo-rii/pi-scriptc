// License notices for a release archive, collected from what the build put into it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const rule = "=".repeat(72);

/** The directories of the npm packages whose code esbuild kept in these builds, relative to the repository. */
export function bundledPackages(metafiles) {
	const packages = new Set();
	for (const { outputs } of metafiles) {
		for (const output of Object.values(outputs)) {
			for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
				const dir = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file.replaceAll("\\", "/"))?.[1];
				if (dir && bytesInOutput > 0) packages.add(dir);
			}
		}
	}
	return [...packages].sort();
}

const mit = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions
of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.`;

function licenseText(dir, manifest) {
	const files = readdirSync(dir).filter((name) => /^(licen[cs]e|copying|notice|unlicense)/i.test(name)).sort();
	if (files.length) return files.map((name) => readFileSync(join(dir, name), "utf8").trim()).join("\n\n");
	// Some packages only name their license in package.json or repeat it in the README.
	const readme = readdirSync(dir).find((name) => /^readme/i.test(name));
	const section = readme && /^#+ *licen[cs]e\s*$([\s\S]*)/im.exec(readFileSync(join(dir, readme), "utf8"))?.[1].trim();
	if (section?.includes("Permission is hereby granted")) return section;
	const { name = manifest.name, email } = typeof manifest.author === "string" ? { name: manifest.author } : manifest.author ?? {};
	const author = `Author listed by the package: ${name}${email ? ` <${email}>` : ""}`;
	if (manifest.license === "MIT") return `MIT License\n\n${author}\n\n${mit}`;
	if (manifest.license === "Apache-2.0") {
		return `${author}\n\n${readFileSync(join(root, "upstream/pi/node_modules/@aws-sdk/core/LICENSE"), "utf8").trim()}`;
	}
	throw new Error(`No license text for ${manifest.name}@${manifest.version} (${manifest.license}) in ${dir}`);
}

/** One text for the given package directories. Packages with the same text share it. */
export function packageLicenses(packages) {
	const texts = new Map();
	for (const dir of packages.map((path) => join(root, path))) {
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		const text = licenseText(dir, manifest);
		if (!texts.has(text)) texts.set(text, new Set());
		texts.get(text).add(`${manifest.name} ${manifest.version} (${manifest.license})`);
	}
	const sections = [...texts].map(([text, names]) => [rule, [...names].sort().join("\n"), rule, "", text, ""].join("\n"));
	return ["JavaScript packages in this archive", "", ...sections.sort()].join("\n");
}

/** The license headers of the npm packages ported in overlays/. */
export function adapterLicenses() {
	const dir = join(root, "overlays/pi/packages/coding-agent/src/pi-scriptc");
	const headers = readdirSync(dir).filter((name) => name.endsWith(".ts")).sort().flatMap((name) => {
		const lines = readFileSync(join(dir, name), "utf8").split("\n");
		const end = lines.findIndex((line) => !line.startsWith("//"));
		const header = lines.slice(0, end).map((line) => line.replace(/^\/\/ ?/, "")).join("\n");
		return /licen[cs]e|copyright/i.test(header) ? [`${rule}\n${name}\n${rule}\n\n${header.trim()}\n`] : [];
	});
	return ["Ports of npm packages compiled into the worker", "", ...headers].join("\n");
}

/** The notices of the runtime libraries linked into the executable, by file name. */
export function runtimeLicenses(target) {
	const pack = /windows/.test(target) ? "win32-x64-msvc" : `linux-${target.startsWith("aarch64") ? "arm64" : "x64"}-gnu`;
	const dir = join(root, "toolchain/node_modules/@scriptc", `runtime-${pack}`, "artifacts/licenses");
	if (!existsSync(dir)) throw new Error(`Missing runtime licenses: ${dir}`);
	return readdirSync(dir).map((name) => ({ name: basename(name), file: join(dir, name) }));
}
