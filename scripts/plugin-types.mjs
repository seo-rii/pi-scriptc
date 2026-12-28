// Pi's extension types for a separately compiled plugin. The declarations stay Pi's own. Only the imports of four
// classes the plugin host cannot instantiate change to interfaces (overlays/.../pi-scriptc/plugin-views.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = "packages/coding-agent/src/core/extensions";
const edits = [
	['import type { Theme } from "../../modes/interactive/theme/theme.ts";', 'import type { Theme } from "../../pi-scriptc/plugin-views.ts";'],
	['import type { ModelRegistry } from "../model-registry.ts";', 'import type { ModelRegistry } from "../../pi-scriptc/plugin-views.ts";'],
	["\tProjectedSessionEntry,\n\tReadonlySessionManager,\n\tSessionEntry,\n\tSessionManager,\n", "\tProjectedSessionEntry,\n\tSessionEntry,\n"],
	['import type { Settings } from "../settings-manager.ts";', 'import type { Settings } from "../settings-manager.ts";\nimport type { ReadonlySessionManager, SessionManager } from "../../pi-scriptc/plugin-views.ts";'],
];

// What a renderer or a component factory returns. None of them runs in a host, and a component that lacks an optional
// member is a conversion scriptc refuses.
const disposable = String.raw`Component & \{ dispose\?\(\): void \}`;
const component = new RegExp(String.raw`=> (?:\(${disposable}\) \| Promise<${disposable}>|${disposable}|(?:Editor)?Component(?: \| undefined)?|AutocompleteProvider)(?=[,;)\n])`, "g");
const componentCallbacks = 12;

// Every event pi.on() declares, with the type its handlers receive.
const subscription = /\bon\(\s*event: "(\w+)",\s*handler: ExtensionHandler<(\w+)/g;

function eventTable(types) {
	const events = Array.from(types.matchAll(subscription), ([, event, type]) => ({ event, type }));
	const declared = types.match(/\bon\(\s*event: "/g)?.length ?? 0;
	// project_trust runs before any extension file is loaded, with a context of its own.
	if (events.length !== declared - 1) throw new Error(`plugin types: read ${events.length} of ${declared} pi.on() overloads in Pi's types.ts`);
	// These two are unions over tool names, and the member for other tools has a plain string there. So their arms have no
	// common discriminant, and a conversion to the union would take the first arm whose members fit.
	const arms = (union) => {
		const suffix = union.replace("Event", "");
		const found = Array.from(types.matchAll(new RegExp(`interface (\\w+${suffix}Event) extends \\w+ \\{\\n\\ttoolName: (?:"(\\w+)"|string);`, "g")), ([, type, tool]) => ({ type, tool }));
		if (found.length < 5 || found.filter((arm) => !arm.tool).length !== 1) throw new Error(`plugin types: cannot read the members of ${union}`);
		return { named: found.filter((arm) => arm.tool), other: found.find((arm) => !arm.tool).type };
	};
	const unions = new Map(["ToolCallEvent", "ToolResultEvent"].map((name) => [name, arms(name)]));
	const convert = ({ event, type }) => {
		const union = unions.get(type);
		if (!union) return [`\t\tcase "${event}":`, `\t\t\treturn payload as ${type};`];
		return [
			`\t\tcase "${event}":`,
			"\t\t\ttry {",
			"\t\t\t\tswitch ((payload as { toolName: string }).toolName) {",
			...union.named.flatMap((arm) => [`\t\t\t\t\tcase "${arm.tool}":`, `\t\t\t\t\t\treturn payload as ${arm.type};`]),
			"\t\t\t\t}",
			"\t\t\t} catch {",
			"\t\t\t\t// The members differ from the built-in tool's: an extension can register a tool of the same name.",
			"\t\t\t}",
			`\t\t\treturn payload as ${union.other};`,
		];
	};
	const names = [...new Set(events.flatMap(({ type }) => {
		const union = unions.get(type);
		return union ? [...union.named.map((arm) => arm.type), union.other] : [type];
	}))].sort();
	return [
		"// GENERATED from types.ts by scripts/plugin-types.mjs. Do not edit.",
		`import type {\n\t${names.join(",\n\t")},\n} from "./plugin-types.ts";`,
		"",
		"/** A JSON event as the record that a compiled handler of this event reads. Throws if a member does not fit its type. */",
		"export function typedEvent(event: string, payload: unknown): unknown {",
		"\tswitch (event) {",
		...events.flatMap(convert),
		"\t\tdefault:\n\t\t\treturn payload;",
		"\t}",
		"}",
		"",
	].join("\n");
}

export function writePluginTypes(stage) {
	let text = readFileSync(join(stage, dir, "types.ts"), "utf8");
	for (const [from, to] of edits) {
		if (text.split(from).length !== 2) throw new Error(`plugin types: expected exactly one "${from.trim()}" in Pi's types.ts`);
		text = text.replace(from, () => to);
	}
	const callbacks = text.match(component)?.length;
	if (callbacks !== componentCallbacks) throw new Error(`plugin types: expected ${componentCallbacks} callbacks that return a component in Pi's types.ts, found ${callbacks}`);
	text = text.replace(component, "=> unknown");
	writeFileSync(join(stage, dir, "plugin-types.ts"), `// GENERATED from types.ts by scripts/plugin-types.mjs. Do not edit.\n${text}`);
	writeFileSync(join(stage, dir, "plugin-events.ts"), eventTable(text));
}
