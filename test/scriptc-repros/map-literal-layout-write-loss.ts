interface M { type: "ephemeral" }
interface FD { name: string; description?: string; strict?: boolean | null }
interface FT { function: FD; type: "function"; cache_control?: M }
interface CT { custom: { name: string }; type: "custom"; cache_control?: M }
type T = FT | CT;
function mark(tools: T[]): void {
	const last = tools[tools.length - 1];
	if (last.type === "function") last.cache_control = { type: "ephemeral" };
	else last.cache_control = { type: "ephemeral" };
}
function conv1(names: string[], strict: boolean): T[] {
	return names.map((name) => {
		if (name === "g") return { type: "custom", custom: { name } };
		return { type: "function", function: { name, description: "d", ...(strict && { strict: false }) } };
	});
}
function conv2(names: string[]): T[] {
	return names.map((name) => ({ type: "function", function: { name } }));
}
function conv3(names: string[], strict: boolean): T[] {
	return names.map((name): T => {
		if (name === "g") return { type: "custom", custom: { name } };
		return { type: "function", function: { name, description: "d", ...(strict && { strict: false }) } };
	});
}
for (const [label, arr] of [["1", conv1(["a"], true)], ["2", conv2(["a"])], ["3", conv3(["a"], true)]] as [string, T[]][]) {
	mark(arr);
	console.log(label, JSON.stringify(arr));
}
