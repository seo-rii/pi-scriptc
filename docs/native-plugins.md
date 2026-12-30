# Separately compiled plugins

`pi-native plugin build` compiles Pi extensions into a directory with a small native executable. An installed
`pi-native` loads that directory at run time, like any other Pi package. The worker is not rebuilt, and neither
side needs Node.

```sh
npm run plugin -- build ./my-tools/index.ts -o ./dist/my-tools    # in a checkout, about 40 s
pi-native -e ./dist/my-tools
```

This is the third way to run an extension. [plugins.md](plugins.md) describes the other two: compiled into the
worker (`bundle`), or loaded from source by the Node host. Unmodified TypeScript extensions keep working through the
Node host.

| | `bundle` | `plugin build` | Node host |
| --- | --- | --- | --- |
| Adding a plugin | rebuilds the worker | compiles the plugin | nothing to build |
| Needs Node to run | no | no | yes |
| Runs in | the worker | one process per plugin directory | one Node process for all |
| API | Pi's, in process | what crosses the host protocol, typed code only | what crosses the host protocol |

## Build

The builder needs a pi-scriptc checkout with the [build dependencies](../README.md#build). A worker built from that
checkout runs the same command as `pi-native plugin build`. A plugin directory needs neither the checkout nor a
compiler, so you can build once and copy or publish the result.

```sh
npm run plugin -- check ./my-tools/index.ts                       # what would be built, and what the compiler refuses
npm run plugin -- build ./my-tools/index.ts guard=./guard.ts -o ./dist/team
npm run plugin -- build ./reader/index.ts --asset ./reader/prompts -o ./dist/reader
```

- Inputs are files, Pi extension directories or stock names, as for [`bundle`](plugins.md#build-a-worker-with-your-extensions).
  Several extensions in one command share one executable and one process.
- `check` type-checks the extension against the types below and lets scriptc analyze it. It writes nothing.
- `--asset PATH` copies a file or directory that an extension reads from its own directory, to the same place beside
  the output. The builder prints a reminder when an extension uses `import.meta.url`, `dirname` or `filename`.
- `-o DIR` must be empty, new, or an unchanged plugin that this command built.
- `--node` writes no executable. The plugin is bundled JavaScript that runs in the Node host, and it still starts
  lazily and declares its context. Use it for an extension that scriptc cannot compile. It costs nothing until the
  first call, but Node then starts during the request, so a run that uses the plugin takes longer than with the source.
- An executable is about 6 MiB. An extension that formats for a locale (`toLocaleString`, `Intl`) also gets scriptc's
  20 MB ICU data file beside it.

The builder runs each factory twice in the finished executable to check that its registrations are stable.
A factory that throws fails the build. A factory that writes a file can do so on both runs.

### Windows x64 from Linux

Prepare the [Windows worker toolchain](scriptc-findings.md#72-building-the-native-windows-worker-on-linux)
and install Wine. Use the same runtime pack, Zig and ICU overlay as the worker. The builder runs the
compiled Windows executable under Wine to record the registrations. Use a Wine prefix with the default
`Z:` mapping to the Linux root.

```sh
export SCRIPTC_TARGET=x86_64-windows-gnu
export SCRIPTC_RUNTIME_PACK="$pack"
export SCRIPTC_INTL_WINDOWS="$overlay"
export PI_SCRIPTC_WINE="$(command -v wine)"
node scripts/plugin.mjs build word-count protected-paths -o dist/windows/counter
node scripts/plugin.mjs build .stage/pi/packages/coding-agent/examples/extensions/hello.ts -o dist/windows/greeter
```

Copy the complete directories to Windows. Each has a `pi-plugin.exe` and a `win32-x64` entry in
`pi-plugin.json`. Running them with the matching Windows worker requires neither Node nor Wine on Windows.

To test installation, removal and tool calls from Linux, put the cross-built worker in
`out/native/` and use the prebuilt packages above. The test can also run directly on Windows with
`PI_SCRIPTC_TEST_PLUGINS` pointing to the directory containing both packages.

```sh
PI_SCRIPTC_TEST_WINE="$PI_SCRIPTC_WINE" PI_SCRIPTC_TEST_PLUGINS="$PWD/dist/windows" \
  node --test test/native-plugin-cli.test.mjs
```

Use an absolute path for `PI_SCRIPTC_TEST_WINE`. To include an ordinary TypeScript extension in the
Wine test, set `PI_SCRIPTC_TEST_WIN_NODE` to the Linux path of a Windows `node.exe`. With no Windows
Node supplied, the test checks the diagnostic for the missing host. The native-only cases always
use an unavailable Node path.

On 2026-12-30 we ran the [CLI tests](../test/native-plugin-cli.test.mjs) with Pi 1.12.0,
scriptc 0.5.2 and Wine 11.0 on Linux x64. The Windows worker and both plugin executables
passed all three applicable cases without a Windows Node executable. With Windows Node 24.24.0
they also passed the mixed TypeScript and wrong-platform fallback cases. Running the test suite
itself with Windows Node passed four cases each for the native worker and the Node bundle.
The Linux tests check exact process starts and interactive reloads. The Wine runs do not
exercise a Windows console or verify process counts.

## Install, add and remove

The output is a Pi package. Everything in Pi that accepts one accepts it.

```sh
pi-native -e ./dist/team                     # one run
pi-native install ./dist/team                # adds the path to settings.json. -l: to the project's settings
pi-native list
pi-native remove ./dist/team
cp -r ./dist/team ~/.pi/agent/extensions/    # or copy it. Pi finds it at the next start
```

`install`, `remove` and `list` run natively, with Pi's package manager. A plugin can also be published as an npm
package or a git repository. Those sources need npm or git, as in Pi.

Each directory gets its own process. After installing, removing or rebuilding a plugin, run `/reload` in the
terminal. The worker [stops the old hosts](plugins.md#how-the-native-process-uses-it) after Pi runs the shutdown
handlers and reads the manifests again. This works even when the rebuilt executable has the same name and path.
The next call starts a lazy plugin. `package.json` also lists one JavaScript file per extension for stock Pi or
another platform.

The manifest `pi-plugin.json` records the protocol, the Pi version, the platform and the executable. Pi's extension
types can change between versions, so a plugin must be rebuilt for each. If the manifest does not fit the worker, or
the executable is missing, the worker prints the reason once and runs the JavaScript in the Node host. A build without
Node support reports the load error and exits at startup. Rebuild the plugin for this worker
or remove it from the list of extensions before starting again.

## When the process starts

The worker registers tools, commands, flags and handlers from the manifest, so it can build the first model request
without the plugin's process. The process starts with the first event, tool call or command that needs it, and then
serves the rest of the session. **A plugin that is only registered never starts.** Its tools are in the model's tool
list all the same.

This is only correct if running the factory later makes no difference. The builder reads the source and starts a
plugin lazily when its modules and factory only declare things and register them. A factory that reads a file, the
environment or the clock, awaits something, starts a timer, or calls anything the builder does not know makes it
start with the worker. A factory without an API parameter also runs at startup, since it can do work without
registering any handlers. The build prints the decision and the line that led to it.

```text
  word-count <- extensions/static/word-count.ts
    start: with the first call
    context: none
```

- `--lazy` starts it lazily anyway. `--eager` starts it with the worker.
- When the process starts, the worker compares what the factory registers with the manifest. If they differ, it prints
  a warning and takes over what the factory registered, as for a registration after load.
- `session_start` handlers run at the start of every session, so a plugin that has one starts there.

## What a call carries

A handler can read `ctx` synchronously, so every call must bring the values it may read. The Node host gets all of
them: models, tools, commands, settings and session entries, each when it changed. The builder reads from the source
which members a plugin uses and puts the list in the manifest. **The worker does not compute or serialize the other
fields for that plugin.** Session entries, for example, are never collected for a plugin that does not read them.

- Reads through aliases, destructuring, helper functions and `ctx.ui.theme` count. If a context goes somewhere the
  builder cannot follow, such as an `any` parameter or an unknown function, the plugin gets every field.
- A plugin that reads an undeclared field all the same gets an error that names the field, not a wrong value.
- `--full-context` turns the selection off. Extensions that are not built with this command always get every field.

## Extension API

A plugin imports `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `typebox` and
npm packages as usual. It is type-checked against Pi's own `ExtensionAPI` and compiled by scriptc.

| Works | Details |
| --- | --- |
| Every `pi.on` event, blocking, patching, in-place edits, late registration | `project_trust` is accepted, but Pi asks before it loads user extensions |
| Tools with TypeBox or JSON Schema parameters, updates, abort signals, errors | |
| Commands with completions, flags, `pi.events`, `pi.exec` | |
| Messages, entries, session names, active tools, model and thinking level | |
| `ctx.ui` dialogs, notifications, status, text widgets, `theme` | the colors are those of the worker's theme |
| `ctx.sessionManager`, `ctx.modelRegistry`, command contexts | |
| Pi's tool factories (`createReadTool`, `createBashTool`, ...), truncation and compaction helpers | |

| Does not work | What happens |
| --- | --- |
| Drawing: `ctx.ui.custom`, component widgets, renderers, custom editors, header, footer, terminal input | reported once. `custom` gives `undefined`, as in print mode |
| Shortcuts, Markdown transformers, provider functions (`streamSimple`, `oauth`), virtual models | reported once |
| `prepareArguments`, `prepareLoadout`, `reachesTools` | reported once. Pi calls them synchronously |
| Imports outside [the SDK](../src/plugin-host/sdk.ts), such as `AgentSession` | the build fails |
| Code that scriptc refuses, such as `any`-typed logic, computed `import()` or `createRequire` | the build fails with the location |

The first four rows are the limits of the host protocol and hold for the Node host as well.

### Pi's own examples

Pi has 78 example extensions. **69 compile without changes.** They were built into plugins and given the same 45 events, every tool
and every command, with positive and negative dialog answers, as the same extension inside Pi's process: 1,008 steps
in total. 66 behave the same in all of them. The [expected differences](../test/fixtures/plugin-corpus.json) are:

- `overlay-qa-tests` assigns the result of `ctx.ui.custom<string>()`, which is `undefined` here, to a `string`.
  Compiled code checks that.
- `with-deps` reports an invalid duration in other words. The types of the package `ms` promise a number where it
  returns `undefined`.
- `custom-compaction` asks for a Google model, which the worker's built-in catalog does not have. The Node host
  behaves the same way.

The other nine do not compile:

- `notify`, `doom-overlay` and `subagent` use a feature that scriptc 0.5.2 refuses, and `gondolin` ends in an internal
  compiler error (`SC9001`).
- `custom-provider-anthropic`, `custom-provider-gitlab-duo`, `jev-router`, `minimal-mode` and `built-in-tool-renderer`
  use provider functions, model requests or tool renderers that no host can take, so the SDK does not offer them.

A JavaScript extension or one without types rarely compiles. Use `--node`, or leave it to the Node host.

## Isolation

Each plugin directory is a process with the user's rights. This isolates faults. It is not a sandbox.

- A crash fails the call in progress and is reported as that extension's error. The session goes on, and so do other
  plugins. Later calls to the crashed plugin fail until `/reload`.
- An aborted call aborts the plugin's `signal`. The process stops when the worker does.
- Extensions built together share a process, and so a crash and `process.cwd()`. Extensions built separately do not.

## Why a process

We compared five ways to add compiled code to a worker that already exists. Section 8 of
[scriptc-findings.md](scriptc-findings.md#8-compiling-extensions-separately) has the evidence.

| | Separate executable (chosen) | Shared library | Relink at installation | Dynamic import of compiled modules |
| --- | --- | --- | --- | --- |
| State in scriptc | works in 0.5.2 | no async code in 0.5.2. The canary's host-driven loop refuses networking and child processes | works for a fixed plan | not planned as separate units |
| Adding a plugin | copy a directory | copy a library | linker and toolchain on the user's machine, whole worker relinked | copy a module |
| Pi's async API | yes | needs a second event loop in the worker | yes | yes |
| A plugin crashes | the call fails | the worker dies | the worker dies | the worker dies |
| Memory per plugin | one small process | its own allocator and runtime | lowest | lowest |
| Protocol to maintain | the one the Node host already uses | a new C ABI for every value | none | none |

A process per plugin and one process for several plugins are the same mechanism here. You choose by what you pass to one
`plugin build` command. [The benchmark](benchmark.md#separately-compiled-plugins) shows what each costs.
In a [Linux run without Node](benchmark.md#plugin-memory-without-node), the separate `word-count`
host used 8.03 MiB of peak RSS. The worker and plugin together peaked at 57.53 MiB.

## How it works

- [scripts/plugin.mjs](../scripts/plugin.mjs) is the builder. [plugin-analysis.mjs](../scripts/plugin-analysis.mjs)
  decides about the start and the context, with the TypeScript checker. [plugin-types.mjs](../scripts/plugin-types.mjs)
  derives the event conversions from Pi's `types.ts`.
- [src/ext-host/core.ts](../src/ext-host/core.ts) is the host side of the [protocol](plugins.md#dynamic-extension-host-protocol-pi-ext-host1),
  shared by both hosts. [src/plugin-host](../src/plugin-host) adds the native entry point and the SDK.
- [native-plugin.ts](../overlays/pi/packages/coding-agent/src/pi-scriptc/native-plugin.ts) reads the manifest in the
  worker. `ext-sidecar.ts` starts the process.

```sh
node --test test/plugin-build.test.mjs test/native-plugin.test.mjs
node --test test/native-plugin-cli.test.mjs      # in the built workers: install, remove, no Node, several plugins
# All of Pi's examples (several minutes):
npm run plugin -- build <examples...> -o out/plugins/corpus
PI_SCRIPTC_PLUGIN_CORPUS=out/plugins/corpus node --test test/plugin-corpus.test.mjs
```
