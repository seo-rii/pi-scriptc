// Keep semver's regex construction out of runs without npm packages. scriptc compiles
// these literal CommonJS requires statically. Its ESM require() needs a Node host.
exports.loadSemver = () => ({
	gt: require("semver/functions/gt.js"),
	maxSatisfying: require("semver/ranges/max-satisfying.js"),
	rcompare: require("semver/functions/rcompare.js"),
	satisfies: require("semver/functions/satisfies.js"),
	valid: require("semver/functions/valid.js"),
	validRange: require("semver/ranges/valid.js"),
});
