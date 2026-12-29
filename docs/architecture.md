# Architecture

pi-scriptc builds a native executable from Pi's TypeScript with scriptc. It keeps the upstream checkout
intact and applies **small patches and overlays** to a copy of a pinned revision. The build also produces
a Node bundle with esbuild from the same sources, so the two workers can run side by side on identical inputs.

```text
upstream/pi (submodule, 145f6b3a)          patches/pi/*.patch      overlays/pi/**
              \______________________________|_______________________/
                                             v
                          node scripts/stage.mjs  ->  .stage/pi  (+ stage-manifest.json, src/generated/build-info.ts)
                                             |
            +--------------------------------+---------------------------------+
            v                                                                  v
  esbuild (tsconfig.json)                                           scriptc build (tsconfig.json)
  out/node/pi-worker.mjs   <--- same inputs, compare outputs --->    out/native/pi-native
            \                                                                  /
             +--- out/native/pi-ext-host.mjs (Node host for dynamic extensions) +
```

## Pinned versions

| Component | Version | Source |
| --- | --- | --- |
| Pi | [1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0) (`145f6b3a1f9239e82e587ad60a17290227ae1b55`) | `upstream/pi` submodule |
| scriptc | 0.5.2 | `toolchain/package.json`, `toolchain/package-lock.json` |
| Node for scriptc | 24.24.0 | `toolchain` (scriptc 0.5.2 requires Node 24) |
| Node for the reference worker and tests | 22.19 or later | System installation |

The build keeps Pi's minimum Node version (22.19) separate from the Node 24 toolchain. The terminal and
headless modes can run with an API key and static extensions without Node. Features that need Node
start a separate process on demand.

## Staging

[`scripts/stage.mjs`](../scripts/stage.mjs) prepares the source tree in six steps.

1. Copy `src`, `examples`, `docs` and `package.json` from each package matching `upstream/pi/packages/*` into
   `.stage/pi.next`. Pi normally generates `packages/ai/src/providers/data` from online catalogs and leaves
   it out of Git. The build uses the [catalog from the matching pi-ai package](../vendor/pi-model-data/README.md)
   so every checkout gets the same data. The script links the installed dependencies and applies two sets of small fixes to them.
   `patches/deps/declarations.json` changes only `.d.mts` files. Its one fix affects the `'~unsafe'` field of
   TypeBox's `TUnsafe`. `patches/deps/javascript.json` rewrites single expressions without changing their
   result, for both the Node and native builds. Its one fix lets scriptc compile the function in `marked`
   that builds links and images. If a dependency update leaves neither the original text nor the
   replacement in the file, staging fails.
2. Apply `patches/pi/*.patch` in filename order with `git apply`. A skipped or rejected patch stops staging.
3. Copy `overlays/pi/**` over the staged files. The manifest distinguishes replacements from new modules.
4. Run the [model validator generator](../scripts/gen-model-check.mjs). It imports `ModelsConfigSchema` from
   the new tree and uses TypeBox's `Code` to generate a standalone validator, including the regular expressions
   in the schema.
5. Generate `tsconfig.json` with the adapter paths and `tsconfig.upstream-sdk.json` with the upstream dependencies.
6. Record the upstream commit, hashes of the patches, overlays and model validator, dependency fixes
   and the hash of the model data manifest in `.stage/stage-manifest.json`. Write `src/generated/build-info.ts`,
   move the prepared tree into `.stage/pi` and generate the static extension registry.

## Native profile

The native build disables **Node islands** (`nodeIslands: []`). The full Pi CLI, dynamic extension host and
image converter run in separate processes when needed. See [Supported features](../README.md#supported-features)
for the execution mode of each command.

| Component | Native implementation | Reason |
| --- | --- | --- |
| OpenAI SDK | `openai-lite` shares HTTP requests and SSE decoding between Chat Completions and Responses. | This keeps the full SDK's types and runtime out of the build. |
| Anthropic SDK | `anthropic-lite` forwards the HTTP response from Messages to Pi. | Pi already handles SSE, reasoning, tool calls and thread retries. |
| `chalk` | `chalk-lite` ports color detection from chalk 6. | Chalk uses a dynamic object model. |
| `highlight.js` | `highlight-lite` escapes text without syntax highlighting. | The library needs a CommonJS island. |
| Photon (images) | The worker checks dimensions, format and EXIF orientation. Only conversions use `image-host.cjs`. | Photon loads CommonJS and WebAssembly together. |
| `readline` | `line-reader.ts` | The native runtime cannot use `createInterface` on a child process's stdout. |
| `ignore` (gitignore rules) | `ignore-lite` ports the subset of `ignore@7.0.8` that Pi uses to TypeScript. | The npm package needs a gap island (SC8005). `test/ignore-lite.test.mjs` compares the adapter with the package under Node, then compares native output with Node output. |
| `proper-lockfile` (auth, settings, trust, MCP OAuth and update locks) | `proper-lockfile-lite` ports the locking code from `proper-lockfile@4.1.2` and `retry@0.12.0`. | Passing `fs` as a value hits a gap fence. `retry` and `signal-exit` need object-model islands. The adapter omits signal cleanup because scriptc lacks `process.listeners`. See the adapter header and `test/proper-lockfile-lite.test.mjs`. |
| `hosted-git-info` (Git package sources) | `hosted-git-info-lite` implements `fromUrl` and the fields Pi reads. | The original hits a native fence during module initialization. |
| `cross-spawn` (`spawnProcessSync` on Windows) | `cross-spawn-lite` covers sync and async calls, including `which` and `isexe`. | The original uses nonliteral options and `process.chdir`. Native execution on Windows remains unverified. |
| `diff` | `diff-lite` re-exports the package and ports `formatPatch`. | An edit that deletes all file contents hits a native fence. |
| Extension imports (jiti) | Node sidecar via `ext-sidecar.ts` | jiti and Babel compile TypeScript at runtime. |
| Extension module resolution | `extension-resolution-sidecar.ts` (patch 0014) | Resolution needs `require.resolve` and the full table of virtual modules. |
| API registration | `builtin-apis-native.ts` registers `openai-completions`, `openai-responses` and `anthropic-messages` (patch 0015). | Static registration avoids computing dynamic import paths at runtime. |
| Built-in provider catalog | `providers-all-native.ts` supplies OpenAI and Anthropic chat models and OpenAI classifier metadata. | The pinned JSON lets API key requests run without loading OAuth modules. |
| `compat.ts` re-exports (image generation and legacy aliases) | `compat-surface-native.ts` (patch 0016) | This keeps the full SDK's lazy loaders out of the native dependency tree. |
| OpenRouter catalog personalization | `openrouter-native.ts` returns the catalog unchanged. | The profile omits the built-in OpenRouter provider. |

### Profile substitutions

The numbered patches in the table use **module specifier substitution**. Each routes an upstream import
through a virtual specifier such as `pi-scriptc-builtin-apis`. The `substitutions` table in
`scripts/stage.mjs` maps that specifier to a file for each build.

| Configuration | Target | Used by |
| --- | --- | --- |
| `tsconfig.json` | `native` (profile implementation) | The scriptc native build and its Node reference bundle |
| `tsconfig.upstream-sdk.json` | `real` (module containing the upstream implementation) | The Node baseline with the original dependencies |
| `.stage/profile-substitutions.json` | `real` | The `pi-ext-host.mjs` build, which needs the original jiti loader and full catalog |

Both workers compile **the same profile** for conformance tests. This isolates compiler and runtime
differences from differences in the selected implementations.

### Headless worker startup

The worker's theme and tool renderers import the Pi code they need from `tui/src/pi-scriptc/headless.ts`.
This keeps the service layer independent of the interactive screen, editor and Markdown parser.
`src/worker/terminal.ts` imports the terminal UI and the session picker with `import()` when a screen opens, and
patch 0066 does the same for the project trust prompt. scriptc compiles those modules into the executable but
runs their top-level code only at that point. `test/headless-startup.test.mjs` follows the static imports from
`src/worker/cli.ts` and fails if one of them reaches the terminal modules.
Extensions that import `@earendil-works/pi-tui` directly still see the full public API. The worker creates
and shares each `Intl.Segmenter` for word and grapheme boundaries on first use.

The worker reuses the settings manager only if the first session keeps the startup directory and project
trust state. Reading HTTP timeout settings loads just the parser. `semver` builds its regular expressions
only when Pi needs to compare package versions. The build compiles the six functions loaded by
`src/worker/load-semver.cjs` with `--npm-static semver`. Patch 0070 compiles the patterns that decide
whether a provider error is worth a retry when the first request fails.

When reading `models.json`, the worker runs the generated `Check` first. Only if validation fails does it
load the original schema and TypeBox's `Errors` for diagnostics (patch 0067). The [generator](../scripts/gen-model-check.mjs)
looks for fields with identical names and constraints across providers, models and overrides. It inserts
TypeBox references only in the copy used for compilation, so those checks appear once in the generated code.

The Node worker recursively freezes the parsed model configuration. scriptc cannot apply `Object.freeze`
to nested objects with dynamic keys such as `modelOverrides`, so the native worker keeps the original
private and returns a copy from `getProvider()`. The catalog indexes each model by its type and ID.
A chat, image and classifier model can share an ID. A replacement keeps the position of the first
matching entry. Only chat models can inherit a missing API or base URL from a different model.
For example, an OpenAI classifier that replaces `gpt-6-luna` inherits `openai-decisions` even when
the catalog also contains a chat model with that ID.

Patch 0075 checks model types against Pi's built-in API names even when the worker omits the
implementation. An extension can still supply its own implementation for another model type.
The native worker streams chat responses. Registering an image or classifier model in the catalog
does not add native generation or classification support.

Without extensions, the worker reads the model file once at startup. With extensions, Pi checks registration
conflicts against the initial list. After registration, it reads the file again to pick up extension edits and
refresh the available models. It still performs this final offline refresh if the initial check times out or
an extension fails to load. Caller-supplied model runtimes and registrations after startup keep their usual
refresh behavior.

The SSE decoder in `openai-lite` handles a single line followed by a blank line directly when both arrive
in one chunk. For chunks with multiple lines, it normalizes line endings once before splitting. It retains
incomplete lines and a trailing carriage return across chunk boundaries.

The worker copies request options from the original model options object. Otherwise scriptc can copy only
the fields declared on the generic type and drop the session ID, reasoning effort and cache settings.
At the start of a stream, the worker snapshots the initial message. This prevents early deltas or a response
ID from changing the start event before the consumer reads it.

### Repeated work in long conversations

For every request, the worker reads the current session branch to build the conversation sent to the model.
It constructs the branch path once and applies tool additions and removals in order as it merges system
messages. The OpenAI-compatible serializer reuses that merged history and the positions of tool changes
for the request. Models that support mid-conversation system messages retain the timing of those changes.
Valid strings pass through unchanged. A regular expression removes unpaired UTF-16 surrogates only when present.

- The CLI sends the history to the model without copying it when nothing can change it: no loaded extension
  handles `context`, `context_with_system` or `before_provider_request`, and no extension registered a provider
  with its own `streamSimple`. The worker checks this on every request. Such handlers and ordinary SDK calls still
  get copies.
- The session installs its agent-loop hooks (`prepareRequest`, `finishTurn`, `beforeToolCall`, `afterToolCall`,
  `prepareNextTurnWithContext` and `transformContext`) with the function types the loop expects. This saves
  scriptc 0.5.2 from converting the whole conversation to dynamic values on every call to adapt the
  implementations' return types.
- The compaction check can skip rebuilding history when the last successful response came from the same
  model, contains usage data and falls within the compaction threshold and context limit, provided the
  session has no edits or earlier compactions. Errors, length limits, missing usage, edits and previous
  compactions still trigger the full check.
- `openai-lite` serializes the message list of a Chat Completions request separately from the other members.
  The request type has an index signature for provider-specific fields, and scriptc 0.5.2 copies such a record,
  with everything in it, into a dynamic object before it serializes the values. The request text is the same.
  For 900 messages (77 KB), serialization takes 0.27 ms instead of 0.98 ms. In 500-turn RPC sessions on Linux x64
  (6 per build), median latency fell from 5.77 to 4.79 ms with the standard worker and from 5.38 to 4.54 ms with
  the PGO worker. For turns 401–500 it fell from 9.91 to 7.02 ms and from 8.94 to 6.39 ms. The two workers were
  measured in separate runs, so these figures do not compare standard with PGO.

The [history regression tests](../test/rpc-history.test.mjs) cover tool overrides, extension edits to messages,
usage and compaction boundaries, and Unicode preservation. The [long-session benchmarks](benchmark.md#comparing-the-baseline-standard-and-pgo-builds)
compare elapsed time and RSS across worker builds.

### Profile-guided optimization

Run `node scripts/build-worker.mjs --pgo` to optimize a worker for the Linux host running the build.
The compiler uses call and branch counts from [scriptc's profiling tools](https://github.com/vercel-labs/scriptc/blob/v0.5.2/docs/content/docs/cli.mdx#profile-guided-optimization)
to guide inlining and code layout. Grouping functions that run together reduces the number of executable
pages the system needs to load on startup and during tool calls.

1. Create a temporary directory under the output directory and build an instrumented executable with
   `--profile-generate`.
2. Run the [training scenario](../scripts/train-worker.mjs) against a local server with dedicated home and
   settings directories. In print mode, the worker writes a file containing Korean text. In RPC mode, it
   resumes the same session, reads the file and edits it. Then it opens a 24-turn conversation in a
   pseudoterminal, once per renderer. The fullscreen session types, scrolls, opens a completion list and
   streams a Markdown reply. The `regular` session also runs tools. A headless build skips both terminal
   sessions. Training disables extension discovery and project context files.
3. On full and headless builds, load [one explicit extension](../test/fixtures/extensions/route-label.ts)
   via the freshly built Node host. The worker has an empty search path. The trainer supplies absolute
   paths to Node and the host, checks the extension list and verifies the system prompt change, tool
   result and final event. This exercises the native side of extension loading and communication.
   Only the instrumented worker emits a profile. The two no-Node variants omit this step.
   With `--pgo --pgo-native-plugin`, every variant also runs the same fixture as a separately compiled
   plugin. The trainer gives it an empty search path and unavailable Node and host paths. It verifies the
   native route in the run manifest, the tool result and the prompt hook. This adds one profile with weight
   48, including on a no-Node build. The plugin is a regular uninstrumented build in the temporary directory.
   The benchmark reserves `word-count` and `protected-paths` for evaluation.
4. Check the number of profiles, merge them and build the final executable with `--profile-use`. By default the full
   build collects five profiles, headless three, no-node four and headless-no-node two. Drawing the
   terminal produces about 45 times the counts of print and RPC. Each terminal profile gets weight 1.
   Print, RPC and the extension session each get weight 48. The default build uses
   [Clang and LLD](../scripts/link-lld.sh). Set `SCRIPTC_LINKER` to override the compiler driver.
   The choice of linker can affect memory measurements.
5. Remove the temporary directory whether the build succeeds or fails. The distributed worker needs neither
   the profile nor the training server.

Each patch's filename and contents explain the change. The [scriptc findings](scriptc-findings.md) document
the compiler and runtime behavior behind the patches.

## Worker

`src/worker/main.ts` implements the interactive, print, JSON and RPC paths of Pi's `main()`. It calls Pi's own session
services, model resolver, resource loader, extension runner and output modes. If the first argument is
`bundle` or `plugin`, `src/worker/build-tools.ts` runs the build script before Pi parses the arguments.
`src/worker/packages.ts` handles `install`, `remove` and `list` with Pi's package manager. The worker also
accepts three extra flags.

- `--static-extensions all|none|a,b` selects static extensions. Regular builds default to `none` and custom
  bundles to `all`. `--no-extensions` disables discovery and automatic selection. Explicitly selected static
  extensions still run.
- `--node-tui` selects the optional upstream CLI for an interactive session or session picker.
- `--run-manifest <file>` writes a JSON record of the run and replaces API key arguments with `<redacted>`.

Print and JSON modes explicitly stop the dynamic extension host with `shutdownExtensionSidecar()` on exit.
The native runtime lacks per-pipe `ref` and `unref` controls. The worker uses `ref` and `unref` on the
child process as a whole to keep the host from holding the process open. Under Node, open pipes can still
keep the process alive, which requires an explicit shutdown. In RPC mode, Pi's own `shutdown()` calls
`process.exit` when input ends.

### Sessions and the terminal

`src/worker/session-commands.ts` handles `--export` before model initialization. It upgrades legacy JSONL
in memory for HTML export. `--fork` accepts a path, a session ID or an ID prefix. For IDs it checks the
current directory first, then searches other projects. It records the source path in the new session.
Both commands preserve the source file, including its final line.

When stdin and stdout are both terminals, the worker opens Pi's compiled terminal by default.
The native terminal and the headless modes share the session runtime, provider configuration and
extension registry. Opening the UI works before the first API key is configured. The compiled profile uses Pi's
`InteractiveMode` and its regular and fullscreen renderers. Both use the same editor. On Windows,
`scripts/build-worker.mjs` links a small [console reader](../src/worker/windows-console.c) into the
executable. It reads available input records with `ReadConsoleInputW`. The
[TypeScript adapter](../overlays/pi/packages/tui/src/pi-scriptc/windows-input.ts) converts keys,
modifiers and resize events for Pi's terminal, preserving split UTF-16 pairs. Redirected input
continues through the usual standard streams. In a native terminal with stream input, one
process-wide listener forwards data to the active screen. A closed project trust prompt or session
picker releases the input handler before the editor takes over.

The native login dialog masks secret input and the submitted value. It supports API keys for the two
built-in providers. The native HTTP client uses scriptc's fetch implementation. The Undici-specific
HTTP idle timeout setting is available in the optional Node UI. Bug report uploads use a multipart
body assembled from Pi's fixed filenames and UTF-8 report data.

`--resume` requires a terminal. The session picker runs before the worker opens a session or
initializes providers. Print mode starts redirecting ordinary output only after the picker closes,
so the Windows console receives the picker's Unicode text and control sequences directly. On cancellation the worker exits successfully. On selection it continues in
the requested mode, so `--resume -p` opens the picker and prints a single answer.

Every mode resolves project trust for the session's working directory before loading project resources.
`src/worker/project-trust.ts` follows Pi's order: `--approve` or `--no-approve`, a `project_trust` extension,
the saved decision, then `defaultProjectTrust` from the user's settings. Only the interactive terminal can ask.
Print, JSON and RPC modes skip the resources of an undecided project, as stock Pi does.
`test/project-trust.test.mjs` runs the same projects through stock Pi and both workers.

`--node-tui` selects the packaged CLI in `src/worker/cli-host.ts`. The child process inherits the
terminal and the worker returns its exit code. A saved OAuth account alone never selects that path
when opening the native terminal.

### Accounts and models

The worker sends `auth` directly to Pi's dedicated argument parser. It keeps authentication commands out
of prompts and run manifests. For headless requests, `ReadOnlyAuthStorage.list()` reports stored provider IDs
and credential types. If the user supplies no inline key and the selected account uses OAuth, Pi's full CLI
handles both token management and the model request. The CLI also handles account selection when the
provider is unspecified and OAuth credentials are present, Anthropic workload identity federation through
the full SDK, and `--list-models`. The native worker can resolve stored API keys, environment variables and
`--api-key`. In RPC mode, a `models.json` file can configure a second provider using only an endpoint
and a key. The worker makes both built-in catalogs available for resolution so `set_model` can select
that provider after startup. Pi still filters the available models by credentials.

### Distribution layout

`scripts/build-cli-host.mjs` bundles the pinned Pi CLI and model data with the worker's extension registry.
The entry point is `pi-package/dist/pi-cli-host.mjs`. It loads SDK and OAuth modules from `dist/cli-host/`
on demand. The worker always resolves executable host code relative to its own file. Neither the project
directory nor a `PI_PACKAGE_DIR` override controls which host runs.

`scripts/build-image-host.mjs` places Photon and its WebAssembly file under `pi-package/dist/photon/`.
For a conversion, `image-host.cjs` reads the image from stdin, returns the result and exits. The TUI uses
the same Photon files.

The release archives keep the parts of `pi-package/` and the dynamic extension host that the variant uses beside the
executable. Builds with a terminal also need `icudt78l.dat`, ICU's data for word boundaries and number formats. The [Windows build](scriptc-findings.md#72-building-the-native-windows-worker-on-linux)
copies the ICU file from the verified runtime pack before packaging.

### Release variants

[`scripts/variants.mjs`](../scripts/variants.mjs) lists the builds a release ships. Each one keeps or leaves out two parts.

| Part | Constant | What a build without it lacks |
| --- | --- | --- |
| Terminal | `PI_SCRIPTC_TERMINAL` | The code of Pi's interactive mode, the `--resume` picker and the trust prompt, and `icudt78l.dat` |
| Node hosts | `PI_SCRIPTC_NODE_HOSTS` | The files `pi-ext-host.mjs`, the packaged Pi CLI and Photon. The worker never looks for Node. |

`build-worker.mjs --variant` passes both constants to the compilers as `process.env` definitions, so a worker does
not read them from its environment. A constant is not enough to leave code out: scriptc also compiles an `import()`
behind a condition that is always false. Builds without a terminal therefore start from `src/worker/cli-headless.ts`,
which does not pass `src/worker/terminal.ts` to `main()`. This leaves out about 310 of 1,266 source files, and
`test/headless-startup.test.mjs` checks that nothing else refers to them. A command that needs a missing
part ends with an error. A worker without Node hosts treats a discovered extension as an error,
as the full worker does when Node is missing, because skipping it could drop a guard the user relies on.

[`scripts/package-release.mjs`](../scripts/package-release.mjs) packs a build from a clean checkout. It reads
`out/native/build.json`, which the build writes with its variant, target and bundled npm packages. The archive
gets a `README.txt` and `licenses/` for that variant, and a `BUILD-INFO.json` with the commit, the checksums and the
oldest glibc version that can run the worker.

```bash
node scripts/build-worker.mjs --pgo --variant headless
node scripts/package-release.mjs --release v1.2.3
```

The [release workflow](../.github/workflows/release.yml) does this for all variants and tests every packed archive.
Start it from the Actions tab with a version or push a `v*` tag. It uploads the archives and `SHA256SUMS`
to a **draft release**. Check the draft and publish it by hand. Linux archives are built on Ubuntu 22.04 with profile-guided
optimization. Windows archives need the `SCRIPTC_INTL_WINDOWS_TOKEN` secret described in the
[Windows build](scriptc-findings.md#72-building-the-native-windows-worker-on-linux). Without it, the workflow warns
and drafts the Linux archives. Build the Windows ones with the commands in that section, pack them with
`SCRIPTC_INTL_WINDOWS` set to the overlay checkout, then add them and their checksums to the draft.
Pull requests that change the release scripts run the same builds and tests without a draft.

## Extensions

The [extension guide](plugins.md) covers the first two loading paths, [native-plugins.md](native-plugins.md) the third.

- **Static extensions (E1/E2).** A regular build generates `extensions/registry.ts` from `extensions/static.json`.
  With [`bundle`](plugins.md#build-a-worker-with-your-extensions), `scripts/bundle.mjs` resolves the requested
  names and paths and creates a temporary entry point that imports only the selected extensions. Both paths
  use `scripts/gen-static-registry.mjs` to generate a list of factories and Pi's `loadExtensionFromFactory`
  to load them. Running static extensions in the native worker requires no Node process.
- **Dynamic extensions (E3, hybrid).** For extensions supplied via `-e path.ts`, settings or packages, Pi's
  loader delegates module imports to a Node sidecar (`pi-ext-host.mjs`) running jiti. The sidecar registers
  the extension's handlers, tools and commands through the native `pi.*` API. Pi's runner controls ordering,
  blocking, result changes and `/reload`.
- **Native plugins.** `plugin build` compiles extensions into a directory with an executable that speaks the sidecar's
  protocol. The loader finds it in the same ways as a dynamic extension. `native-plugin.ts` reads the manifest beside
  it, and the same `ext-sidecar.ts` registers what the manifest lists and starts the executable with the first call.

Patch 0079 separates a session reload from reuse of a cached factory. When Pi clears the resource loader's
extension cache, the worker replaces the host map, including the Node host. A session replacement creates
a new loader, so the worker also resets the cache and hosts when creating the replacement runtime. See the
[reload sequence](plugins.md#how-the-native-process-uses-it) for commands that invoke `ctx.reload()` themselves.
