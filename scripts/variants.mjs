// The builds a release ships, see docs/architecture.md. A variant leaves parts of the worker out at compile time:
//   terminal   the interactive UI and the --resume picker (src/worker/terminal.ts). Without it, the worker has the
//              entry cli-headless.ts and contains none of their code.
//   nodeHosts  the files that run under Node: the dynamic extension host, Pi's own CLI and the image helper. Without
//              them, the worker refuses what needs them instead of looking for Node.
export const variants = {
	full: { terminal: true, nodeHosts: true },
	headless: { terminal: false, nodeHosts: true },
	"no-node": { terminal: true, nodeHosts: false },
	"headless-no-node": { terminal: false, nodeHosts: false },
};

export function findVariant(name) {
	if (!Object.hasOwn(variants, name)) {
		throw new Error(`Unknown variant "${name}". Choose one of ${Object.keys(variants).join(", ")}.`);
	}
	return variants[name];
}

/** Constants for the compilers, read by src/worker/variant.ts, the overlays and patch 0057. */
export function variantDefines({ terminal, nodeHosts }) {
	return {
		"process.env.PI_SCRIPTC_TERMINAL": terminal ? '"1"' : '"0"',
		"process.env.PI_SCRIPTC_NODE_HOSTS": nodeHosts ? '"1"' : '"0"',
	};
}
