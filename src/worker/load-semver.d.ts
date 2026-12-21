declare module "pi-scriptc-semver" {
	export function loadSemver(): Pick<
		typeof import("semver"),
		"gt" | "maxSatisfying" | "rcompare" | "satisfies" | "valid" | "validRange"
	>;
}
