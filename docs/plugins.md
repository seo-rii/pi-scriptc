# Plugins (Pi extensions) in pi-scriptc

Pi calls its plugins *extensions*. Each extension is a module whose default export is a factory
`(pi: ExtensionAPI) => void` that registers tools, event handlers and commands. You can compile extensions
into the native worker, compile them [separately](native-plugins.md) or load them from source at runtime.

| Level | What runs | Engine | Where the factory runs |
| --- | --- | --- | --- |
| E0 | no extensions or discovery | none | — |
| E1/E2 static | extensions selected with `bundle` or listed in `extensions/static.json`, compiled into the executable | none (native code) | native process |
| E3 dynamic (hybrid) | any extension path given at run time (`-e path.ts`, settings, packages) | Node, in a separate *extension host* process | `pi-ext-host` (Node) |
| Native plugin | a directory from `plugin build`, given at run time in the same ways | none (native code) | the plugin's own process, which speaks the same protocol |

Pi's loader creates `Extension` objects for the same `ExtensionRunner` in all modes. Static extensions use
`loadExtensionFromFactory`. For dynamic extensions the native process runs `loadExtensions` or
`loadExtensionsCached` in factory mode and delegates the module import to the Node host. Pi controls handler
order, `tool_call` blocking, `tool_result` patching, tool wrapping, flags, the provider queue and `/reload`.

## Build a worker with your extensions

Use a pi-scriptc checkout with the [build dependencies](../README.md#build) installed. To build a native
worker with just the word counter and the protected-paths guard, run the following in the checkout.

```sh
npm run bundle -- word-count protected-paths
out/bundle/pi-native --help
```

A worker built from this checkout also exposes the same builder through `bundle`. For example, to
combine a local file with a directory, preview the selection and then build with the same inputs.

```sh
out/native/pi-native bundle ./my-extension.ts -e guard=./my-guard --dry-run
out/native/pi-native bundle ./my-extension.ts -e guard=./my-guard --out out/team
out/team/pi-native --help
```

The builder needs Node, the source checkout, its dependencies and the native toolchain. A normal
`out/native` or `out/bundle` worker finds the checkout relative to its executable. If you moved the worker,
set `PI_SCRIPTC_ROOT` to the checkout's absolute path or use `npm run bundle` there. The subcommand
uses `PI_SCRIPTC_NODE` when set, then the pinned Node, then `node` on PATH. It never downloads plugins.

### Pick the inputs

| Input | Meaning |
| --- | --- |
| `word-count` | A stock name from `npm run bundle -- --list`. Prefix a local path with `./` to avoid a name collision. |
| `./myTool.ts` | A local module with a default extension factory. The inferred name is `my-tool`. |
| `./team/` | The directory's `package.json` can declare `"pi": { "extensions": ["./a.ts", "./b.ts"] }`. Otherwise the builder uses `index.ts` or `index.js`. |
| `~/.pi/agent/extensions` | Preview a whole extensions directory with `--dry-run` before building it. |
| `guard=./team/check.ts` | Assign a name explicitly. An alias must resolve to one entry point. |

Mix positional inputs with repeatable `-e` or `--extension` options in registration order. Paths are
relative to the caller. Manifest paths are relative to the declaring package. Names start with a
lowercase ASCII letter or digit and may also contain hyphens. The names `all` and `none` are reserved.
Duplicate names and duplicate files are errors. Use an alias for filenames that cannot supply a valid name.

If a package has no `pi` field or index, the builder also checks its `extensions/` folder. A folder named
`extensions` or listed in `pi.extensions` without its own entry points is scanned one level deep, in name order.
It includes direct modules and child directories with an index or explicit entries. Dot-prefixed entries,
`node_modules` and type declarations are skipped. Manifest entries must be literal paths. Patterns, exclusions
and ignore files are not applied. Pass individual files to limit what gets compiled.

The builder accepts TypeScript and JavaScript files (`.ts`, `.js`, `.mts`, `.mjs`). If a JavaScript entry
has a neighboring TypeScript source of the same name, select the source explicitly. Only include code
you trust. Static imports evaluate module-level code when the worker starts, even if the factory is disabled.
Keep relative imports inside the extension folder or its package. Install third-party dependencies first.
The native path requires code supported by scriptc and the native Pi profile. It does not fall back
to dynamic loading when compilation fails. A Node preview does not guarantee native compatibility.

### Build and run

- `--dry-run` resolves the entries and prints their names and paths without loading the modules or compiling.
- `-o DIR` or `--out DIR` chooses the distribution directory. The default is `out/bundle` in the checkout.
  Use an empty or new directory. Rebuilding can replace an unchanged bundle after a successful build.
  Keep edits and unrelated files elsewhere. The builder checks the output against `bundle.json` before replacement.
- `--node-only` builds a quick `pi-worker.mjs` preview. Choose a separate output directory to keep both builds.
- The native distribution contains `pi-native` (`pi-native.exe` on Windows), `pi-package/`, any required ICU data
  and `bundle.json`. Copy them together. The build uses a private entry point and leaves `extensions/static.json`
  and the regular worker output untouched. Run `node scripts/stage.mjs` again after changing Pi patches or overlays.

The custom build enables the selected factories by default. The regular `scripts/build-worker.mjs` build
keeps the stock factories disabled by default. Use `--static-extensions none` to turn off all compiled factories,
or pass a comma-separated list to choose a subset. `--no-extensions` suppresses discovery and the automatic
selection. An explicit `--static-extensions` still applies. For example, to use only the compiled extensions
with your configured model, run the following.

```sh
out/bundle/pi-native --no-extensions --static-extensions all -p "Count the words in this sentence."
```

Use `--run-manifest run.json` to inspect the active extension names. The worker accepts a compatible
[native plugin](native-plugins.md) through `-e` without Node. A source extension requires Node and a separately
built host via `PI_SCRIPTC_EXT_HOST`. Bundle outputs omit that host. The manifest's `extensions.dynamic` lists
explicit paths. Its `dynamicHost` describes the routes selected during discovery, including automatic discoveries,
fallbacks and lazy registrations. It reads `native-plugin`, `node-sidecar`, `mixed` or `null` when there is no route.

### Interactive sessions and OAuth

Run `out/bundle/pi-native` to open the native terminal with your compiled extensions. To choose an
existing conversation first, run `out/bundle/pi-native --resume`. Both work without a Node installation
when you use API keys and only compiled extensions. To skip discovery while keeping compiled factories,
use `--no-extensions --static-extensions all`.

For OAuth, use `--node-tui`. Both stock and custom builds include the upstream CLI under `pi-package/dist/`.
That CLI uses the same extension selection and loads dynamic extensions in its own process. Its manifest
shows `runtime` as `node-cli` and reports explicit dynamic extensions as `in-process`. Set `PI_SCRIPTC_NODE`
to choose a Node executable (22.19 or later).

## Dynamic extension host protocol (`pi-ext-host/1`)

Code:

- `overlays/pi/packages/coding-agent/src/core/extensions/jiti-loader.ts` and `jiti-static-loader.ts`: the native
  build's replacements for the loader's two jiti entry points. Both re-export `createJiti` from
  `src/pi-scriptc/ext-sidecar.ts`.
- `overlays/pi/packages/coding-agent/src/pi-scriptc/ext-sidecar.ts`: the native side (compiled by scriptc).
- `overlays/pi/packages/coding-agent/src/pi-scriptc/ext-host-protocol.ts`: wire types shared by both sides.
- `patches/pi/0013-coding-agent-loader-importer-type.patch`: types `loader.ts` against a minimal importer
  (`createJiti(id, options).import(path, { default: true })`) instead of `typeof import("jiti").createJiti`. Real
  jiti's `createJiti` satisfies the type unchanged, so the Node build behaves exactly as before.
- `src/ext-host/core.ts`: the host side of the protocol, shared with [native plugins](native-plugins.md#how-it-works).
- `src/ext-host/host.ts`: the Node host, bundled by `node scripts/build-ext-host.mjs` to `dist/pi-ext-host.mjs`.

Test: `node --test test/ext-host.test.mjs` (needs a staged tree: `node scripts/stage.mjs`).

### How the native process uses it

Nothing calls the sidecar directly. Pi's loader does what it always does:

```ts
const createJiti = await getCreateJiti();               // overlay: ext-sidecar.ts's createJiti
const factory = await createJiti(import.meta.url, opts).import(path, { default: true });
// ... loader checks typeof factory === "function", creates the Extension and its `pi`, runs factory(pi) ...
```

`import(path)` starts the host on the first dynamic import. Workers with no dynamic extensions never start it.
All dynamic extensions and RPC turns in the same worker share one Node process.
It runs `$PI_SCRIPTC_NODE` (default `node` on `PATH`) with `$PI_SCRIPTC_EXT_HOST` (default
`<directory of process.execPath>/pi-ext-host.mjs`). The host loads that one path with Pi's original `loadExtensions`
(real jiti and virtual modules, with its own `ExtensionRuntime` per import) and runs the factory there.

An ordinary `-e` factory runs before the first model request. Pi needs its tool schemas and hooks at that point.
For example, [word-count](../extensions/static/word-count.ts) always changes the system prompt, even when the
model never calls the tool. An extension can defer expensive dependencies used only by `execute` by importing
them inside that method. Use `import type` for Pi types to avoid loading the corresponding runtime package.

The worker enables Node's compile cache for the host process tree before the host file is parsed. The default
directory is `node-compile-cache` under the system temporary directory. Set `NODE_COMPILE_CACHE` to choose a
directory or `NODE_DISABLE_COMPILE_CACHE=1` to opt out. The parent environment stays unchanged. Jiti's
TypeScript transform cache is separate. Neither cache stores factory results or session state.

The import has three outcomes:

- **Error.** If importing or running the factory throws, `import()` rejects with the host's error text, so the loader
  reports `Failed to load extension: <message>` exactly as it does in-process.
- **No factory.** A module without a default-exported function resolves to `undefined`, as with jiti, and the loader
  reports "does not export a valid factory function".
- **Success.** Otherwise `import()` resolves to a native factory `(pi) => Promise<void>`.

When the loader runs that factory with the real `pi`, it mirrors what the host-side extension registered:

- `pi.registerFlag` for each flag.
- `pi.on` once per host-side handler.
- `pi.registerTool` with an `execute` that forwards to the host.
- `pi.registerCommand` with handler and argument completions.
- `pi.registerProvider` / `pi.registerMcpServer` for registrations made while loading.
- A `pi.events.on` subscription for each channel the host-side extension listens on.

The host-side extension's actions come back as reverse `action` requests:

- `pi.*` actions run on that same captured `pi`, so they reach the runtime exactly as an in-process extension's calls
  do once `bindCore()` has run.
- `ctx.*` actions run on the ctx of the call that issued them.

The host's stderr (extension console output, diagnostics) goes to the native stderr. `setExtensionSidecarStderr(fn)`
redirects it, and `shutdownExtensionSidecar()` stops the host: first a `shutdown` request, then EOF, then SIGKILL. The
host is unref'd while no request is pending, so it never keeps the native process alive.

**Reload.** Pi delivers `session_shutdown` with reason `reload` and invalidates the old runner. When the resource
loader clears its factory cache, patch 0079 lets the worker detach all plugin processes and the shared Node host
before it discovers extensions again. This also releases processes for removed packages and picks up a rebuilt
executable at the same path. A lazy plugin starts again only on demand.

Starting, resuming or forking a different session creates a new resource loader. The worker clears the factory
cache and replaces the hosts there too, after Pi accepts the transition. A cancelled switch keeps the current hosts.

An extension command can itself await `ctx.reload()`, `ctx.newSession()`, `ctx.fork()` or `ctx.switchSession()`.
Its old host receives the reply and can finish the command before shutdown. The worker allows up to two
seconds for the command to return after sending the reply. Pi's
old command context is stale after reload. Calling a cached factory twice without reloading still creates two
independent instances in the same host.

**Resolution options (patch 0014).** Upstream `loadExtensionModule` computes jiti's resolution options (aliases via
`require.resolve`, or the `virtual-modules.ts` table) before calling `createJiti`. Patch 0014 moves that code
unchanged into `core/extensions/extension-module-resolution.ts`, imported through the neutral specifier
`pi-scriptc-extension-resolution`. `tsconfig.upstream-sdk.json` and the extension host build
(`realJitiLoaders` in `scripts/build-ext-host.mjs`) resolve it to that file, so the host computes the options exactly
as Pi does. The native profile (`tsconfig.json`) maps it to `pi-scriptc/extension-resolution-sidecar.ts`, which
returns `{}`: the sidecar ignores them, and the CommonJS `require` and the whole-package virtual module table stay
out of the binary.

### Bundle

`scripts/build-ext-host.mjs` bundles the host the way Pi's own Node bundle does (`PI_BUNDLED_NODE=true`), so the
original loader takes its embedded-modules path. Extensions import `@earendil-works/*`, `@mariozechner/*` and
`typebox` from `virtual-modules.ts` inside the bundle, including the full Pi TUI API.

The staged tree has the sidecar overlays in place of `jiti-loader.ts` / `jiti-static-loader.ts`, but the host must load
extensions with the real jiti. The `realJitiLoaders` esbuild plugin therefore resolves the loader's two relative
imports to `upstream/pi/packages/coding-agent/src/core/extensions/jiti-*.ts`. At build time, esbuild routes
`jiti/static` to the same package's CommonJS entry. This keeps Babel in the bundle but delays its initialization
until jiti needs to transform code. A hit in jiti's filesystem cache can skip that work.

Only the host build turns the namespace imports in Pi's `virtual-modules.ts` into getters. Jiti reads each
entry on demand, so a TypeBox-only extension can skip initialization of the model catalog and TUI.
Current and legacy names share the same module namespace. The host also defers the session manager and theme
until an extension reads them. Inside the ESM entry point, esbuild wraps the bundle in a function to keep
Node built-ins local to the modules that use them.

The self-contained host is about 8.5 MiB. The build preserves identifier names, minifies syntax and whitespace,
and escapes non-ASCII characters in a few internal regular expressions. This lets V8 store the bundle as a
one-byte string. Extension source files are unaffected. The following modules stay outside the bundle.

- Node built-ins.
- The optional accelerators that Pi also leaves external: `@silvia-odwyer/photon-node`, `bufferutil`,
  `utf-8-validate`, `kerberos`, `supports-color`.

Extensions' own npm dependencies resolve from the extension's directory, as in Pi. The host needs Node 22.19 or later.

The test imports `lazyVirtualModules`, `realJitiLoaders` and `keepPiAiSideEffects` without starting a build.
The in-process reference uses Pi's original eager module table.

### Transport

The native process spawns `node <host.mjs>` with stdin/stdout/stderr pipes. Messages are one JSON object per line (LF).

The host writes only protocol lines to stdout: before any extension code runs, it redirects `process.stdout.write`
(and with it `console.log`) to stderr. Bytes that still reach fd 1 (a child process with inherited stdio) are not JSON
objects. The sidecar reports them as `(stdout) ...` stderr lines instead of failing.

Both sides may send requests. Every request has a unique `id` (`n<k>` from native, `h<k>` from the host) and gets
exactly one `result` or `error` (`{"message","stack"?}`). Notifications have a `notify` field and no reply.

The host exits 0 on `shutdown` or on stdin EOF (native process gone), aborting the signals of calls still running. It
exits even if extensions keep timers or watchers alive.

```text
native -> host   {"id":"n1","method":"import","params":{"protocol":"pi-ext-host/1","cwd":"/w","path":"/w/ext.ts","flags":{},"context"?:["cwd","session"]}}
host -> native   {"notify":"bus_subscribe","ext":0,"channel":"x"}             (0..n, pi.events.on during the factory)
host -> native   {"notify":"bus_emit","ext":0,"channel":"x","data":...}       (0..n, pi.events.emit)
host -> native   {"id":"n1","result":{"kind":"ok","ext":0,"extension":ExtensionDescriptor}}
                 or {"kind":"error","ext":0,"message":"<error text>"}  or {"kind":"no-factory","ext":0}

native -> host   {"id":"n2","method":"handler","params":{"ext":0,"handler":3,"event":"tool_call","payload":{...},"ctx":CtxSnapshot,"signal"?:{"aborted":false},"eventSignal"?:{"aborted":false}}}
host -> native   {"id":"n2","result":{"value":<JSON handler result or null>,"event"?:<event after in-place mutation>}}

native -> host   {"id":"n3","method":"tool","params":{"ext":0,"name":"hello","toolCallId":"c1","params":{...},"ctx":CtxSnapshot,"signal"?:{"aborted":false}}}
host -> native   {"notify":"tool_update","id":"n3","partial":{...}}            (0..n times, onUpdate)
host -> native   {"id":"n3","result":{"content":[...],"details":...}}

native -> host   {"id":"n4","method":"command","params":{"ext":0,"name":"todos","args":"","ctx":CtxSnapshot}}
native -> host   {"id":"n5","method":"completions","params":{"ext":0,"name":"todos","prefix":"a"}}
native -> host   {"id":"n6","method":"bus_deliver","params":{"ext":0,"channel":"x","data":...}}
host -> native   {"id":"n6","result":{"errors":[{"extensionPath","event","error","stack"?}]}}

native -> host   {"notify":"cancel","id":"n3"}                                  (aborts that call's signals)
host -> native   {"id":"h1","method":"action","params":{"name":"sendMessage","args":[...],"ext":0,"call"?:"n2"}}
native -> host   {"id":"h1","result":...}
host -> native   {"notify":"extensions_changed","extensions":[ExtensionDescriptor...]}  (registrations after load)
native -> host   {"id":"n9","method":"shutdown"}  -> host answers null, then exits 0
```

An `import` with another protocol version is refused with an error. `ext` is the host-side instance an import
created; every later request names it. Each `import` creates a new instance, even for a path imported before.

**Event bus.** Each host-side instance gets its own `pi.events` that is routed through the native event bus. This
makes every listener, native or host-side, see each emission exactly once, in Pi's order:

- **Emits.** A host-side `emit` becomes `bus_emit`, which the sidecar replays as `pi.events.emit` on the native bus.
- **Listeners.** A host-side `on(channel)` becomes `bus_subscribe`. The sidecar then subscribes on the native bus and
  forwards each emission with `bus_deliver`.
- **Errors.** Errors from host-side listeners come back in the `bus_deliver` result, and the native listener rethrows
  the first one. Pi's event-bus wrapper then reports it as for an in-process listener.
- **During the factory.** Bus traffic sent while the factory runs (before the native factory has a `pi`) is buffered
  and replayed when the native factory binds.

**ExtensionDescriptor** is the JSON-safe part of an `Extension`: `ext` (host index used in requests), `path`,
`resolvedPath`, `sourceInfo`, `handlers` (`[{event, ids}]`, host-side handler ids in registration order), `tools`
(name, label, description, parameters, promptSnippet, promptGuidelines, executionMode, exposure, namespace,
annotations, defaultActive, outputSchema, renderShell, constrainedSampling), `commands` (name, description,
hasCompletions), `flags` (name, description, type, default), `providers` and `mcpServers` registered while loading,
and `unsupported` (diagnostic strings). Functions never cross the boundary: the native proxy calls back by
`(ext, handler id)`, `(ext, tool name)` or `(ext, command name)`. Handler ids are stable, so a handler that
unsubscribes, or one added with `pi.on` inside another handler, does not shift the others.

**Registrations after load.** After every request, the host compares each instance's descriptor with the last one
it sent. It sends `extensions_changed` for those that differ, before the request's result. Host-side
`pi.registerTool` also does this at once.

The sidecar registers whatever is new through the same native `pi`:

- `pi.registerTool` for a new or changed tool. Pi's loader then runs `runtime.refreshTools()` as in-process.
- `pi.registerCommand` for a new or changed command.
- `pi.registerFlag` for a new flag.
- `pi.on` for a new handler.

Removal has limits:

- **Handlers.** A host-side handler that unsubscribed is unsubscribed natively with the function `pi.on` returned.
- **Tools, commands, flags.** The Extension API has no unregister for these. One the host-side extension drops stays
  registered natively, and calls to it fail with "not registered".
- **Providers, MCP servers.** Changes after load go through the `registerProvider` / `unregisterProvider` and
  `registerMcpServer` / `unregisterMcpServer` actions.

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

`theme` is the name of the worker's theme. A native plugin, which has no theme files, also gets what the theme makes of
each color and style. An extension from `plugin build` declares the fields it reads in `context` of the import. Its
snapshots then carry no others, the client does not compute them, and the host refuses to read them. See
[native-plugins.md](native-plugins.md#what-a-call-carries).

The file lists of `session_before_compact` are Sets. They cross as arrays (`eventToWire` in `ext-wire.ts`) and are Sets
again in the handler.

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
| `pi.events` | yes, routed through the native bus (`bus_emit`, `bus_subscribe`, `bus_deliver`) |
| `pi.registerProvider(name, config)` | yes, without the config members that hold functions: such a member (`oauth`, `streamSimple`, `refreshModels`, `images`/`classifiers` implementations) is left out whole and reported, so the API-key part of the provider registers; in `models` only function leaves are dropped |
| `pi.registerMcpServer` / `unregisterMcpServer` | yes |
| `ctx.cwd`, `mode`, `hasUI`, `model`, `scopedModels`, `thinkingLevel`, `isIdle()`, `isProjectTrusted()`, `hasPendingMessages()`, `getContextUsage()`, `getSystemPrompt()`, `sessionManager` (read-only mirror), `signal` | yes, from the snapshot |
| `ctx.abort()`, `shutdown()`, `compact()` (without callbacks) | yes, as `action` on the issuing ctx |
| `ctx.ui.select`, `confirm`, `input`, `editor` | yes, awaited round trip to the native UI (print mode answers `undefined`/`false` as in-process); an `opts.signal` that aborts dismisses the native dialog (`action_cancel`) |
| `ctx.ui.notify`, `setStatus`, `setWorkingMessage`, `setWorkingVisible`, `setWorkingIndicator`, `setHiddenThinkingLabel`, `setWidget` (string lines), `setTitle`, `setEditorText`, `pasteToEditor`, `setToolsExpanded` | yes, as `action` |
| `ctx.executeTool(name, args)` in tools | yes (nested `onUpdate`/`signal` options are not forwarded; the call's signal applies) |
| command ctx: `waitForIdle`, `newSession`, `fork`, `navigateTree`, `switchSession`, `reload` | yes, without `setup`/`withSession` callbacks (those throw) |
| `ctx.modelRegistry` | `getAll`, `getAvailable`, `find`, `hasConfiguredAuth` from the model catalog in the snapshot (sent when the catalog changes); `complete` (its `signal` aborts the native request), `getApiKeyAndHeaders`, `getApiKeyForProvider` as actions; `getProvider`, `isUsingOAuth`, `stream`, `streamSimple` are not available |

Loose values. In-process, Pi reads an untyped (JS) extension's values leniently, and the sidecar keeps that reading
although the native side checks every value against Pi's declared types (`ext-wire.ts`, applied by the host and again
natively): a handler result that is not an object counts as no result and its null members as absent (except
`before_provider_request`, whose result is the payload); a tool result or progress update without `content` gets
`[]`, as upstream's agent loop gives it; a tool without `label` shows its name; a completion without `label` shows its
value; `pi.events.emit(channel, undefined)` delivers `undefined`; a message passed to `modelRegistry.complete` without
the members Pi's `Context` requires (`timestamp`, an assistant message's `api`/`usage`/...) gets the values Pi would
give it. A host message that still does not fit is reported on stderr as `(protocol) ...` and dropped; it never ends
the native process. A handler's in-place event change that cannot be written back is reported as
`[pi-ext-host] <path>: <event> handler's change to <member> (not applied)`.

Not carried over (reported once on stderr as `[pi-ext-host] <path>: <item> is not supported for dynamic extensions`
when the factory binds, or once when called): TUI components and renderers
(`ctx.ui.custom` resolves `undefined`, `setWidget`/`setFooter`/`setHeader` with factories, `setEditorComponent`,
`addAutocompleteProvider`, `onTerminalInput`, `registerMessageRenderer`, `registerEntryRenderer`,
`registerToolRenderer`, tool `renderCall`/`renderResult`, `registerMarkdownTransformer`), `ctx.ui.getEditorText()`
(returns `""`), `ctx.ui.setTheme`, keyboard shortcuts,
synchronous tool hooks (`prepareArguments`, `prepareLoadout`, `reachesTools`), `registerProvider` with a native
`Provider` object or a custom `streamSimple`, `registerVirtualModel`, `registerPendingNamespace`, `ctx.tools` in tools
(empty), `user_bash` results with custom `operations`, and object identity across the boundary (every value is a
JSON copy, so `===` and `WeakMap` keys do not survive a crossing). A `ctx.reload()` issued by a dynamic
extension's command reloads extensions natively; the host keeps running, the reloaded factories re-import into new
host-side instances, and the command that issued it completes on its old instance. The host's cwd is the native
process's `process.cwd()`; the loader's cwd reaches extensions through `ctx.cwd` in the snapshot, and `pi.exec` runs
there by default (patch 0077).

### Static extensions: what differs natively

Static extensions run as native code inside Pi's own runner, so the boundary table above does not apply to them.
What differs is scriptc's object model ([scriptc-findings.md](scriptc-findings.md), sections 1.5 and 1.6). Storing a
value into a member whose type has another layout copies it natively. Pi's code paths that depend on writes through
such copies are patched (0022: in-place `context`/`turn_end` event edits, 0024: `message_end` replacements reaching
the loop, 0023/0026: `turn_end` entry lookup and one dispatch per turn, 0025: provider `cache_control`). One known case is left as is: the object `ctx.getSystemPromptOptions()`
returns is a shallow copy natively. A top-level write to it (`opts.appendSystemPrompt = ...`) does not change the
live options the way it does in-process; writes to nested arrays and objects still do. That is not a documented way
to change the prompt: `before_agent_start` results are, and they behave the same on both runtimes.
