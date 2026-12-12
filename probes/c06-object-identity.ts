// expect: identical
// C06 object identity: ===, alias mutation, WeakMap lookup, Map/Set object keys, copies vs aliases.
function canon(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map((x) => canon(x)).join(",")}]`;
	if (v !== null && typeof v === "object") {
		const rec = v as Record<string, unknown>;
		const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(rec[k])}`).join(",")}}`;
	}
	if (v === undefined) return '"<undefined>"';
	return JSON.stringify(v);
}
function emit(step: string, data: unknown): void {
	console.log(`{"step":${JSON.stringify(step)},"data":${canon(data)}}`);
}

interface Msg { role: string; content: string[]; meta?: { seen: number } }
class Session {
	readonly messages: Msg[] = [];
	add(m: Msg): Msg {
		this.messages.push(m);
		return m;
	}
}

function main(): void {
	// aliases see each other's mutations; copies do not
	const m: Msg = { role: "user", content: ["a"] };
	const alias = m;
	const shallow = { ...m };
	const deep = structuredClone(m);
	alias.content.push("b");
	alias.role = "assistant";
	emit("alias", {
		same: alias === m,
		mRole: m.role,
		shallowRole: shallow.role,
		shallowSharesArray: shallow.content === m.content,
		shallowContent: shallow.content,
		deepContent: deep.content,
		deepSame: deep === m,
	});

	// identity survives storage in containers
	const s = new Session();
	const returned = s.add(m);
	const arr = [m, shallow];
	emit("containers", {
		returnedSame: returned === m,
		storedSame: s.messages[0] === m,
		indexOfAlias: arr.indexOf(alias),
		indexOfDeep: arr.indexOf(deep),
		includesShallow: arr.includes(shallow),
		findSame: arr.find((x) => x === shallow) === shallow,
	});

	// WeakMap / WeakSet / Map keyed by object identity, not shape
	const wm = new WeakMap<object, string>();
	wm.set(m, "orig");
	const twin: Msg = { role: "assistant", content: ["a", "b"] };
	const fnKey = (): void => {};
	wm.set(fnKey, "fn");
	const ws = new WeakSet<object>();
	ws.add(m);
	const map = new Map<object, number>();
	map.set(m, 1);
	map.set(twin, 2);
	map.set(alias, 3);
	emit("weak", {
		byAlias: wm.get(alias) ?? "miss",
		byTwin: wm.get(twin) ?? "miss",
		byClone: wm.get(deep) ?? "miss",
		byFn: wm.get(fnKey) ?? "miss",
		hasAfterDelete: wm.delete(m) && wm.has(alias),
		wsHas: [ws.has(alias), ws.has(twin)],
		mapSize: map.size,
		mapByAlias: map.get(m) ?? -1,
	});

	// mutation through a function parameter and through an optional nested object
	function touch(x: Msg): void {
		x.meta = x.meta ?? { seen: 0 };
		x.meta.seen++;
	}
	touch(m);
	touch(alias);
	const metaRef = m.meta;
	touch(m);
	emit("param-mutation", { seen: m.meta?.seen ?? -1, metaStable: metaRef === m.meta });

	// replacing vs mutating array elements
	const list: Msg[] = [{ role: "a", content: [] }, { role: "b", content: [] }];
	const first = list[0];
	list[0] = { ...first, role: "a2" };
	first.content.push("kept");
	emit("replace", { firstRole: first.role, listRole: list[0].role, sharedContent: list[0].content === first.content, content: list[0].content });

	// Object.is and equality corner cases
	const nan = Number.NaN;
	const negZero = -0;
	const o1: object = {};
	const o2: object = {};
	emit("equality", {
		nanEq: nan === nan,
		nanIs: Object.is(nan, nan),
		zeroEq: negZero === 0,
		zeroIs: Object.is(negZero, 0),
		emptyObj: o1 === o2,
		strings: "ab" === ["a", "b"].join(""),
		set: new Set([nan, nan, 0, negZero]).size,
	});

	// frozen objects reject writes in strict (module) code
	const frozen = Object.freeze({ k: 1 });
	let frozenWrite = "none";
	try {
		(frozen as { k: number }).k = 2;
		frozenWrite = "no-throw";
	} catch (e) {
		frozenWrite = e instanceof TypeError ? "TypeError" : "other";
	}
	emit("frozen", { frozenWrite, k: frozen.k, isFrozen: Object.isFrozen(frozen) });
}

main();
