# pi-scriptc

Run the [Pi coding agent](https://github.com/earendil-works/pi) as a native executable.
**Open the interactive terminal, resume conversations and chat with an API key without installing Node.**
Run `pi-native` for the terminal UI, or add `-p` for a single answer. JSON and RPC also run natively.

This checkout compiles [Pi 1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0) with
[scriptc](https://www.npmjs.com/package/scriptc) 0.5.2.
It pins an upstream commit and applies a small set of patches and overlays. A Node bundle built from the
same sources provides a reference for testing behavior, latency and memory use.

## Download and run

The published v0.2.0 archives bundle Pi 1.10.0. To run Pi 1.12.0 from this checkout, follow the
[build instructions](#build).

Download [v0.2.0](https://github.com/seo-rii/pi-scriptc/releases/tag/v0.2.0) for
[Windows x64](https://github.com/seo-rii/pi-scriptc/releases/download/v0.2.0/pi-native-v0.2.0-windows-x64.zip)
or [Linux x64](https://github.com/seo-rii/pi-scriptc/releases/download/v0.2.0/pi-native-v0.2.0-linux-x64.tar.gz)
and the [checksums](https://github.com/seo-rii/pi-scriptc/releases/download/v0.2.0/SHA256SUMS).
If you used v0.1.0, extract the new archive into a fresh directory and launch the executable there.

**Linux x64 (glibc)**

```bash
sha256sum --check --ignore-missing SHA256SUMS
tar -xzf pi-native-v0.2.0-linux-x64.tar.gz
cd pi-native-v0.2.0-linux-x64
./pi-native
```

**Windows x64 (PowerShell)**

Compare the SHA-256 hash with the corresponding line in `SHA256SUMS` before extracting the ZIP.

```powershell
Get-FileHash .\pi-native-v0.2.0-windows-x64.zip -Algorithm SHA256
Expand-Archive .\pi-native-v0.2.0-windows-x64.zip -DestinationPath .
Set-Location .\pi-native-v0.2.0-windows-x64
.\pi-native.exe
```

### Choose an archive

Releases after v0.2.0 come in four variants for each platform. If you are not sure, take the one without a suffix.

| Archive name ends with | Interactive terminal and `--resume` picker | Features that use Node |
| --- | --- | --- |
| `linux-x64`, `windows-x64` | Yes | Yes, once Node is installed |
| `-headless` | No | Yes, once Node is installed |
| `-no-node` | Yes | No |
| `-headless-no-node` | No | No |

The features that use Node are extensions loaded from source, `--node-tui`, `auth`, OAuth accounts,
`--list-models` and image conversion. All variants run print, JSON and RPC modes, sessions, HTML export,
compiled extensions and [native plugins](#native-plugins) natively. A command that needs a missing part ends with a
message that says so.

### First steps

Keep all files of the archive together. The executable needs `pi-package/`, `pi-ext-host.mjs` and `icudt78l.dat`,
as far as the variant has them. To run Pi from any directory, add the extracted directory to your `PATH`.
You can check the bundled Pi version with `pi-native --version`. The release tag and `BUILD-INFO.json` identify
pi-scriptc itself.
If you still see an error about the Pi CLI host at startup, run the executable in the extracted
directory directly. Its `--help` output should list `--node-tui`.

You can open the terminal without an account. Press Ctrl+D on an empty input line to exit.
Use `/login openai` or `/login anthropic` to save an API key in Pi's agent directory.
You can also set an environment variable or configure a [local model](#models-and-images) before launch.
If `OPENAI_API_KEY` is set, try `pi-native -p --model openai/gpt-4o "Summarize this project"`.
For Anthropic, set `ANTHROPIC_API_KEY` and run
`pi-native -p --model anthropic/claude-sonnet-4-6 "Summarize this project"`.
For a saved OAuth account, install Node 22.19 or later and run `pi-native --node-tui`.
To start without dynamically loaded extensions, use `pi-native --no-extensions`.

## Supported features

| Task | How it runs |
| --- | --- |
| Interactive terminal and `--resume` picker | Compiled into the executable |
| `-p`, `--mode json`, `--mode rpc` | Native worker |
| Save sessions, `--continue`, `--session`, `--fork`, `--export` | Native worker. HTML export starts neither a model nor an extension host. |
| OpenAI Responses, Anthropic Messages and OpenAI-compatible Chat Completions | Native HTTP streaming with API keys |
| PNG, JPEG, GIF and WebP input | Images within the model's limits pass through unchanged. Resizing or conversion starts Node and Photon on demand. |
| `--node-tui`, `--list-models`, `auth` and headless requests with saved OAuth accounts | The bundled upstream Pi CLI runs under Node for that command. |
| Extensions | Compiled into the worker or loaded by a Node host. See [Extension support](#extension-support). |

The native worker includes `read`, `write`, `edit`, `ls`, `grep`, `find` and `bash`. The `grep` and `find`
tools use ripgrep (`rg`) and fd (`fd` or `fdfind`). For shell commands on Windows, install Git for Windows.
The native API subset excludes Bedrock, other provider SDKs and image generation.

Features that use Node require version 22.19 or later. Set `PI_SCRIPTC_NODE` to the path of the Node
executable to override the default. The archives include Pi's runtime files, so you do not need to
install Pi or its npm dependencies separately.

## Extension support

| Level | What you can use | Runtime | How to enable it |
| --- | --- | --- | --- |
| E0 | No extensions | Native | `--no-extensions --static-extensions none` |
| E1 | Static tools and event handlers | Native | Build with `npm run bundle -- <path>` or edit `extensions/static.json` |
| E2 | Static commands and RPC UI dialogs | Native | Same as E1 |
| E3 | Dynamic modules from `-e path.ts`, settings or packages | Native worker plus Node | Pi's loader imports modules through jiti in a separate host |

In native E3 runs, Pi's runner controls handler order, blocking and result changes. When the
full Pi CLI runs for `--node-tui` or OAuth, it uses the same static extension list and loads
dynamic extensions in that process.

## Build

Install Git and Node 22.19 or later for the reference bundle and tests. The `toolchain` install pins
Node 24 and scriptc 0.5.2 for compilation. Linux builds use glibc and Clang. Cross-compiling for Windows
requires the ICU overlay and Zig 0.15.2 or later. Zig 0.14.1 cannot link the scriptc 0.5.2 runtime.
See [Building the native Windows worker on Linux](docs/scriptc-findings.md#72-building-the-native-windows-worker-on-linux)
for the tested Zig 0.16.0 setup. Install `rg` and `fd` before running the offline conformance tests.

```bash
git clone --recurse-submodules https://github.com/seo-rii/pi-scriptc.git
cd pi-scriptc
npm ci --prefix upstream/pi
npm ci --prefix toolchain
node scripts/stage.mjs
npm run -s typecheck
node scripts/build-worker.mjs
```

The build produces `out/native/pi-native`, `out/native/pi-ext-host.mjs` and the reference bundle
`out/node/pi-worker.mjs`. Each worker has a sibling `pi-package/` directory containing themes,
HTML templates, the interactive CLI, the image helper and WebAssembly. Copy the whole runtime
directory when moving a build. Include `icudt*.dat` if the compiler emitted it.

Use `--node-only` to build the Node bundle and extension host or `--native-only` for a native build.
The default build strips symbols and removes intermediate LLVM files. Add `--debug-artifacts` to keep them.
Add `--variant headless`, `--variant no-node` or `--variant headless-no-node` to build one of the
[smaller variants](#choose-an-archive).

For a Linux build optimized for the host machine, install Clang 19 or later with its profile
runtime (`libclang-rt-dev` on Debian and Ubuntu), `ld.lld` and the util-linux `script` command. Then run the
following command.

```bash
node scripts/build-worker.mjs --pgo
```

The first compilation instruments the worker. Offline training exercises file tools, session resumption
over RPC and, when available, both terminal renderers. The full and headless builds also load a fixed
extension through the dynamic host, run its hook and call its tool. The benchmark uses different
extensions. The second compilation uses the measured profile to guide inlining and code layout.
For an experiment with a separately compiled plugin, add `--pgo-native-plugin` to `--pgo`. It runs one
additional offline session in every variant, including `no-node`. The build discards the training plugin.
See [Profile-guided optimization](docs/architecture.md#profile-guided-optimization).

## Bundle your own extensions

Once you have installed the [build dependencies](#build), you can select extensions without editing
`extensions/static.json`. The first build stages Pi if needed. If you change patches or overlays in an
existing checkout, run `node scripts/stage.mjs` again first.

```bash
npm run bundle -- word-count protected-paths
out/bundle/pi-native --help
```

The resulting worker enables both extensions by default. Building takes Node and scriptc.
The compiled extensions run natively in the headless worker. Copy the entire output directory,
including `pi-package/`, to use it on another machine.

You can also pass files or directories to the CLI. Replace the example paths with your own.
For a downloaded executable, set `PI_SCRIPTC_ROOT` to your prepared pi-scriptc checkout before bundling.

```bash
out/native/pi-native bundle ./my-extension.ts -e team=./plugins/team --out out/team
```

- `npm run bundle -- --list` shows the extensions you can select by name.
- `npm run bundle -- ~/.pi/agent/extensions --dry-run` previews the names and paths in your personal extension
  directory. Remove `--dry-run` once you trust the extensions and have checked that they can compile natively.
- Add `--node-only` for a quick preview using `pi-worker.mjs`.
- `bundle -e` includes an extension at build time. Passing the source to `-e` at runtime loads it dynamically via Node.

To enable just the compiled extensions and disable automatic discovery, pass
`--no-extensions --static-extensions all`. See [Inputs, outputs and limitations](docs/plugins.md#build-a-worker-with-your-extensions).

## Native plugins

You can also compile extensions on their own and add them to a `pi-native` that is already installed. The worker is not
rebuilt. Neither the plugin nor the worker needs Node to run.

```bash
npm run plugin -- build ./my-tools/index.ts -o ./dist/my-tools
pi-native -e ./dist/my-tools            # for one run
pi-native install ./dist/my-tools       # from now on. `list` and `remove` work as in Pi
```

A small plugin compiles in about 40 seconds and runs in a process of its own, which starts with the first call that
needs it. Building takes the checkout. Running takes only the output directory, which you can copy to another machine
with the same platform and Pi version. 69 of Pi's 78 example extensions compile without changes. The rest, and
extensions in plain JavaScript, still run in the Node host. See [Separately compiled plugins](docs/native-plugins.md) for
the supported API and the limits.

## Usage

The commands below assume a source build. With a release archive, use `./pi-native` on Linux or
`.\pi-native.exe` in PowerShell in place of `out/native/pi-native`.

### Models and images

The build includes the OpenAI and Anthropic chat catalogs. Set `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`
for the corresponding provider. Use a provider-qualified model ID to select a specific account or endpoint.

```bash
out/native/pi-native -p --model openai/gpt-4o "Summarize the README in this directory"
out/native/pi-native --mode json --model anthropic/claude-sonnet-4-6 "Explain the changed files"
out/native/pi-native -p --model openai/gpt-4o @screenshot.png "Read the numbers in the table"
```

Use `@file` with a model that accepts images. The same limits apply to images loaded by the `read` tool.
By default, each dimension can be at most 2,000 pixels and the Base64 payload must be under 4.5 MiB.
Model-specific limits take precedence. If conversion is required and Node is unavailable, the worker
reports that it omitted the image.

Register a custom server in `models.json` in your agent directory. Set `api` to `openai-completions`,
`openai-responses` or `anthropic-messages` to match the endpoint. For example, a local server might use
the following configuration.

```json
{
  "providers": {
    "local": {
      "api": "openai-completions",
      "baseUrl": "http://127.0.0.1:8080/v1",
      "apiKey": "LOCAL_MODEL_KEY",
      "models": [{ "id": "my-model" }]
    }
  }
}
```

### Conversations and sessions

Pi opens the interactive UI when both input and output are terminals. Piping input or redirecting
output selects print mode by default. Use `--tui-mode regular` to keep the conversation in the
terminal scrollback or `--tui-mode fullscreen` to use the alternate screen.

```bash
out/native/pi-native
out/native/pi-native --resume
out/native/pi-native --resume -p "List the next steps from the selected session"
out/native/pi-native --continue -p "Explain the last point in more detail"
out/native/pi-native --fork ./session.jsonl --session-id review-copy -p "Review this conversation"
out/native/pi-native --session review-copy -p "Summarize the review"
out/native/pi-native --export ./session.jsonl report.html
```

- In the `--resume` picker, press Enter to select a session or Esc to cancel. For piped input,
  use `--session <path-or-id>` or `--continue`.
- `--session` accepts a path or a local ID prefix. Bare names are IDs. Use `./name` for a file without a `.jsonl` extension.
- `--fork` copies a session into the current project by path or ID prefix, even from another project.
- `--export` writes a standalone HTML file. The default name is `pi-session-<name>.html` in the current directory.
  Check the contents before sharing it because the file includes the conversation and tool results.

### Project trust

A project can carry its own extensions, settings, skills and prompts in `.pi/` and `.agents/skills`. The
interactive UI asks before loading them. Print, JSON and RPC modes cannot ask, so they skip these files until
you decide, as stock Pi does.

- `--approve` loads the project's files for one run. `--no-approve` ignores them even if you saved trust.
- To save a decision, answer the prompt in the interactive UI or use `/trust` there.
- `"defaultProjectTrust": "always"` in your own `settings.json` trusts every project without a decision.

Releases up to v0.2.0 loaded project files in these modes without a decision. Add `--approve` to scripts that
depend on them.

### OAuth

Sign in from a terminal. These commands use an OpenAI Codex account.

```bash
out/native/pi-native auth login openai-codex
out/native/pi-native auth check --provider openai-codex --json
out/native/pi-native --list-models openai-codex
out/native/pi-native auth logout openai-codex
```

Use `pi-native --node-tui` for interactive OAuth sign-in with `/login` and for conversations with a saved
OAuth account. Opening the native terminal does not start Node when it finds these accounts.
Credentials go into `auth.json` in the same agent directory
as upstream Pi. Pass `--agent-dir <path>` to each command or set `PI_CODING_AGENT_DIR` to use a separate directory.

For `-p` requests using OAuth, the bundled Pi CLI refreshes the token and handles the request. If you have
a saved OAuth account and omit the provider, upstream Pi selects the account. To keep that account and
use a local endpoint natively, select the local model explicitly with `--model local/my-model`.

### Extensions and run manifests

```bash
out/native/pi-native -p "Count the words in the README" --model local/my-model --static-extensions word-count --run-manifest run.json
```

- `--static-extensions all|none|a,b` selects compiled extensions. The standard build defaults to `none`.
  A worker built with `bundle` defaults to `all`.
- `--run-manifest <file>` records the build, runtime and extensions as JSON. When the worker delegates to
  the Pi CLI, `runtime` is `node-cli`. API key arguments appear as `<redacted>` and `auth` commands are
  excluded. **Ordinary prompts passed on the command line are recorded.**
- In the worker, `extensions.dynamic` lists explicit `-e` paths. `extensions.dynamicHost` records the startup
  routes after discovery, including installed packages and lazy registrations. The value is `native-plugin`,
  `node-sidecar`, `mixed` or `null` (no external host). A lazy plugin can be registered without starting a process.
- Source extensions use `PI_SCRIPTC_EXT_HOST`, which defaults to `pi-ext-host.mjs` beside the
  executable, and `PI_SCRIPTC_NODE`, which defaults to `node`. The worker starts Node once when it loads
  the first dynamic extension, then reuses that process across extensions and RPC requests.
  Registration runs before the first model request because extensions can add tools or change the prompt.
  The [host](docs/plugins.md#how-the-native-process-uses-it) initializes only the packages an extension
  imports and enables Node's compile cache. Set `NODE_COMPILE_CACHE` to choose a directory or
  `NODE_DISABLE_COMPILE_CACHE=1` to disable caching.

## Testing

After staging Pi, check the bundle inputs and the Node preview locally.

```bash
node --test test/bundle-inputs.test.mjs test/bundle.test.mjs
```

The plugin tests compile a few extensions, which takes about two minutes. The last one runs them in the workers
that are built.

```bash
node --test test/plugin-build.test.mjs test/native-plugin.test.mjs
node --test test/native-plugin-cli.test.mjs
```

After building both workers, run the startup, model, adapter and conformance tests.

```bash
node --test --test-concurrency=1 test/headless-startup.test.mjs test/model-config.test.mjs \
  test/rpc-history.test.mjs test/openai-lite.test.mjs test/semver.test.mjs test/ext-host.test.mjs
node --test test/conformance.test.mjs test/native-compaction.test.mjs test/project-trust.test.mjs \
  test/native-fences.test.mjs
```

The following tests use temporary home directories and local mock servers. On Linux, install `script`
from util-linux for the terminal and OAuth device flow tests. These checks run without a personal
account, a browser or a paid API.

```bash
PI_SCRIPTC_REQUIRE_NATIVE=1 node --test --test-concurrency=1 \
  test/session-commands.test.mjs test/image-input.test.mjs test/cli-host.test.mjs \
  test/cli-dispatch.test.mjs test/cli-oauth.test.mjs test/native-catalog.test.mjs \
  test/anthropic.test.mjs test/responses.test.mjs test/windows-input.test.mjs test/terminal-report.test.mjs
```

Conformance tests run identical scenarios against a local OpenAI-compatible server and compare normalized
events, requests, working files and session files. The report is in `out/conformance/report.json`.
For the separate [compiler probes](docs/probes.md), run the following command.

```bash
node scripts/run-probes.mjs
```

## Benchmarks

The benchmarks use local mock servers. They require no API key or external model call.

### Separately compiled plugins on Pi 1.12.0

For a fresh process with one `word_count` call, the current Linux x64 PGO worker and a
separately compiled plugin used **54.3 MiB** of peak RSS and **52.6 ms** of CPU time.
The same extension loaded from TypeScript in the Node host used 118.8 MiB and 250.8 ms.
Building it into the worker used 44.3 MiB and 43.4 ms. These medians include each host.

In [150-prompt RPC sessions](docs/benchmark.md#150-prompts-with-a-plugin), the native plugin
process stayed at 7.9 MiB of RSS at prompts 1, 20 and 150. The worker grew from 44.9 to 62.1 MiB.
See the [paired measurements](docs/benchmark.md#training-with-a-native-plugin) for elapsed
time, peak PSS and the effects of `--pgo-native-plugin`. The
[sandbox run](docs/benchmark.md#plugin-memory-without-node) checks the plugin with Node absent
and shows why summing RSS by process ID can overstate memory use during startup.

### Pi 1.12.0 with extension training

In the earlier 2026-12-27 experiment on Linux x64, adding a dynamic extension to PGO reduced median
peak RSS by **13–15 MiB** for the two external hosts across five workloads. The following
medians cover one `word_count` call in a fresh process with warm caches. Times include startup
and shutdown. Memory includes the host. Each row uses 40 timing runs and 20 separate memory runs.

| Execution mode | Time (ms) | Peak RSS (MiB) | Peak PSS (MiB) |
| --- | ---: | ---: | ---: |
| Stock Pi on Node | 1760.17 | 114.82 | 80.44 |
| Native worker with dynamic Node host | 510.61 | 117.07 | 86.31 |
| Native worker with built-in extension | 130.39 | 45.11 | 43.11 |
| Native worker with separate native host (experiment) | 139.65 | 48.09 | 44.74 |

With the previous training workload, the external native host and worker used 62.43 MiB
combined. The timing differences between training workloads varied on this busy machine.
The separate executable recognizes two precompiled fixtures. Ordinary `-e` extensions still
use Node. See the [paired results, TUI fix and reproduction steps](docs/benchmark.md#training-pgo-with-an-extension).

### Plugin execution modes

The remaining figures predate the TUI and native provider additions. The older no-Node and
PGO measurements also predate the `bundle` command and the automatic compaction fix.

Each run used the same `word-count` extension and called `word_count` once. On Linux x64 on 2026-12-22,
each mode ran in 30 fresh processes after cache warmup. The timer ran through the final answer and
process exit. The separate RPC test measured 150 follow-up requests across 30 sessions. All values are medians.

| Execution mode | Fresh process (ms) | Peak RSS (MiB) | RPC follow-up (ms) |
| --- | ---: | ---: | ---: |
| Stock Pi, loaded in the Node process | 1042.48 | 122.32 | 31.85 |
| Dynamic, native worker and a separate Node host | 336.19 | 136.49 | 21.95 |
| Precompiled, native worker only | 98.37 | 61.80 | 17.71 |

The dynamic configuration completed a fresh run **3.10× faster** than stock Pi. Its memory figure
includes the Node host. In a separate [comparison with the earlier build](docs/benchmark.md#dynamic-extension-host-startup-cost)
using 20 interleaved runs per build, the median time for a dynamic tool call fell from 1119.83 ms
to 342.55 ms. Results depend on which Pi packages the extension imports and whether the cache is warm.

```bash
npm run bench:plugins -- --runs 30 --warmup 2
npm run bench:plugins -- --runs 2 --warmup 1 --scenario tool --scenario rpc
```

The harness builds a temporary stock CLI from the pinned Pi sources. It needs Node 22.19 or later,
`pi-native` and `pi-ext-host.mjs`. See the [full results](docs/benchmark.md#plugin-execution-modes)
for cold caches, two-plugin runs, p95 and raw samples.

### Running without Node

On Linux, start with a built `pi-native`, its `pi-package/` directory and any `icudt*.dat` file
emitted by the build. The harness uses Bash, Bubblewrap (`bwrap`) and Python 3.11 or later.
Node is needed to build the worker.

```bash
scripts/benchmark-no-node.sh --runs 40 --warmup 2
scripts/benchmark-no-node.sh --catalog-size 500 --scenario print --runs 40 --warmup 2
scripts/benchmark-no-node.sh --rpc-turns 500 --runs 6 --warmup 1
```

The first command runs five workloads without dynamic extensions. The next two measure a single request
with a 500-model catalog and 500 consecutive turns in one RPC session.

On 2026-12-21, interleaved runs of the baseline, standard and PGO builds on Linux x64 produced the
following medians, in that order.

| Metric | Baseline | Standard | PGO |
| --- | ---: | ---: | ---: |
| Single request (ms) | 149.83 | 85.54 | 83.28 |
| Peak RSS (MiB) | 71.72 | 58.13 | 33.18 |
| Follow-up in a 500-turn session (ms) | 50.32 | 19.28 | 17.77 |

The [benchmark report](docs/benchmark.md) includes raw samples, run order, p95, CPU time and memory measurements.

### Node bundle vs native worker

Build both workers first. For dynamic extensions, both use a separate Node process.

```bash
npm run bench
npm run bench -- --runs 3 --warmup 1 --scenario print --scenario rpc-warm
```

Each scenario defaults to two warmup pairs and 20 measured pairs. The harness alternates execution order,
checks behavior, compares results and reports median, p95 and speedup. Find the raw samples in
`out/benchmark/report.json` and the no-Node results in `out/benchmark-no-node/report.json`.
Fresh-process latency and follow-up latency in an existing RPC worker measure different workloads.

In 40 paired runs per scenario on Linux x64, the Node bundle and PGO worker built from the same source
took 645.14 ms and 109.34 ms respectively for a single request. Median peak RSS was 85.00 MiB and
34.39 MiB. With dynamic extensions it was 223.23 MiB and 168.50 MiB, including the separate Node host.
See the [comparison and raw samples](docs/benchmark.md#node-bundle-vs-native-worker).

## Verification

### Earlier Linux x64 results

See `out/conformance/report.json` and `out/probes/report.json` after running the checks locally.

- Both workers ran 11 scenarios across the E0, E1 and E3 extension levels (4, 3 and 4 respectively).
  Normalized events, model requests, working files and sessions matched in 10. For `rpc-abort` the suite
  checks cancellation separately in each runtime because the timing varies. All 43 checks passed.
- All 15 [compiler probes](docs/probes.md) matched their expected results, including known output
  differences and build failures.
- The initial standard build passed 213 tests across 26 files in two groups, with 93 adapter and bundle
  checks and 120 integration checks. To run the full suite together, use
  `node --test --test-concurrency=1 test/*.test.mjs`. All 10 benchmark checks passed with
  `python3 -B test/benchmark_no_node_test.py -v`.
- After the [automatic compaction fix](docs/benchmark.md#500-rpc-turns-in-one-session), both the Node
  and standard native workers passed 11 compaction and retry scenarios each. The
  [regression test](test/native-compaction.test.mjs) checks that a context overflow triggers just one
  retry and that the next request retains the summary.
- The earlier standard worker with the Node-hosted TUI measured 72.1 MiB, excluding
  `pi-package/`, `pi-ext-host.mjs` and ICU data. The earlier benchmark used a 68.48 MiB standard build
  and a 58.85 MiB PGO build, which took about 16 and 30 minutes to build on that machine.
- A review of silent layout-copy differences and all 728 SC6001 warnings identified three behavior
  changes. Patches address two. See [the remaining difference](docs/scriptc-findings.md#16-review-of-all-728-sc6001-warnings-reachable-from-the-worker).

### Windows x64 release checks for v0.1.0

The v0.1.0 cross-build shipped a 62.3 MiB `pi-native.exe`. Under Wine 11 on Linux, the extracted
executable and Windows Node 22.23.3 each passed 23 checks covering session files, CLI dispatch,
images and OpenAI Responses.

All 10 comparable conformance scenarios produced matching output. Both runtimes also passed
the separate cancellation check. The suite reported **40 of 43 checks passed**. In one scenario,
Git Bash printed a Cygwin warning before `safe`, failing both exact-output checks and their parent.
The protected files were unchanged and both disallowed operations were blocked. The Windows
native CI job was skipped. See the [build and test notes](docs/scriptc-findings.md#72-building-the-native-windows-worker-on-linux).

### Earlier Windows results

These results predate the performance optimizations.

- **The Windows worker is cross-compiled on Linux.** The official Windows x64 runtime pack lacks
  ICU for `Intl`, so Pi fails to build with SC3002. The private
  [scriptc-intl-windows](https://github.com/seo-rii/scriptc-intl-windows) overlay adds ICU 78.3.
  With `SCRIPTC_TARGET=x86_64-windows-gnu`, that build produced a roughly 79 MiB `pi-native.exe`.
  Two Pi patches addressed executable location (0027) and SIGHUP (0028).
- Under Wine, Node and native output matched in all 10 comparable scenarios. `rpc-abort` has
  `compare: false`. Overall, 40 of 43 checks passed. A Cygwin warning from Bash affected the
  `static-guards-print` checks in both runtimes. That build was tested under Wine only.
  Building the worker on a Windows host still crashed the compiler with 0xC00000FD (stack overflow)
  or 0xC0000005. See [Windows findings](docs/scriptc-findings.md#7-windows-the-projects-original-primary-target).
- Earlier `windows-latest` CI runs passed type checking, all five extension host tests, all 11 Node
  worker scenarios (22/22 checks) and the Node side of each adapter comparison. The native comparisons
  that ran were `ignore-lite`, `proper-lockfile-lite` and `hosted-git-info-lite`. On Windows, compiler
  island classification (SC8005/SC8010) and runtime pack link errors prevented native checks for
  `diff-lite`, YAML/minimatch and `cross-spawn-lite`. The latter uses emulated Win32 behavior in tests.
  The suite did not compare real `cmd.exe` process launches.

## Further reading

- [Architecture](docs/architecture.md) covers staging, patches, overlays and the native profile.
- [Extensions](docs/plugins.md) describes static and dynamic loading and the extension host protocol.
- [Benchmarks](docs/benchmark.md) documents the workloads, methodology and results.
- [Compiler probes](docs/probes.md) lists minimal test programs and the differences they expose.
- [scriptc 0.5.2 findings](docs/scriptc-findings.md) covers compiler errors, unsupported features and runtime differences.

## License

Pi's source and the patches and overlays in `upstream/pi`, `patches/pi` and `overlays/pi` are covered by
[Pi's MIT license](third-party/pi.LICENSE). This repository includes a copy of `upstream/pi/LICENSE` so
the notice is available without the submodule. Adapters derived from other packages carry the relevant
copyright and license notices in their source files.
