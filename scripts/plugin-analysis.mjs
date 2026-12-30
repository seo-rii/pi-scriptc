// What a plugin's build can tell about it from its source (docs/native-plugins.md):
//
//   context  the CtxSnapshot fields it reads. The worker then sends no others.
//   lazy     its factory only registers, so the worker can register from the manifest and start the process later.
//
// Both answers must be safe to act on. Anything not understood means every field, or an eager start, with the reason.
import { builtinModules, createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { within } from "./bundle-inputs.mjs";

const root = resolve(import.meta.dirname, "..");
const requireFromPi = createRequire(join(root, "upstream/pi/package.json"));
const typescript = dirname(requireFromPi.resolve("typescript/package.json"));
const { API, SymbolFlags, TypeFlags } = await import(pathToFileURL(join(typescript, "dist/api/sync/api.js")).href);
const ts = await import(pathToFileURL(join(typescript, "dist/ast/index.js")).href);
const { SyntaxKind } = ts;

// The CtxSnapshot fields behind each member of the objects an extension gets. An empty list: the member needs none.
const all = undefined;
const members = {
	context: {
		mode: ["mode"], hasUI: ["hasUI"], cwd: ["cwd"], model: ["model"], scopedModels: ["scopedModels"],
		thinkingLevel: ["thinkingLevel"], isIdle: ["isIdle"], isProjectTrusted: ["isProjectTrusted"],
		hasPendingMessages: ["hasPendingMessages"], getContextUsage: ["contextUsage"], getSystemPrompt: ["systemPrompt"],
		getSystemPromptOptions: ["cwd"], sessionManager: ["session"], modelRegistry: [], ui: [], signal: [], abort: [], shutdown: [],
		compact: [], tools: [], executeTool: [], waitForIdle: [], newSession: [], fork: [], navigateTree: [], switchSession: [],
		reload: [], sendMessage: [], sendUserMessage: [],
	},
	ui: {
		theme: ["theme"], select: [], confirm: [], input: [], editor: [], notify: [], custom: [], onTerminalInput: [], setStatus: [],
		setWorkingMessage: [], setWorkingVisible: [], setWorkingIndicator: [], setHiddenThinkingLabel: [], setWidget: [], setFooter: [],
		setHeader: [], setTitle: [], pasteToEditor: [], setEditorText: [], getEditorText: [], addAutocompleteProvider: [],
		setEditorComponent: [], getEditorComponent: [], getAllThemes: [], getTheme: [], setTheme: [], getToolsExpanded: [], setToolsExpanded: [],
	},
	session: {
		getCwd: ["session", "cwd"], getSessionDir: ["session"], getSessionId: ["session"], getSessionFile: ["session"],
		getLeafId: ["session"], getLeafEntry: ["session"], getEntry: ["session"], getLabel: ["session"], getBranch: ["session"],
		buildContextEntries: ["session"], getHeader: ["session"], getEntries: ["session"], getTree: ["session"],
		getSessionName: ["session"],
	},
	models: {
		getError: [], getAll: ["models"], getAvailable: ["models"], find: ["models", "model", "scopedModels"],
		hasConfiguredAuth: ["models"], getApiKeyAndHeaders: [], getApiKeyForProvider: [], complete: [],
	},
	api: {
		getSessionName: ["sessionName"], getActiveTools: ["activeTools"], getAllTools: ["allTools"], getCommands: ["commands"],
		getSettings: ["settings"], getThinkingLevel: ["thinkingLevel"],
		on: [], registerTool: [], registerCommand: [], registerShortcut: [], registerFlag: [], getFlag: [],
		registerMessageRenderer: [], registerMarkdownTransformer: [], registerEntryRenderer: [], registerToolRenderer: [],
		sendMessage: [], sendUserMessage: [], appendEntry: [], appendUsage: [], setSessionName: [], setLabel: [], exec: [],
		registerPendingNamespace: [], getPendingNamespaces: [], setActiveTools: [], setModel: [], setThinkingLevel: [],
		registerProvider: [], unregisterProvider: [], registerMcpServer: [], unregisterMcpServer: [], getMcpServers: [],
		registerVirtualModel: [], unregisterVirtualModel: [], events: [],
	},
};
const kinds = new Map([
	["ExtensionContext", "context"], ["ExtensionToolContext", "context"], ["ExtensionCommandContext", "context"],
	["ReplacedSessionContext", "context"], ["ProjectTrustContext", "context"], ["ReadonlySessionManager", "session"], ["ModelRegistry", "models"], ["ExtensionAPI", "api"], ["ExtensionUIContext", "ui"],
]);

// Calls that compute a value from their arguments and nothing else.
const pureCallees = /^(Type\.\w+|StringEnum|defineTool|(path\.)?(join|basename|dirname|extname|normalize)|String|Number|Boolean|BigInt|Object\.(freeze|keys|values|entries|fromEntries)|Array\.(from|of|isArray)|Math\.(min|max|floor|ceil|round)|JSON\.stringify|String\.raw|Symbol|Symbol\.for|Key\.\w+)$/;
const pureMethods = new Set(["join", "map", "filter", "concat", "slice", "trim", "split", "toUpperCase", "toLowerCase", "replace", "replaceAll", "padEnd", "padStart", "repeat", "flat", "flatMap", "includes", "sort"]);
const pureClasses = new Set(["Map", "Set", "WeakMap", "WeakSet", "RegExp", "AbortController"]);
const registrations = new Set(["on", "registerTool", "registerCommand", "registerShortcut", "registerFlag", "registerMessageRenderer", "registerMarkdownTransformer", "registerEntryRenderer", "registerToolRenderer", "registerProvider", "registerMcpServer"]);
// Packages whose evaluation has no effect a plugin could rely on having happened at start-up.
const quietPackages = /^(node:|typebox(\/|$)|@earendil-works\/pi-(coding-agent|ai|tui|agent-core)(\/|$))/;

// Calls whose function arguments a host never calls, by the object they belong to, and the tool members like that.
const neverCalled = {
	ExtensionUIContext: new Set(["custom", "setFooter", "setHeader", "setWidget", "setEditorComponent", "addAutocompleteProvider", "onTerminalInput"]),
	ExtensionAPI: new Set(["registerMessageRenderer", "registerEntryRenderer", "registerToolRenderer"]),
};
const toolRenderers = new Set(["renderCall", "renderResult"]);

class Unclear extends Error {}

function walk(node, visit) {
	if (visit(node) !== false) node.forEachChild((child) => walk(child, visit));
}

export function analyzePlugins(tsconfig, entries) {
	const api = new API({ cwd: root });
	try {
		const snapshot = api.createSnapshot({ openProjects: [tsconfig] });
		const project = snapshot.getConfiguredProject(tsconfig) ?? snapshot.getProjects()[0];
		return entries.map((entry) => new Analysis(project, entry).run());
	} finally {
		api.close();
	}
}

class Analysis {
	constructor({ program, checker }, entry) {
		this.program = program;
		this.checker = checker;
		this.entry = entry;
		this.hostTypes = new Map();
		this.fields = new Set();
	}

	where(node) {
		const file = node.getSourceFile();
		return `${relative(process.cwd(), file.fileName)}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
	}

	// The plugin's own modules: what it imports by relative path. Pi and npm packages are not read.
	collect() {
		this.files = new Map();
		this.packages = [];
		this.unused = new Set();
		this.executors = [];
		const visit = (fileName) => {
			if (this.files.has(fileName)) return;
			const file = this.program.getSourceFile(fileName);
			if (!file) throw new Error(`${fileName} is not in the program`);
			this.files.set(fileName, file);
			const follow = (node, specifier, typeOnly) => {
				if (!specifier || !ts.isStringLiteral(specifier)) return;
				if (!specifier.text.startsWith(".")) {
					if (!typeOnly) this.packages.push({ node, name: specifier.text });
					return;
				}
				const target = this.program.getResolvedModuleFromModuleSpecifier(specifier, fileName);
				if (!target?.resolvedFileName) throw new Error(`${this.where(node)}: cannot find ${specifier.text}`);
				visit(target.resolvedFileName);
			};
			walk(file, (node) => {
				this.findNeverCalled(node);
				if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) follow(node, node.moduleSpecifier, node.isTypeOnly || node.importClause?.phaseModifier === SyntaxKind.TypeKeyword);
				else if (ts.isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) follow(node, node.arguments[0], false);
			});
		};
		visit(this.entry);
	}

	/** Functions that only a terminal in the same process would call, and the execute functions of tools. */
	findNeverCalled(node) {
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			const { expression, name } = node.expression;
			for (const [type, names] of Object.entries(neverCalled)) {
				if (!names.has(name.text) || this.checker.getTypeAtLocation(expression)?.getSymbol()?.name !== type) continue;
				for (const argument of node.arguments) if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) this.unused.add(argument);
			}
		}
		if (!ts.isObjectLiteralExpression(node)) return;
		const member = (name) => node.properties.find((property) => property.name && ts.isIdentifier(property.name) && property.name.text === name);
		const execute = member("execute");
		if (!execute || !member("parameters")) return;
		for (const property of node.properties) if (toolRenderers.has(property.name?.text)) this.unused.add(property);
		const run = ts.isMethodDeclaration(execute) ? execute : execute.initializer;
		if (run?.parameters?.[1] && !run.parameters[1].type) this.executors.push(run.parameters[1]);
	}

	/** A type in the terms of JSON, spelled out. Undefined when it has other parts. */
	typeText(type) {
		const { flags } = type;
		for (const [flag, text] of [[TypeFlags.String, "string"], [TypeFlags.Number, "number"], [TypeFlags.Boolean, "boolean"], [TypeFlags.Null, "null"], [TypeFlags.Undefined, "undefined"]]) if (flags & flag) return text;
		if (type.isUnionType()) {
			const parts = type.getTypes().map((part) => this.typeText(part));
			return parts.includes(undefined) ? undefined : [...new Set(parts)].map((part) => part.includes("|") ? `(${part})` : part).join(" | ");
		}
		if (flags & TypeFlags.StringLiteral || flags & TypeFlags.NumberLiteral || flags & TypeFlags.BooleanLiteral) return JSON.stringify(type.value);
		if (!(flags & TypeFlags.Object)) return undefined;
		if (this.checker.isArrayType(type)) {
			const item = this.typeText(this.checker.getTypeArguments(type)[0]);
			return item && `(${item})[]`;
		}
		if (this.checker.getIndexInfosOfType(type).length > 0 || type.getCallSignatures().length > 0) return undefined;
		const members = this.checker.getPropertiesOfType(type).map((property) => {
			const text = this.typeText(this.checker.getTypeOfSymbol(property));
			return text && `${JSON.stringify(property.name)}${property.flags & SymbolFlags.Optional ? "?" : ""}: ${text}`;
		});
		return members.includes(undefined) ? undefined : `{ ${members.join("; ")} }`;
	}

	/**
	 * The plugin's modules as scriptc compiles them, with some things in other words that mean the same:
	 *  - a cast of a JSON value (`message.details as State | undefined`) goes through `unknown`. scriptc checks such a
	 *    conversion when it runs, but refuses to convert one arm of the JsonValue union.
	 *  - import.meta names the JavaScript in the plugin's directory, not a source file of the machine that built it.
	 *  - a value import from a Pi package names the module that declares the value. The packages' index modules evaluate
	 *    everything they export: for `Text` or `Type`, that is 14 to 27 MiB of executable and minutes of compilation.
	 *  - the parameters of a tool get their type written out. scriptc does not follow it through the type of the schema.
	 *  - a function that no host calls (see neverCalled) is empty. It would bring terminal components into the executable.
	 * Edits keep the line breaks, so the compiler's positions are those of the source.
	 */
	sources() {
		const result = new Map();
		for (const [fileName, file] of this.files) {
			const edits = [];
			const casts = [];
			const replace = (node, text) => edits.push([node.getStart(), node.end, text + "\n".repeat(node.getText().split("\n").length - 1)]);
			walk(file, (node) => {
				if (this.unused.has(node)) {
					if (ts.isMethodDeclaration(node)) replace(node, `${node.name.text}() { return undefined; }`);
					else if (ts.isPropertyAssignment(node)) replace(node, `${node.name.text}: () => undefined`);
					else replace(node, "() => undefined");
					return false;
				}
				if (this.executors.includes(node)) {
					const text = this.typeText(this.checker.getTypeAtLocation(node.name));
					if (text) edits.push([node.name.end, node.name.end, `: ${text}`]);
				}
				if (ts.isImportDeclaration(node)) {
					const text = this.directImport(node);
					if (text) replace(node, text);
					return false;
				}
				if (ts.isAsExpression(node)) {
					let value = node.expression;
					while (ts.isAsExpression(value) || ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
					if (!casts.includes(value)) casts.push(value);
				} else if (ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression)) {
					const name = { url: "url", dirname: "dirname", filename: "filename" }[node.name.text];
					if (name) edits.push([node.getStart(), node.end, `__piModule.${name}`]);
				}
			});
			const types = casts.length ? this.checker.getTypeAtLocation(casts) : [];
			casts.forEach((value, i) => {
				if (types[i] && /\bJson(Value|Object)\b/.test(this.checker.typeToString(types[i]))) {
					edits.push([value.getStart(), value.getStart(), "__piUntyped("], [value.end, value.end, ")"]);
				}
			});
			let text = file.text;
			for (const [from, to, by] of edits.sort((a, b) => b[0] - a[0])) text = text.slice(0, from) + by + text.slice(to);
			result.set(fileName, { text, edited: edits.length > 0 });
		}
		return result;
	}

	directImport(node) {
		const clause = node.importClause;
		const bindings = clause?.namedBindings;
		if (!/^@(earendil-works|mariozechner)\/pi-/.test(node.moduleSpecifier.text) || clause?.phaseModifier || clause?.name || !bindings || !ts.isNamedImports(bindings)) return undefined;
		const types = [];
		const values = new Map();
		for (const item of bindings.elements) {
			const local = this.checker.getSymbolAtLocation(item.name);
			const target = local && this.checker.getAliasedSymbol(local);
			const place = target?.declarations[0]?.path;
			if (item.isTypeOnly || (target && !(target.flags & SymbolFlags.Value))) {
				types.push(item.getText().replace(/^type\s+/, ""));
				continue;
			}
			const typebox = place?.includes("/node_modules/typebox/");
			if (!typebox && !(place && within(root, place) && target.getParent()?.getExports().has(target.escapedName))) return undefined;
			const from = typebox ? "typebox" : place;
			const name = typebox ? (item.propertyName ?? item.name).text : target.name;
			values.set(from, [...(values.get(from) ?? []), name === item.name.text ? name : `${name} as ${item.name.text}`]);
		}
		return [
			...Array.from(values, ([from, names]) => `import { ${names.join(", ")} } from ${JSON.stringify(from)};`),
			...(types.length ? [`import type { ${types.join(", ")} } from ${node.moduleSpecifier.getText()};`] : []),
		].join(" ");
	}

	run() {
		this.collect();
		const result = { sources: this.sources(), context: undefined, contextReason: "", lazy: false, lazyReason: "" };
		try {
			this.readContext();
			result.context = [...this.fields].sort();
		} catch (error) {
			if (!(error instanceof Unclear)) throw error;
			result.contextReason = error.message;
		}
		try {
			this.checkFactory();
			result.lazy = true;
		} catch (error) {
			if (!(error instanceof Unclear)) throw error;
			result.lazyReason = error.message;
		}
		return result;
	}

	// ---- context ----------------------------------------------------------------------------------------------------

	/** "context", "ui", "session", "models" or "api" for the objects whose members read snapshot fields. */
	hostType(type) {
		if (!type) return undefined;
		if (this.hostTypes.has(type.id)) return this.hostTypes.get(type.id);
		let kind;
		if (type.isUnionType() || type.isIntersectionType()) {
			for (const part of type.getTypes()) kind ??= this.hostType(part);
		} else {
			kind = kinds.get(type.getSymbol()?.name) ?? kinds.get(type.getAliasSymbol()?.name);
		}
		this.hostTypes.set(type.id, kind);
		return kind;
	}

	read(kind, name, node) {
		const fields = members[kind][name];
		if (fields === all) throw new Unclear(`${this.where(node)}: unknown member ${name}`);
		for (const field of fields) this.fields.add(field);
	}

	readContext() {
		for (const file of this.files.values()) {
			if (!/\.m?tsx?$/.test(file.fileName)) throw new Unclear(`${relative(process.cwd(), file.fileName)} has no types`);
			const nodes = [];
			walk(file, (node) => {
				if (this.unused.has(node)) return false;
				if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isInterfaceDeclaration(node)) return false;
				if (ts.isObjectBindingPattern(node) || ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isCallExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isAwaitExpression(node)) nodes.push(node);
				if (ts.isFunctionLikeDeclaration(node)) this.checkCallback(node);
			});
			const types = this.checker.getTypeAtLocation(nodes);
			for (let i = 0; i < nodes.length; i++) {
				const kind = this.hostType(types[i]);
				if (!kind) continue;
				// Parameters and nested bindings such as { ui: { theme } } have no separate ctx expression.
				if (ts.isObjectBindingPattern(nodes[i])) this.readPattern(nodes[i], kind);
				else this.checkUse(nodes[i], kind);
			}
		}
	}

	/** A callback Pi calls with a ctx must declare it with that type. With `any`, its reads would go unnoticed. */
	checkCallback(node) {
		if (node.parameters.length === 0) return;
		const isEntry = this.isFactory(node);
		let expected;
		if (isEntry) expected = ["api"];
		else {
			// Without a contextual type, the parameters have the types they declare, and passing the function is checked.
			const contextual = ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) ? undefined : this.checker.getContextualType(node);
			if (!contextual) {
				for (const parameter of node.parameters) if (this.isAny(parameter)) throw new Unclear(`${this.where(parameter)}: untyped parameter`);
				return;
			}
			const signature = contextual.getNonNullableType().getCallSignatures()[0];
			expected = signature?.getParameters().map((symbol) => this.hostType(this.checker.getTypeOfSymbol(symbol))) ?? [];
		}
		node.parameters.forEach((parameter, index) => {
			const kind = expected[index];
			if (kind && this.hostType(this.checker.getTypeAtLocation(parameter)) !== kind) {
				throw new Unclear(`${this.where(parameter)}: parameter hides Pi's ${kind === "api" ? "extension API" : "context"}`);
			}
		});
	}

	isAny(node) {
		return this.checker.getTypeAtLocation(node).id === (this.anyType ??= this.checker.getAnyType()).id;
	}

	readPattern(pattern, kind) {
		for (const element of pattern.elements) {
			if (element.dotDotDotToken) throw new Unclear(`${this.where(element)}: rest of the ${kind}`);
			const name = element.propertyName ?? element.name;
			if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) throw new Unclear(`${this.where(element)}: computed member`);
			this.read(kind, name.text, element);
		}
	}

	checkUse(node, kind) {
		const parent = node.parent;
		// The name in a declaration, or in `ctx.sessionManager`, where the whole access is a use of its own.
		if (parent.name === node) {
			return;
		}
		if (ts.isBindingElement(parent)) return;
		if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return this.read(kind, parent.name.text, parent);
		if (ts.isElementAccessExpression(parent) && parent.expression === node) {
			if (!ts.isStringLiteral(parent.argumentExpression)) throw new Unclear(`${this.where(parent)}: computed member`);
			return this.read(kind, parent.argumentExpression.text, parent);
		}
		if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent)) return; // checked as a use of its own
		if (ts.isVariableDeclaration(parent) && parent.initializer === node) {
			if (ts.isObjectBindingPattern(parent.name)) return this.readPattern(parent.name, kind);
			if (this.hostType(this.checker.getTypeAtLocation(parent.name)) === kind) return;
		}
		if (ts.isExpressionStatement(parent) || ts.isPrefixUnaryExpression(parent) || ts.isTypeOfExpression(parent)) return;
		if ((ts.isIfStatement(parent) && parent.expression === node) || (ts.isConditionalExpression(parent) && parent.condition === node)) return;
		if (ts.isBinaryExpression(parent)) {
			const operator = parent.operatorToken.kind;
			if (operator === SyntaxKind.EqualsEqualsEqualsToken || operator === SyntaxKind.ExclamationEqualsEqualsToken || operator === SyntaxKind.EqualsEqualsToken || operator === SyntaxKind.ExclamationEqualsToken) return;
			if (operator === SyntaxKind.EqualsToken && this.hostType(this.checker.getTypeAtLocation(parent.left)) === kind) return;
		}
		if (ts.isCallExpression(parent) && parent.expression !== node) {
			const index = parent.arguments.indexOf(node);
			const declaration = this.checker.getResolvedSignature(parent).declaration;
			const file = declaration && [...this.files.values()].some((item) => item.path === declaration.path);
			if (file && this.hostType(this.checker.getContextualTypeForArgumentAtIndex(parent, index)) === kind) return;
		}
		throw new Unclear(`${this.where(node)}: ${node.getText().slice(0, 40)} is passed on`);
	}

	// ---- lazy start -------------------------------------------------------------------------------------------------

	isFactory(node) {
		return node === this.factory();
	}

	factory() {
		if (this.factoryNode !== undefined) return this.factoryNode ?? undefined;
		const file = this.files.get(this.entry);
		let found = null;
		const named = (name) => {
			for (const statement of file.statements) {
				if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
				if (ts.isVariableStatement(statement)) {
					for (const declaration of statement.declarationList.declarations) {
						if (declaration.name.text === name && declaration.initializer && ts.isFunctionLikeDeclaration(declaration.initializer)) return declaration.initializer;
					}
				}
			}
			return null;
		};
		for (const statement of file.statements) {
			if (ts.isFunctionDeclaration(statement) && statement.modifiers?.some((item) => item.kind === SyntaxKind.DefaultKeyword)) found = statement;
			if (ts.isExportAssignment(statement)) {
				found = ts.isFunctionLikeDeclaration(statement.expression) ? statement.expression : ts.isIdentifier(statement.expression) ? named(statement.expression.text) : null;
			}
		}
		this.factoryNode = found;
		return found ?? undefined;
	}

	checkFactory() {
		for (const { node, name } of this.packages) {
			if (!quietPackages.test(name) && !builtinModules.includes(name)) throw new Unclear(`${this.where(node)}: ${name} may do work when it loads`);
		}
		const factory = this.factory();
		if (!factory) throw new Unclear("no default-exported factory function");
		for (const file of this.files.values()) for (const statement of file.statements) this.checkStatement(statement, undefined);
		const api = factory.parameters[0]?.name;
		// A factory without an API can still do work at startup. It has no registration to start it later.
		if (!api) throw new Unclear(`${this.where(factory)}: factory has no extension API parameter`);
		if (!ts.isIdentifier(api)) throw new Unclear(`${this.where(api)}: destructured extension API`);
		for (const parameter of factory.parameters.slice(1)) {
			if (!ts.isIdentifier(parameter.name)) throw new Unclear(`${this.where(parameter)}: destructured factory parameter`);
			if (parameter.initializer) this.checkPure(parameter.initializer);
		}
		if (!factory.body) throw new Unclear("no factory body");
		if (!ts.isBlock(factory.body)) return this.checkRegistration(factory.body, api.text);
		for (const statement of factory.body.statements) this.checkStatement(statement, api.text);
	}

	checkStatement(node, api) {
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEmptyStatement(node)) return;
		if (ts.isEnumDeclaration(node) && api === undefined) return;
		if (ts.isClassDeclaration(node) && !this.classRunsCode(node)) return;
		if (ts.isExportAssignment(node)) return this.checkPure(node.expression);
		if (ts.isVariableStatement(node)) {
			for (const { initializer } of node.declarationList.declarations) if (initializer) this.checkPure(initializer);
			return;
		}
		if (api !== undefined && ts.isReturnStatement(node) && !node.expression) return;
		if (api !== undefined && ts.isExpressionStatement(node)) return this.checkRegistration(node.expression, api);
		throw new Unclear(`${this.where(node)}: runs when the plugin loads`);
	}

	classRunsCode(node) {
		const decorated = (item) => item.modifiers?.some((modifier) => modifier.kind === SyntaxKind.Decorator);
		if (decorated(node)) return true;
		for (const clause of node.heritageClauses ?? []) {
			if (clause.token !== SyntaxKind.ExtendsKeyword) continue;
			for (const { expression } of clause.types) {
				if (!ts.isIdentifier(expression) && !ts.isPropertyAccessExpression(expression)) return true;
			}
		}
		return node.members.some((member) => {
			if (decorated(member) || ts.isClassStaticBlockDeclaration(member) || (member.name && ts.isComputedPropertyName(member.name))) return true;
			return ts.isPropertyDeclaration(member) && member.initializer && member.modifiers?.some((item) => item.kind === SyntaxKind.StaticKeyword);
		});
	}

	/** Whether a name stands for something of the plugin's own, so that a well-known name does not say what it does. */
	isOwn(node) {
		while (ts.isPropertyAccessExpression(node)) node = node.expression;
		if (!ts.isIdentifier(node)) return false;
		const file = node.getSourceFile();
		this.ownNames ??= new Map();
		let names = this.ownNames.get(file);
		if (!names) {
			names = new Set();
			walk(file, (item) => {
				if (ts.isImportDeclaration(item)) {
					if (!item.moduleSpecifier.text.startsWith(".")) return false;
				} else if ((ts.isFunctionDeclaration(item) || ts.isClassDeclaration(item) || ts.isVariableDeclaration(item) || ts.isParameterDeclaration(item) || ts.isBindingElement(item) || ts.isImportSpecifier(item) || ts.isImportClause(item)) && item.name && ts.isIdentifier(item.name)) {
					names.add(item.name.text);
				}
				return true;
			});
			this.ownNames.set(file, names);
		}
		return names.has(node.text);
	}

	checkRegistration(node, api) {
		if (ts.isVoidExpression(node)) return this.checkRegistration(node.expression, api);
		if (ts.isCallExpression(node)) {
			const callee = node.expression.getText().replace(/\s+/g, "");
			const [object, member, method] = callee.split(".");
			if (object === api && ((method === undefined && registrations.has(member)) || (member === "events" && method === "on"))) {
				for (const argument of node.arguments) this.checkPure(argument);
				return;
			}
		}
		throw new Unclear(`${this.where(node)}: ${node.getText().split("\n")[0].slice(0, 50)} runs when the plugin loads`);
	}

	checkPure(node) {
		const fail = () => {
			throw new Unclear(`${this.where(node)}: ${node.getText().split("\n")[0].slice(0, 50)} is computed when the plugin loads`);
		};
		if (ts.isFunctionLikeDeclaration(node) || ts.isLiteralExpression(node) || ts.isTypeNode(node)) return;
		if ([SyntaxKind.TrueKeyword, SyntaxKind.FalseKeyword, SyntaxKind.NullKeyword].includes(node.kind)) return;
		if (ts.isIdentifier(node)) {
			// Values that can differ between the build and a run.
			if (["process", "globalThis", "Date", "performance"].includes(node.text)) fail();
			return;
		}
		if (ts.isPropertyAccessExpression(node)) return this.checkPure(node.expression);
		if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return this.checkPure(node.expression);
		if (ts.isPrefixUnaryExpression(node) && node.operator !== SyntaxKind.PlusPlusToken && node.operator !== SyntaxKind.MinusMinusToken) return this.checkPure(node.operand);
		if (ts.isBinaryExpression(node) && !(node.operatorToken.kind >= SyntaxKind.FirstAssignment && node.operatorToken.kind <= SyntaxKind.LastAssignment)) {
			this.checkPure(node.left);
			return this.checkPure(node.right);
		}
		if (ts.isConditionalExpression(node)) return [node.condition, node.whenTrue, node.whenFalse].forEach((part) => this.checkPure(part));
		if (ts.isElementAccessExpression(node)) return [node.expression, node.argumentExpression].forEach((part) => this.checkPure(part));
		if (ts.isTemplateExpression(node)) return node.templateSpans.forEach((span) => this.checkPure(span.expression));
		if (ts.isArrayLiteralExpression(node)) return node.elements.forEach((item) => this.checkPure(ts.isSpreadElement(item) ? item.expression : item));
		if (ts.isObjectLiteralExpression(node)) {
			for (const property of node.properties) {
				if (property.name && ts.isComputedPropertyName(property.name)) this.checkPure(property.name.expression);
				if (ts.isPropertyAssignment(property)) this.checkPure(property.initializer);
				else if (ts.isSpreadAssignment(property)) this.checkPure(property.expression);
			}
			return;
		}
		if (ts.isNewExpression(node) && pureClasses.has(node.expression.getText())) return node.arguments?.forEach((argument) => this.checkPure(argument));
		if (ts.isCallExpression(node)) {
			const callee = node.expression.getText();
			if (pureCallees.test(callee) && !this.isOwn(node.expression)) return node.arguments.forEach((argument) => this.checkPure(argument));
			if (ts.isPropertyAccessExpression(node.expression) && pureMethods.has(node.expression.name.text)) {
				this.checkPure(node.expression.expression);
				return node.arguments.forEach((argument) => {
					// This function runs now, unlike a handler.
					if (!ts.isFunctionLikeDeclaration(argument)) return this.checkPure(argument);
					if (!ts.isArrowFunction(argument) || ts.isBlock(argument.body)) fail();
					this.checkPure(argument.body);
				});
			}
		}
		fail();
	}
}
