// expect: diverges storing an array in a member of another layout copies it natively (SC6001), so an in-place edit through the member does not reach the original
// C06b: Pi's extension runner builds `{ type: "context", messages: visible }` from a filter() result and reads in-place
// handler edits back through `visible`. Natively the literal converts the array to the member's layout, which builds a
// new array (scriptc warns SC6001 at the site, but the warning is one of hundreds hidden by default), so the edit made
// through the event is lost. Patch 0022 makes the runner read edits back from the event.
type Part = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Message =
	| { role: "user"; content: string | Part[]; timestamp: number }
	| { role: "assistant"; content: Part[]; model: string; timestamp: number }
	| { role: "system"; content: string; timestamp: number };
interface ContextEvent {
	type: "context";
	messages: Message[];
}
type Handler = (...args: unknown[]) => void;

const current: Message[] = [
	{ role: "system", content: "sys", timestamp: 0 },
	{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
];
const visible = current.filter((message) => message.role !== "system");
const event: ContextEvent = { type: "context", messages: visible };
const handler: Handler = (...args: unknown[]) => {
	const target = args[0] as { messages: unknown[] };
	target.messages.push({ role: "user", content: [{ type: "text", text: "added" }], timestamp: 2 });
};
handler(event);
console.log(JSON.stringify({ sameArray: event.messages === visible, eventLength: event.messages.length, localLength: visible.length }));

// A plain array literal has the member's layout already: no copy.
const plain: Message[] = [{ role: "user", content: "x", timestamp: 3 }];
const second: ContextEvent = { type: "context", messages: plain };
console.log(JSON.stringify({ plainSameArray: second.messages === plain }));
