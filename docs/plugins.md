# Plugins (Pi extensions) in pi-scriptc

Pi calls its plugins *extensions*: a module whose default export is a factory `(pi: ExtensionAPI) => void`
that registers tools, event handlers, commands and so on. pi-scriptc supports them in two ways and keeps the two
labelled separately in every report, as the plan (section 9) requires.

| Level | What runs | Engine | Where the factory runs |
| --- | --- | --- | --- |
| E0 | no extensions; discovery is never run | none | — |
| E1/E2 static | extensions listed in `extensions/static.json`, compiled into the executable | none (native code) | native process |
| E3 dynamic (hybrid) | any extension path given at run time (`-e path.ts`, settings, packages) | Node, in a separate *extension host* process | `pi-ext-host` (Node) |

Both kinds end up as the **original** `Extension` objects that Pi's original `ExtensionRunner` consumes. Static
extensions are loaded with Pi's own `loadExtensionFromFactory`; dynamic ones are loaded by Pi's own `loadExtensions`
(jiti, virtual modules) inside the host, and the native process receives a proxy `Extension` per host extension.
Handler order, `tool_call` blocking, `tool_result` patching and tool wrapping are therefore decided by the original
runner in the native process for both kinds.

## Dynamic extension host protocol (`pi-ext-host/1`)

Code: `src/ext-host/host.ts` (Node side, bundled by `node scripts/build-ext-host.mjs` to `dist/pi-ext-host.mjs`),
`src/plugins/dynamic-host-client.ts` (native side, compiled by scriptc), `src/plugins/ext-host-protocol.ts` (wire types
shared by both). Test: `node --test test/ext-host.test.mjs`.

### Using it from the native process

```ts
const host = await startDynamicExtensionHost({ nodePath, hostScript, cwd, paths, eventBus });
// host.errors: load failures ({ path, error }, same text as in-process loading); host.unsupported: per extension,
// registrations that do not cross the boundary.
const runner = new ExtensionRunner([...staticExtensions, ...host.extensions], runtime, cwd, sessionManager, modelRegistry);
host.attachRuntime(runtime); // flag defaults, provider and MCP-server registrations made while loading
runner.bindCore(actions, contextActions);
// ... session runs; the runner treats proxy and static extensions alike ...
await host.dispose(); // `shutdown`, then EOF, then SIGKILL if the host does not exit in time
```

Reverse actions go to `options.onAction(name, args, ctx)` when given, otherwise to `runDefaultAction()`, which calls
the attached runtime for `pi.*` actions (exactly what in-process extensions reach after `bindCore()`) and the ctx of
the issuing call for `ctx.*` actions (falling back to `runtime.createContext()` once the call has finished). The
default context snapshot is `buildCtxSnapshot(ctx, runtime)`; `options.getCtxSnapshot` replaces it.

### Bundle

`scripts/build-ext-host.mjs` bundles the host the way Pi's own Node bundle does (`PI_BUNDLED_NODE=true`), so the
original loader takes its embedded-modules path: extensions import `@earendil-works/*`, `@mariozechner/*` and
`typebox` from `virtual-modules.ts` inside the bundle, and jiti comes from `jiti/static`. Unlike Pi's bundle, jiti
(and its Babel transform) is bundled in, so the output file is self-contained (about 15 MiB): nothing has to sit next
to it and it can be copied anywhere. Only Node built-ins and the optional accelerators that Pi also leaves external
(`@silvia-odwyer/photon-node`, `bufferutil`, `utf-8-validate`, `kerberos`, `supports-color`) are not inside;
their callers treat them as absent. Extensions' own npm dependencies resolve from the extension's directory, as in
Pi. The host needs Node 22 or later.

### Transport

The native process spawns `node <host.mjs>` with stdin/stdout/stderr pipes. One JSON object per line (LF). The host
writes only protocol lines to stdout: before any extension code runs it redirects `process.stdout.write` (and with it
`console.log`) to stderr. Bytes that still reach fd 1 (a child process with inherited stdio) are not JSON objects;
the client reports them through `onStderr` as `(stdout) ...` lines instead of failing. Both sides may send requests;
every request has a unique `id` (`n<k>` from native, `h<k>` from the host) and gets exactly one `result` or `error`
(`{"message","stack"?}`). Notifications have a `notify` field and no reply. The host exits 0 on `shutdown` or on
stdin EOF (native process gone), aborting the signals of calls still running; it exits even if extensions keep
timers or watchers alive.

```text
native -> host   {"id":"n1","method":"load","params":{"protocol":"pi-ext-host/1","cwd":"/w","paths":["/w/ext.ts"],"flags":{},"bridgeEventBus":true}}
host -> native   {"notify":"bus_subscribe","channel":"x"}                       (0..n, pi.events.on during load)
host -> native   {"id":"n1","result":{"protocol":"pi-ext-host/1","extensions":[ExtensionDescriptor...],"errors":[{"path","error"}]}}

native -> host   {"id":"n2","method":"handler","params":{"ext":0,"handler":3,"event":"tool_call","payload":{...},"ctx":CtxSnapshot,"signal"?:{"aborted":false},"eventSignal"?:{"aborted":false}}}
host -> native   {"id":"n2","result":{"value":<JSON handler result or null>,"event"?:<event after in-place mutation>}}

native -> host   {"id":"n3","method":"tool","params":{"ext":0,"name":"hello","toolCallId":"c1","params":{...},"ctx":CtxSnapshot,"signal"?:{"aborted":false}}}
host -> native   {"notify":"tool_update","id":"n3","partial":{...}}            (0..n times, onUpdate)
host -> native   {"id":"n3","result":{"content":[...],"details":...}}

native -> host   {"id":"n4","method":"command","params":{"ext":0,"name":"todos","args":"","ctx":CtxSnapshot}}
native -> host   {"id":"n5","method":"completions","params":{"ext":0,"name":"todos","prefix":"a"}}

native -> host   {"notify":"cancel","id":"n3"}                                  (aborts that call's signals)
host -> native   {"id":"h1","method":"action","params":{"name":"sendMessage","args":[...],"call"?:"n2"}}
native -> host   {"id":"h1","result":...}
host -> native   {"notify":"extensions_changed","extensions":[ExtensionDescriptor...]}  (registrations after load)
host -> native   {"notify":"error","error":ExtensionError}                       (pi.events handler threw)
both directions  {"notify":"bus_emit","channel":"x","data":...}                (pi.events bridge)
native -> host   {"id":"n9","method":"shutdown"}  -> host answers null, then exits 0
```

A `load` with another protocol version is refused with an error. Requests other than `load` are only valid after
the `load` result.

**ExtensionDescriptor** is the JSON-safe part of an `Extension`: `ext` (host index used in requests), `path`,
`resolvedPath`, `sourceInfo`, `handlers` (`[{event, ids}]`, host-side handler ids in registration order), `tools`
(name, label, description, parameters, promptSnippet, promptGuidelines, executionMode, exposure, namespace,
annotations, defaultActive, outputSchema, renderShell, constrainedSampling), `commands` (name, description,
hasCompletions), `flags` (name, description, type, default), `providers` and `mcpServers` registered while loading,
and `unsupported` (diagnostic strings). Functions never cross the boundary: the native proxy calls back by
`(ext, handler id)`, `(ext, tool name)` or `(ext, command name)`. Handler ids are stable, so a handler that
unsubscribes, or one added with `pi.on` inside another handler, does not shift the others.

**Registrations after load.** After every request the host compares each extension's descriptor with the last one
it sent and sends `extensions_changed` for those that differ, before the request's result; `pi.registerTool` also
does this at once and then sends the `refreshTools` action, as `runtime.refreshTools()` does in-process. The client
updates the proxy `Extension`'s maps in place (the runner holds those objects), reusing unchanged handler, tool and
command proxies.

**In-place event mutation.** Some handlers communicate by mutating the event (`event.input` in `tool_call`,
`event.messages` in `context`, `event.headers` in `before_provider_headers`). The host compares the event's JSON
before and after the handler and returns the mutated event when it changed; the client writes the changes back into
the native event, replacing the contents of changed objects and arrays rather than the objects themselves (so
`event.input` stays the arguments object the agent holds) and keeping unchanged array elements (the runner compares
`context` messages by identity).

**CtxSnapshot** carries the synchronous values a handler, tool or command may read: `cwd`, `mode`, `hasUI`, `model`,
`scopedModels`, `thinkingLevel`, `isIdle`, `isProjectTrusted`, `hasPendingMessages`, `contextUsage`, `systemPrompt`,
`sessionName`, `activeTools`, `allTools` (ToolInfo without functions), `commands`, `settings`, `flags` (the runtime's
flag values, so CLI flags set with `runner.setFlagValue()` reach `pi.getFlag()`), and `session`. Every field is a
delta: the client sends a field only when its JSON differs from what it last sent, and the host merges. `session` is
an incremental mirror of the session (`id`, `file`, `dir`, `cwd`, `leafId`, `from`, `entries`, and `header` when
`from` is 0 for a new or replaced session); the host rebuilds a read-only `SessionManager.inMemory()` from it and moves
its leaf to `leafId`, so `ctx.sessionManager.getEntries()`, `getBranch()`, `getLeafEntry()`, `getLabel()`,
`getTree()`, `buildSessionContext()` and the rest of `ReadonlySessionManager` work in the host. The snapshot is built
from the ctx the runner passes to the handler, so per-call overrides (such as `getSystemPrompt()` in
`before_agent_start`) are what the host sees.

**Signals.** A handler's `ctx.signal` (the agent's signal) and an AbortSignal inside the event (`event.signal` in
`session_before_compact`, `session_before_tree`) become host-side AbortControllers; a tool's `signal` likewise.
When a native signal aborts the client sends `cancel` for that call id, which aborts all of the call's host-side
signals.

### What crosses the boundary

| Surface | Dynamic host |
| --- | --- |
| `pi.on` (all events), handler results, `tool_call` blocking, `tool_result` patching, in-place event edits | yes |
| `pi.registerTool` (incl. after load), `execute` with signal/onUpdate/ctx, thrown errors | yes |
| `pi.registerCommand` (handler, `getArgumentCompletions`), `pi.registerFlag`, `pi.getFlag` | yes |
| `pi.sendMessage`, `sendUserMessage`, `appendEntry`, `appendUsage`, `setSessionName`, `setLabel`, `setActiveTools`, `setModel` (awaited), `setThinkingLevel` | yes, as `action` |
| `pi.getActiveTools`, `getAllTools`, `getSessionName`, `getThinkingLevel`, `getCommands`, `getSettings` | yes, from the snapshot (updated locally by the matching setters) |
| `pi.exec` | runs in the host |
| `pi.events` | bridged when `eventBus` is given (host emit -> native bus; native emits on channels a host extension listens to -> host bus) |
| `pi.registerProvider(name, config)` | yes, config without function-valued fields (`streamSimple`, `oauth`, `refreshModels` are dropped and reported) |
| `pi.registerMcpServer` / `unregisterMcpServer` | yes |
| `ctx.cwd`, `mode`, `hasUI`, `model`, `scopedModels`, `thinkingLevel`, `isIdle()`, `isProjectTrusted()`, `hasPendingMessages()`, `getContextUsage()`, `getSystemPrompt()`, `sessionManager` (read-only mirror), `signal` | yes, from the snapshot |
| `ctx.abort()`, `shutdown()`, `compact()` (without callbacks) | yes, as `action` on the issuing ctx |
| `ctx.ui.select`, `confirm`, `input`, `editor` | yes, awaited round trip to the native UI (print mode answers `undefined`/`false` as in-process) |
| `ctx.ui.notify`, `setStatus`, `setWorkingMessage`, `setWorkingVisible`, `setWorkingIndicator`, `setHiddenThinkingLabel`, `setWidget` (string lines), `setTitle`, `setEditorText`, `pasteToEditor`, `setToolsExpanded` | yes, as `action` |
| `ctx.executeTool(name, args)` in tools | yes (nested `onUpdate`/`signal` options are not forwarded; the call's signal applies) |
| command ctx: `waitForIdle`, `newSession`, `fork`, `navigateTree`, `switchSession`, `reload` | yes, without `setup`/`withSession` callbacks (those throw) |
| `ctx.modelRegistry` | `complete`, `getApiKeyAndHeaders`, `getApiKeyForProvider` as actions; `find` only for the current/scoped models; the rest returns empty |

Not carried over (reported in `unsupported` at load, or once on stderr when called): TUI components and renderers
(`ctx.ui.custom` resolves `undefined`, `setWidget`/`setFooter`/`setHeader` with factories, `setEditorComponent`,
`addAutocompleteProvider`, `onTerminalInput`, `registerMessageRenderer`, `registerEntryRenderer`,
`registerToolRenderer`, tool `renderCall`/`renderResult`, `registerMarkdownTransformer`), `ctx.ui.getEditorText()`
(returns `""`), theme changes (`ctx.ui.theme` is Pi's global theme proxy, as in print mode), keyboard shortcuts,
synchronous tool hooks (`prepareArguments`, `prepareLoadout`, `reachesTools`), `registerProvider` with a native
`Provider` object or a custom `streamSimple`, `registerVirtualModel`, `registerPendingNamespace`, `ctx.tools` in tools
(empty), `user_bash` results with custom `operations`, and object identity across the boundary (every value is a
JSON copy, so `===` and `WeakMap` keys do not survive a crossing). A `ctx.reload()` issued by a dynamic
extension's command makes the native process reload extensions, which replaces the host that is running that very
command (the command's promise rejects when the old host goes away).
