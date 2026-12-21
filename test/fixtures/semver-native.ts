import { loadSemver } from "pi-scriptc-semver";

// Use the same single-option calls as Pi's package manager, including a comparator callback.
// Alternate valid and invalid ranges so repeated lookups exercise the same semver module instances.
const versions = ["1.2.3", "2.0.0-beta.1", "1.8.0", "1.2.9", "2.0.0", "0.8.1", "3.0.0+build.2"];
for (const version of ["v1.2.3", "latest", "1.2", "1.2.3+build", "2.0.0-beta.1", ""]) {
	console.log("valid", JSON.stringify(loadSemver().valid(version)));
}
for (const range of ["^1", "latest", "1.2.x", "~1.2.0", ">=2.0.0-beta.1 <2.0.0", "*", "^4", "^1"]) {
	console.log("validRange", JSON.stringify(loadSemver().validRange(range)));
	console.log("satisfies", loadSemver().satisfies("1.2.3", range));
	console.log("satisfies", loadSemver().satisfies("2.0.0-beta.1", range));
	console.log("maxSatisfying", JSON.stringify(loadSemver().maxSatisfying(versions, range)));
}
console.log("gt", loadSemver().gt("2.0.0", "2.0.0-beta.1"));
console.log("gt", loadSemver().gt("1.0.0+build.1", "1.0.0+build.2"));
console.log("gt", loadSemver().gt("1.9.0", "1.10.0"));
const { rcompare } = loadSemver();
const descending = [...versions].sort((a, b): number => rcompare(a, b));
console.log("rcompare", descending.join(" "));
