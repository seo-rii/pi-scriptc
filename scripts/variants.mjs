// The builds a release ships, see docs/architecture.md. A variant leaves parts of the worker out at compile time:
//   terminal   the interactive UI and the --resume picker
//   nodeHosts  everything that starts Node: the dynamic extension host, Pi's own CLI and the image helper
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

/** Constants for the compilers. The names must match src/worker/variant.ts and the overlays that read them. */
export function variantDefines({ terminal, nodeHosts }) {
	return {
		"process.env.PI_SCRIPTC_TERMINAL": terminal ? '"1"' : '"0"',
		"process.env.PI_SCRIPTC_NODE_HOSTS": nodeHosts ? '"1"' : '"0"',
	};
}
