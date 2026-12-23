// scriptc 0.5.2 miscompilation: a union normally picks its member by `type` when a value is converted to it at run
// time. If two members share one `type`, scriptc compares fields for the whole union instead, with the members that
// have the most fields first. A field declared `any` also matches when it is missing, so the "start" object below is
// taken for an "update", and `case "start"` ends the process.
//   scriptc build test/scriptc-repros/union-shared-discriminant.ts -o /tmp/repro && /tmp/repro
// Node prints `update a 1` and `start a {"path":"x"}`; native prints the first line, then "scriptc: a narrowed value
// does not have the type its narrowing proved", and aborts. With one "retry" member both runtimes print both lines.
// Found in Pi's AgentSessionEvent, where it ended the native terminal on every tool call (patch 0071).
type Event =
	| { type: "start"; id: string; args: any }
	| { type: "update"; id: string; args: any; partial: any }
	| { type: "retry"; source: "branch" }
	| { type: "retry"; source: "compaction"; reason: string };
const listener = (event: Event): void => {
	switch (event.type) {
		case "start":
			console.log("start", event.id, JSON.stringify(event.args));
			break;
		case "update":
			console.log("update", event.id, JSON.stringify(event.partial));
			break;
		case "retry":
			console.log("retry", event.source);
			break;
	}
};
const untyped: any = listener;
untyped({ type: "update", id: "a", args: {}, partial: 1 });
untyped({ type: "start", id: "a", args: { path: "x" } });
