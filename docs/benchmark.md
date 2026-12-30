# Pi worker latency and memory use

For Pi 1.12.0, see [training with a native plugin](#training-with-a-native-plugin),
[plugin memory without Node](#plugin-memory-without-node), [separately compiled plugins](#separately-compiled-plugins)
and [training PGO with an extension](#training-pgo-with-an-extension).
The following baseline results are from 2026-12-21.

For a single request, median elapsed time fell from **149.83 to 83.28 ms**, and median peak
resident set size (RSS) fell from **71.72 to 33.18 MiB**. These results come from alternating
the baseline native worker and a build with profile-guided optimization (PGO) on the same machine.
For a follow-up request to an idle RPC worker, median latency fell from **7.63 to 5.45 ms**.

A local OpenAI-compatible server returns fixed responses. The timings include worker startup,
tool execution, request serialization and response handling. They exclude network latency to
external APIs and model inference time. These earlier runs were headless. The [plugin comparison](#plugin-execution-modes)
also includes the stock Pi CLI.

The binaries measured on 2026-12-21 predate the `bundle` command and the fix for saving automatic
compaction summaries. The 2026-12-22 measurements include both changes. All dates use Korea Standard
Time. The precompiled runs used `--static-extensions` to select static extensions built into the
standard worker distribution.

## Three native builds

Each cell shows **baseline → standard → PGO**. The baseline executable has the same SHA-256 hash as
the one in the [previously published results](benchmarks/2026-12-21-linux-x64-no-node.json).
The standard and PGO builds use the same optimized source, built with the default settings and
with `--pgo` respectively. Each workload ran 2 warmups and 40 measured iterations per build.
All three builds ran in an environment without Node or the dynamic extension host.

| Workload | Median time (ms) | Median peak RSS (MiB) | Median CPU time (ms) |
| --- | ---: | ---: | ---: |
| `print` | 149.83 → 85.54 → 83.28 | 71.72 → 58.13 → 33.18 | 105.25 → 52.37 → 45.39 |
| `basic-static-tool` | 163.32 → 99.38 → 90.05 | 76.42 → 61.00 → 38.06 | 116.31 → 65.53 → 56.91 |
| `file-tools` | 176.49 → 117.20 → 110.44 | 76.77 → 62.04 → 35.86 | 124.84 → 71.57 → 63.73 |
| `session-continue` | 301.50 → 179.49 → 150.17 | 73.65 → 59.47 → 33.53 | 203.69 → 105.74 → 88.63 |
| `rpc-warm` | 7.63 → 6.48 → 5.45 | 74.17 → 60.65 → 34.38 | 132.78 → 76.75 → 64.54 |
| `print` with 500 models | 571.61 → 101.14 → 88.37 | 74.59 → 60.05 → 34.17 | 458.69 → 61.32 → 52.72 |

- Single-request p95 latency was 190.39 → 125.84 → 109.29 ms. PGO cut median peak RSS by about
  25 MiB relative to the standard build. Across the 4 fresh-process workloads, including file
  operations, PGO was faster than the baseline in 159 of 160 runs.
- The 200 latency samples for `rpc-warm` cover requests 2–6. CPU time and peak RSS each have 40
  samples, one per process, including the first request and shutdown. PGO was faster than the
  baseline on 171 of 200 requests.
- With 500 models registered, the time to select the same model, make one request and exit fell
  by 84.5%. The build now generates the configuration validator ahead of time, and the worker
  performs fewer repeated configuration checks and model lookups during loading.
- Executable sizes were **98.52 → 68.48 → 58.85 MiB**. Stripping symbols alone brings the
  baseline down to 87.98 MiB. These sizes exclude `pi-package/`, ICU data and the dynamic
  extension host. The baseline kept the ICU file from its original distribution directory.
  Neither new Linux build produced a separate ICU file.

The raw samples for the [default input](benchmarks/2026-12-21-linux-x64-builds.json) and
[500 models](benchmarks/2026-12-21-linux-x64-builds-500.json) include run order and file hashes.
The 2026-12-21 tests ran on Linux x64 with 8 logical CPUs on an AMD EPYC 7B12, Pi 1.10.0,
scriptc 0.5.2 and Python 3.11.2. The shared machine's 1-minute load average was 23.13 at the
start of the default workload and 19.20 at the end. Comparisons across separate experiments
also reflect changes in machine load.

## 500 RPC turns in one session

Each run sent 500 prompts to one process and then shut it down. Each build ran 1 warmup and 6
measured sessions. Excluding the first request of each session left 2,994 latency samples per
build. The first two time columns show the median for each range of turns. CPU time and peak
RSS are medians across the 6 sessions.

| Build | Turns 2–100 (ms) | Turns 401–500 (ms) | Overall median / p95 (ms) | Total CPU time (s) | Peak RSS (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Baseline | 14.40 | 92.57 | 50.32 / 114.47 | 22.33 | 91.18 |
| Standard | 8.48 | 31.01 | 19.28 / 39.77 | 7.39 | 72.13 |
| PGO | 7.03 | 29.26 | 17.77 / 36.66 | 6.77 | 46.06 |

Compared with the baseline, PGO reduced median request latency by 64.7%, CPU time per session
by 69.7% and peak RSS by 49.5%. Most of the CPU savings came from
[changes to history and tool handling in the standard build](architecture.md#repeated-work-in-long-conversations).
Even with PGO, the last 100 turns were slower than the early turns because the worker serializes
and sends all previous prompts and replies with every request. The
[raw 500-turn samples](benchmarks/2026-12-21-linux-x64-builds-rpc-500.json) list timings in
request order for each session.

**Automatic compaction was tested separately.** The 500-turn benchmark kept token usage fixed,
so compaction never triggered. The baseline, standard and PGO native builds used in the benchmark
each passed 7 of 11 local RPC checks. Node passed all 11. The native worker received a summary
but failed when calling `SessionManager.appendCompaction` in four cases. These were crossing
the compaction threshold, a context overflow reported as a normal stop, a length limit and
a context overflow returned as HTTP 400.

[Patch 0043](../patches/pi/0043-coding-agent-native-compaction.patch) preserves the type at
the call site so scriptc can resolve the method on the native class. After the fix, both the
standard native build and Node passed all 11 checks, with matching requests, events and
conversation histories. The [regression test](../test/native-compaction.test.mjs) checks that
after an HTTP 400 context overflow the worker saves the summary, retries the expected number
of times and keeps the summary for the next prompt.

## Separately compiled plugins

On 2026-12-28 we compared every way to run a Pi extension on Linux x64, with Pi 1.12.0, scriptc 0.5.2, Node 24.24.0
and **standard builds without PGO**, unless stated otherwise. The machine was a virtual one with four CPUs (Intel Xeon, 2.3 GHz) and 16 GB,
otherwise idle. Do not compare these numbers with the sections below, which used another machine.

| Setup | Worker | Plugin |
| --- | --- | --- |
| `stock` | Pi's own CLI on Node | source, in the same process |
| `before` | build of `629ec26`, before this work | source, in the Node host |
| `dynamic` | current build | source, in the Node host |
| `js-plugin` | current build | `plugin build --node`: JavaScript in the Node host, lazy start and selected context |
| `static` | current build | compiled into the worker (`bundle`) |
| `native-full` | current build | `plugin build --eager --full-context`: no lazy start, no selection |
| `native` | current build | `plugin build`, all plugins in one executable |
| `native-each` | current build | `plugin build`, one executable per plugin |
| `none` | current build | no plugin. The model still asks for the tool and gets an error |

### One tool call

A fresh process loads `word-count`, runs its hook, calls its tool and prints the answer as JSON. Node's and Jiti's
caches are warm. "First tool" is the time from the start event to the end event of the call.

| Setup | Median ms | p95 ms | First tool ms | Peak PSS MiB | Peak RSS MiB | Host RSS MiB | Bytes to host |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `stock` | 319.7 | 329.9 | 2.00 | 117.5 | 120.7 | | |
| `before` | 106.8 | 110.9 | 1.66 | 195.4 | 200.3 | 72.1 | 17,788 |
| `dynamic` | 106.2 | 111.4 | 1.57 | 195.7 | 200.7 | 72.2 | 17,814 |
| `js-plugin` | 155.1 | 161.0 | 1.23 | 214.9 | 219.8 | 91.5 | 2,306 |
| `static` | 22.9 | 23.8 | 0.37 | 126.3 | 128.2 | | |
| `native-full` | 28.2 | 29.1 | 1.11 | 133.9 | 137.2 | 8.8 | 20,850 |
| **`native`** | **27.2** | **28.0** | **0.70** | **133.3** | **136.7** | **8.3** | **2,359** |
| `none` | 22.6 | 23.7 | | 126.3 | 128.1 | | |

- **A native plugin takes 79.1 ms less than the Node host** (95% interval 76.5 to 81.1) and 62.1 MiB less memory.
  Compared with the same plugin inside the worker it costs 4.1 ms (3.4 to 4.4) and 6.9 MiB.
- Selecting the context cuts the traffic by 89%. Together with the lazy start it saves 1.0 ms (0.4 to 1.5) here. It
  matters more in long sessions and with many models, below.
- A standard build of the worker alone needs 126 MiB, more than stock Pi with the plugin. A PGO build needs a third of
  that, see [below](#with-a-pgo-worker).

### Other workloads

Median ms of the whole run. For the RPC rows, of each request after the first.

| Workload | `stock` | `before` | `dynamic` | `js-plugin` | `static` | `native-full` | `native` | `none` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Registered, never called (`hello`) | 273.8 | 212.6 | 210.1 | 19.6 | | 22.0 | **19.5** | 19.1 |
| Hook only | 275.9 | 98.8 | 101.5 | 147.1 | 20.3 | 24.2 | **23.0** | 19.4 |
| Two plugins, one blocks a write | 318.3 | 112.0 | 111.0 | 159.4 | 25.6 | 31.7 | **30.5** | |
| Empty Node and Jiti caches | 530.1 | 318.4 | 317.4 | 290.2 | 23.4 | 28.3 | **26.7** | 22.2 |
| Empty page cache as well | 587.7 | 402.5 | 415.1 | 418.7 | 65.8 | 81.1 | **79.2** | 68.6 |
| RPC, 20 requests | 5.9 | 7.0 | 6.0 | 5.2 | 4.5 | 5.8 | **5.0** | 4.1 |
| RPC, 150 requests | 8.3 | 17.2 | 10.8 | 9.6 | 8.9 | 10.8 | **9.7** | 8.6 |
| RPC, 500 models | 10.1 | 10.1 | 9.0 | 7.3 | 6.8 | 8.9 | **7.3** | 6.6 |
| Terminal, regular | 536.2 | 405.0 | 409.4 | 348.6 | 217.0 | 219.7 | **217.9** | 216.5 |
| Terminal, fullscreen | 539.3 | 315.3 | 420.1 | 348.5 | 220.3 | 222.7 | **219.5** | 219.0 |

- **A plugin that is only registered starts no process.** Time and memory do not differ measurably from a run without
  plugins. The Node host cost 98.8 MiB of RSS in this case.
- `js-plugin` has the same advantage while it is unused. Once it is called, Node starts during the request, so the run
  takes longer than with `dynamic`, which starts Node together with the worker.
- In the 150-request session, requests 131 to 150 took 29.6 ms with `before`, 15.4 with `dynamic` and 13.6 with
  `native`. Two changes to the worker account for most of this and also help the other setups: it no longer
  [copies the history for every request](architecture.md#repeated-work-in-long-conversations), nor converts it for
  every tool call. Stock Pi took 11.4 ms and is **still faster per request in long sessions**, 8.3 against 9.7 ms over
  the whole session. Its peak PSS there was 275.9 MiB, against 145.8 MiB for `native`.
- The bytes sent to the plugin in that session fell from 757,789 to 302,087, and with 500 models from 298,430 to 40,770.
- Terminal runs include fixed waits. Pi waits up to 100 ms for the answer to a color query, which the test terminal
  never sends, and with the Node host the totals come in steps of about 100 ms. The difference between `before` and
  `dynamic` is such a step, not a slowdown: in a separate check with a terminal that answers, the current build took the
  shorter time in half of the runs and `before` in none.

### With a PGO worker

The Linux releases use PGO. This run used one PGO build of the current source for every native setup, and the same plugins.

| Workload | | `stock` | `dynamic` | `js-plugin` | `static` | `native` | `none` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Registered, never called | median ms | 275.7 | 212.3 | 19.4 | | **19.5** | 18.7 |
| | peak PSS MiB | 116.3 | 137.3 | 43.0 | | **43.0** | 40.4 |
| One tool call | median ms | 318.1 | 104.4 | 152.1 | 21.9 | **25.1** | 21.0 |
| | peak PSS MiB | 118.4 | 113.1 | 134.9 | 43.7 | **53.3** | 42.5 |
| RPC, 20 requests | median ms | 6.2 | 5.7 | 5.0 | 4.3 | **4.8** | 4.0 |
| | peak PSS MiB | 140.3 | 117.4 | 137.4 | 46.1 | **55.4** | 44.8 |
| RPC, 150 requests | median ms | 8.7 | 10.4 | 9.3 | 8.5 | **9.2** | 8.4 |
| | peak PSS MiB | 281.1 | 135.0 | 150.8 | 53.8 | **68.6** | 54.2 |
| Eight plugins | median ms | 320.1 | 230.4 | | | **31.4** | 23.6 |
| | peak PSS MiB | 118.5 | 143.0 | | | **58.3** | 42.5 |

- **With a native plugin, a tool call needs less than half the memory of the Node host or stock Pi**, 59.7 MiB less
  (59.6 to 59.9) than with the Node host.
- A native plugin costs 9.7 MiB more than the same plugin inside the worker. The training runs a plugin only
  in the Node host, so the code that starts native plugins has no profile yet. That may be part of the difference.
- The report also has a setup `before`, which is the same PGO build again. It agrees with `dynamic` within 2 ms and
  0.3 MiB.

### Several plugins

| Plugins | `stock` | `dynamic` | `static` | `native` | `native-each` | `none` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2: median ms | 308.0 | 103.3 | 21.8 | 24.9 | 27.1 | 21.1 |
| 4: median ms | 311.9 | 109.4 | 22.3 | 26.9 | 33.0 | 21.1 |
| 8: median ms | 321.7 | 233.9 | | 30.2 | 42.5 | 21.9 |
| 2: peak PSS MiB | 115.8 | 192.5 | 124.4 | 131.1 | 137.2 | 124.4 |
| 4: peak PSS MiB | 116.0 | 193.2 | 124.4 | 131.2 | 149.2 | 124.4 |
| 8: peak PSS MiB | 115.6 | 219.0 | | 134.1 | 169.9 | 124.3 |

Compared with one shared process, each additional plugin process costs about 6 MiB and 2 ms when an event reaches all of
them. In the last row `native-each` ran seven processes, because nothing called the eighth plugin.

### Build time and size

| | Seconds | MiB |
| --- | ---: | ---: |
| Worker, full build (`before`, current) | 455, 594 | 128.5, 128.9 |
| Worker, full build with `--pgo` | 1,603 | 112.5 |
| One plugin without locale data | 31–37 | 6.2–7.6 |
| Eight plugins in one executable | 38–42 | 28.4 |
| One plugin with `--node` | 0.9–1.0 | 0.002 |

These builds ran one at a time on the idle machine, the plugins three times. The two worker builds differ in time by
more than their code explains, since scriptc picks its number of threads from the free memory. The build times in the
report come from a busier machine. An extension that formats for a locale adds scriptc's 19.6 MB ICU file, which is most
of the 28.4 MiB.

### Without Node

In the [sandbox without Node](#benchmarking-without-node), all 40 runs with the separate plugin passed the checks.

| Workload | Median / p95 ms | Median / p95 peak RSS MiB |
| --- | ---: | ---: |
| `print` | 12.69 / 13.57 | 126.31 / 126.40 |
| `basic-static-tool` | 18.24 / 18.73 | 126.79 / 126.83 |
| `basic-native-plugin` | 20.85 / 23.23 | 135.03 / 135.30 |

### How it was measured

- Each cell comes from 20 timed runs and 12 separate memory runs after two warmups. The empty page cache and the
  150-request session have 10 and 6. Every round runs all setups, and the order changes between rounds.
- Intervals are 95% bootstrap intervals of the median difference within rounds. We call a difference measurable only if
  its interval excludes 0.
- A run counts only if model requests, tool results and events match those of stock Pi. A setup without Node gets
  neither a Node executable nor the host script, and every memory run checks which processes existed.
- Bytes were counted in a third pass by a program between the worker and the host.
- Memory uses the [same sampler](#how-memory-is-measured) as the other sections.
- The [report](benchmarks/2026-12-28-linux-x64-native-plugins.json) and the
  [sandbox samples](benchmarks/2026-12-28-linux-x64-no-node-plugin.json) contain all samples, the run order and the hashes
  of the executables. The same worker executable produced both. The PGO run has [its own](benchmarks/2026-12-28-linux-x64-native-plugins-pgo.json).
  Earlier, a [relay experiment](benchmarks/2026-12-27-linux-x64-plugin-probes.json)
  had estimated the effect of the context selection from recorded messages.

```bash
git worktree add ../before 629ec26                     # build this one for --before, with its own dependencies
node scripts/build-worker.mjs
node bench/native-plugins/compare.mjs --prepare --after out --plugins out/bench-plugins
node bench/native-plugins/compare.mjs --before ../before/out --after out --plugins out/bench-plugins --output report.json
node bench/native-plugins/report.mjs report.json       # tables with intervals
```

`--scenario NAME` limits the run, and `--help` lists the names. The empty page cache needs root.

### Paired native plugin runs

To measure a change to the worker, pass the **same plugin directory** to both builds. The following example
changes only [PGO training](architecture.md#profile-guided-optimization). Use a fresh directory with
`--prepare` after changing a plugin or the compiler. This step reuses existing builds.

```bash
node scripts/build-worker.mjs --pgo --out out/base
node scripts/build-worker.mjs --pgo --pgo-native-plugin --out out/trained
node bench/native-plugins/compare.mjs --prepare --after out/trained --plugins out/paired-plugins \
  --scenario tool --setup native
node bench/native-plugins/compare.mjs --before out/base --after out/trained --plugins out/paired-plugins \
  --scenario tool --scenario rpc-long --scenario rpc-500 \
  --setup stock --setup before --setup dynamic --setup before-static --setup static \
  --setup before-native --setup native --setup before-none --setup none \
  --runs 20 --memory 12 --warmup 2 --checkpoint --output paired.json
node bench/native-plugins/report.mjs paired.json
```

For long runs, `--checkpoint` saves each complete timing or memory round to `paired.json.partial`.
After an interruption, rerun the same command. The benchmark verifies the input hashes, host details,
settings and setup order. It repeats the interrupted scenario's correctness checks and compares the
normalized outputs with those from the first launch. It warms up unfinished passes again and repeats
any incomplete round in full. Each restart appears in the scenario's `resumes` array. The final report
is written after the input checks pass, then the partial file is removed. Use a new output path to
start a new experiment.

Each `--setup` selects one configuration. The report compares matching setups within each round.
The difference columns subtract the setup named in **Compared to** from the current row.

| How the extension runs | `--before` worker | `--after` worker |
| --- | --- | --- |
| TypeScript in the Node host | `before` | `dynamic` |
| Built into the worker | `before-static` | `static` |
| Separate native executable | `before-native` | `native` |
| No plugin | `before-none` | `none` |

For the tool and RPC cases the controls receive the same scripted calls and return a checked
`Tool word_count not found` error. The report compares them only with each other. The selected
workers must have the same variant and PGO setting. For a single worker, pass `--after` and select
only setups that use it.

`rpc-long` has 150 prompts. The opt-in `rpc-500` has 500 prompts, 500 tool calls and 1,000 model requests
in one process. Both use half the requested time and memory runs, rounded up. `rpc-500-models` is a
different workload with 20 prompts and a 500-model catalog. A plugin run on a non-terminal workload
checks its output against stock Pi even when the selected timed setups omit stock Pi.

RPC latency excludes the first prompt, which has its own column. Session CPU time covers the worker
and its reaped children across the entire session in the separate memory pass. The fixture server and
driver run outside that measurement. The report includes median peak RSS and PSS across the worker
and active hosts and shows host RSS separately.

For long sessions the report also separates the worker's RSS from the plugin host's RSS at prompts
1, 20, 150, 250 and 500, stopping at the end of the session. Each sample is taken during the second
model request, after the tool has returned. The latency next to it covers the first prompt alone,
then prompts 2–20 and the last 20 prompts up to each later sample. These snapshots and the session
peaks answer different questions. The worker and host can reach their peaks at different times.

## Training with a native plugin

For one tool call with the standard PGO build, a **separate native plugin used 54.3 MiB of
peak RSS**, compared with **118.8 MiB for the Node host** and **44.3 MiB for the built-in
extension**. It used 52.6 ms of CPU time, including its host. Adding a native plugin to PGO
training reduced memory use in some workloads. We found no consistent speedup.

### One tool call and a short conversation

On 2026-12-30 we ran Pi 1.12.0 on a shared Linux x64 machine with eight logical CPUs
(AMD EPYC 7B12). The one-minute load average rose from 31.43 to 69.22 during these tests.
Compare execution modes within the same experiment. The [quieter host](#separately-compiled-plugins)
gives a better indication of elapsed time without contention.

Each fresh process ran the `word-count` hook, called `word_count` and printed the final answer.
Elapsed time includes startup and shutdown. The last two columns show a separate 20-prompt RPC
test with one tool call per prompt. RPC latency pools prompts 2–20, and peak RSS covers the
whole session. Memory and CPU time include the worker and its children. They exclude the driver
and the fixture server. All entries except p95 are medians.

| Execution mode | One call ms / p95 | CPU ms | Peak RSS MiB | Peak PSS MiB | Host RSS MiB | RPC ms / p95 | RPC peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Stock Pi | 6017.2 / 8214.9 | 1107.4 | 117.5 | 114.9 | 0 | 186.6 / 305.4 | 138.7 |
| Node host | 1504.0 / 2233.5 | 250.8 | 118.8 | 113.3 | 73.5 | 141.1 / 241.5 | 119.5 |
| Built-in | 347.9 / 598.2 | 43.4 | 44.3 | 42.3 | 0 | 104.3 / 163.7 | 46.0 |
| Native plugin | 384.0 / 616.4 | 52.6 | 54.3 | 50.9 | 8.0 | 124.7 / 209.5 | 55.4 |
| Node host with extra training | 1420.1 / 2071.1 | 248.4 | 116.9 | 111.4 | 71.6 | 140.1 / 210.6 | 118.1 |
| Built-in with extra training | 349.3 / 525.3 | 43.2 | 44.6 | 42.7 | 0 | 112.9 / 188.7 | 43.6 |
| Native plugin with extra training | 383.0 / 536.2 | 52.6 | 53.1 | 49.7 | 8.0 | 124.8 / 201.2 | 52.1 |

With standard PGO, the separate plugin saved 196.2 ms of CPU time and 64.2 MiB of peak RSS
relative to the Node host in the median paired run. Against the built-in extension it cost
11.2 ms of CPU time and 9.9 MiB of RSS. The paired elapsed-time difference from the built-in
case was +42.3 ms with a 95% interval of −8.2 to +72.4 ms. For RPC follow-ups the separate plugin
was 17.2 ms faster than the Node host and 28.2 ms slower than the built-in extension.

### 150 prompts with a plugin

Each [150-prompt session](benchmarks/2026-12-30-linux-x64-native-plugin-training-rpc-150.json)
kept one worker alive for 150 tool calls and 300 model requests. We ran `rpc-long` alone using
the [nine configurations](#paired-native-plugin-runs), with ten timed sessions and six separate
memory sessions per setup. Each row pools 1,490 follow-ups. The two window columns give
median latency near the start and end. CPU time and peak memory cover the entire session,
including startup and the first prompt. The one-minute load average fell from 76.32 to 29.29.

| Execution mode | Follow-up ms / p95 | Prompts 2–20 ms | Prompts 131–150 ms | CPU s | Peak RSS MiB | Peak PSS MiB | Host RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Stock Pi | 272.1 / 505.9 | 222.3 | 349.4 | 6.68 | 280.9 | 277.1 | 0 |
| Node host | 315.2 / 615.3 | 162.1 | 467.2 | 4.32 | 124.1 | 118.6 | 72.8 |
| Built-in | 238.0 / 479.6 | 116.1 | 368.5 | 3.89 | 54.6 | 52.5 | 0 |
| Native plugin | 229.5 / 462.9 | 115.4 | 346.9 | 3.80 | 70.0 | 66.6 | 7.9 |
| Node host with extra training | 296.7 / 643.4 | 158.8 | 452.7 | 4.44 | 120.9 | 115.4 | 73.8 |
| Built-in with extra training | 230.0 / 460.1 | 113.1 | 364.6 | 3.74 | 51.3 | 49.2 | 0 |
| Native plugin with extra training | 248.9 / 505.5 | 116.9 | 381.0 | 3.63 | 65.1 | 61.7 | 7.9 |

With standard PGO the separate plugin saved 93.4 ms per follow-up in the median paired
round against the Node host (95% interval 74.6 to 114.6 ms). Its latency differences from
stock Pi and the built-in extension were inconclusive. It used 15.6 MiB more peak RSS than
the built-in extension in the median paired run. The two additional controls in the raw
samples check the missing-tool error and are excluded from this table.

**Most of the memory growth was in the worker.** After the tool returned at prompts 1, 20
and 150, median worker RSS was 44.9, 46.2 and 62.1 MiB. The plugin process stayed at 7.9 MiB
at all three checkpoints. With extra training the same worker measurements were 40.0, 41.5
and 57.2 MiB, again with 7.9 MiB in the plugin. Both builds slowed down as history grew.

### Effect of the extra training session

These differences compare the same separately compiled plugin on the two workers. A negative
value favors the extra training. Each cell shows the median difference within rounds and its
95% bootstrap interval. Each RPC round contributes one median follow-up time. The paired median
can differ from the difference between the two column medians above.

| Workload | Change in elapsed ms | Change in peak RSS MiB | Change in peak PSS MiB |
| --- | ---: | ---: | ---: |
| Hook only | +11.5 [−66.6, +53.5] | −2.2 [−2.4, −1.7] | −2.2 [−2.5, −1.7] |
| One tool call | −2.9 [−47.7, +18.6] | −1.0 [−1.8, +0.2] | −1.1 [−1.8, +0.1] |
| RPC, 20 prompts | −0.4 [−12.6, +9.8] | −2.9 [−3.6, −1.6] | −2.8 [−3.6, −1.7] |
| RPC, 150 prompts | +28.8 [−6.2, +53.9] | −4.8 [−5.9, −4.5] | −4.9 [−6.1, −4.4] |

The hook runs at `before_agent_start`, so even the hook-only case starts the plugin. The two
controls omit the extension. In the RPC cases each tool call then returns a verified missing-tool
error. Their paired peak RSS fell by 1.8 MiB at 20 prompts and 3.0 MiB at 150 prompts. Some of
the savings therefore extend to the worker itself. For the built-in extension, extra training
increased median paired latency by 12.6 ms [4.0, 16.8] in the 20-prompt case. These results
support keeping `--pgo-native-plugin` optional.

### Build inputs and samples

[The two full workers](https://github.com/seo-rii/pi-scriptc/tree/85ee24f35c75cdf140f11f6e9027e849617a7c8b)
used scriptc 0.5.2 and Node 24.24.0. Standard `--pgo` already exercises a TypeScript extension
in the Node host. [`--pgo-native-plugin`](architecture.md#profile-guided-optimization) adds one
session with `route-label` in a native host, with a profile weight of 48. Evaluation used
[word-count](../extensions/static/word-count.ts). Both workers loaded the same 6.45 MiB
plugin executable, whose SHA-256 starts with `c18f347eec4f`.

The two builds used identical LLVM input, package files, ICU data, Node worker and Node host.
After host restarts we reused the saved merged profiles for the final compiler passes. Each
profile applied to 83,754 functions with zero mismatches and 15 functions without records.
The native executable grew from 117,972,592 to 117,988,272 bytes.

The [short runs](benchmarks/2026-12-30-linux-x64-native-plugin-training.json) include the raw
samples, file hashes and order. Each workload ran 20 timed rounds after two warmups, 12 memory
rounds after one warmup, a correctness check and a traffic pass. To reproduce them, follow
[paired native plugin runs](#paired-native-plugin-runs). Select `hook`, `tool` and `rpc` as scenarios.
Add `--setup js-plugin --setup native-full` to both preparation and measurement.
The full setup order is in each workload's `order.check[0]` array. The two extra setups use the
worker with extra training. The JS package starts Node on first use. The eager native plugin
starts at load time and requests all context fields.

## Plugin memory without Node

The separately compiled `word-count` plugin used **8.03 MiB** of peak RSS in its own process.
The worker and plugin together peaked at **57.53 MiB**, compared with **47.96 MiB** for the
same tool built into the worker. Both tool cases also read a file and check the final answer.

| Workload | Median / p95 ms | CPU ms | Worker RSS MiB | Host RSS MiB | Peak RSS MiB | Peak PSS MiB | Raw peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `print` | 219.95 / 357.98 | 55.65 | 43.06 | 0 | 43.06 | 40.97 | 43.06 |
| `basic-static-tool` | 304.29 / 509.59 | 53.40 | 47.96 | 0 | 47.96 | 45.87 | 47.96 |
| `basic-native-plugin` | 197.47 / 269.44 | 61.96 | 49.50 | 8.03 | 57.53 | 54.03 | 86.68 |

In 36 of 40 memory runs the worker and child briefly shared one address space during launch.
Summing RSS by PID inflated the peak in 35 runs. Counting each address space once with
[`KCMP_VM`](#how-memory-is-measured) explains the gap between 86.68 and 57.53 MiB. The probe
verified that the only additional executable was the plugin. Component peaks can occur at
different times, so the total uses the highest simultaneous sample.

These [2026-12-30 samples](benchmarks/2026-12-30-linux-x64-no-node-word-count.json) used the
regular full PGO build on Linux x64, in a [sandbox](#benchmarking-without-node) with disk-backed
temporary directories, loopback networking, no Node and no JavaScript host. Each row has two
warmups, 40 timing runs and 40 separate memory runs. CPU time and peak memory are medians
from the memory pass. The sandbox ran workloads in blocks on a shared eight-vCPU AMD EPYC 7B12.
The one-minute load average rose from 15.60 to 24.74. Use the [paired runs](#paired-native-plugin-runs)
to compare elapsed times across modes.

## Plugin execution modes

### Training PGO with an extension

On 2026-12-27, we compared two Linux x64 full builds of Pi 1.12.0. The reference used
[the previous PGO workload](https://github.com/seo-rii/pi-scriptc/tree/1321dc4c5c2880f15eb13631c1b28ba144160e6a).
The candidate added one offline [route-label](../test/fixtures/extensions/route-label.ts)
session to training. Both builds used the same staged Pi revision, scriptc 0.5.2, Node 24.24.0,
JS extension host, package files, ICU data and compiler options. The native executable grew
from 111.68 to 112.08 MiB. The benchmark used different plugins from training.

The **peak RSS fell in all 200 paired memory runs with an external host**. The reduction
in the medians was 13.31–14.16 MiB with the Node host and 13.13–14.56 MiB with the experimental
native host. With the built-in extensions, median peak RSS fell by 2.28–3.01 MiB. Without
extensions it changed from 43.14 to 42.37 MiB. Timing varied on the shared eight-vCPU AMD EPYC
7B12 host, where the one-minute load average was 25.72 at the start and 22.15 at the end.

#### One tool call

The timer covers a fresh worker from launch through exit. The worker loads `word-count`, runs
its hook, calls the tool and returns a final answer. Node and Jiti caches are warm. Stock Pi
loads the same extension in-process. In the three native modes the arrow goes from previous
training to extension training. The separate host uses both original plugin factories compiled
into one executable. It is a benchmark fixture with a limited API.

| Mode | Median ms | p95 ms | Median peak RSS MiB | Median peak PSS MiB |
| --- | ---: | ---: | ---: | ---: |
| Stock Pi | 1760.17 | 2548.28 | 114.82 | 80.44 |
| Dynamic Node host | 518.44 → 510.61 | 880.70 → 761.41 | 131.04 → 117.07 | 100.37 → 86.31 |
| Built-in | 139.29 → 130.39 | 217.45 → 219.28 | 47.78 → 45.11 | 45.78 → 43.11 |
| Separate native host | 143.19 → 139.65 | 215.50 → 274.38 | 62.43 → 48.09 | 59.09 → 44.74 |

The candidate with a separate native host used about 3 MiB more peak RSS than the built-in
extension. The host itself used 3.08 MiB at the final model request. The timing change for
this mode was −2.5%, with a paired 95% bootstrap interval of −16.1% to +15.6%. The intervals
for the dynamic and built-in modes also included zero. This comparison supports a memory
improvement. It gives little evidence for a general speedup from changing PGO training.

#### Other plugin workloads

Each cell shows median elapsed time in ms and median peak RSS in MiB for stock Pi or the
candidate. The no-extension control uses the same prompt and response as the hook case.
The two-plugin case verifies both a word count and a rejected write to a protected file.
The RPC time is per follow-up, excluding the first prompt of each session. RPC memory covers
all six prompts and shutdown.

| Workload | Stock Pi | Dynamic Node host | Built-in | Separate native host |
| --- | ---: | ---: | ---: | ---: |
| No extensions | 2130.69 / 113.79 | 143.54 / 42.37 | 143.54 / 42.37 | 143.54 / 42.37 |
| Hook only | 2162.17 / 115.98 | 673.38 / 116.13 | 155.01 / 43.67 | 159.18 / 46.56 |
| Empty caches | 2688.58 / 155.09 | 1542.94 / 163.28 | 124.66 / 44.82 | 138.25 / 47.94 |
| Two plugins | 1736.71 / 129.78 | 552.76 / 118.96 | 139.66 / 45.57 | 156.94 / 48.87 |
| RPC follow-up | 47.56 / 132.20 | 37.28 / 119.29 | 29.67 / 46.10 | 31.81 / 50.36 |

Each of the 38 configurations ran 40 timed iterations and 20 separate memory iterations.
The [raw samples](benchmarks/2026-12-27-linux-x64-plugin-pgo.json) include order, executable
hashes, request snapshots and the before and after values. The successful series covered
2,280 measured launches and 8,580 measured local model requests. Including preflights and
warmups, it checked 2,470 launches and 9,295 requests. An interrupted preliminary run was
discarded in full. See [how memory is measured](#how-memory-is-measured) and the
[reproduction steps](#reproducing-the-extension-training-comparison).

#### Default prompt without Node

In a separate offline sandbox we removed the Node executable, JS host and TypeScript plugin
sources and used the default system prompt with a run manifest. The old single-tool prototype
went from 64.21 to 50.33 MiB. The two-factory benchmark host running the same tool went
from 65.16 to 51.18 MiB, including 3.17 MiB for the host in both builds. At the last request,
resident executable pages mapped from the worker fell from 44.86 to 30.97 MiB. This accounts
for most of the observed difference. Each of those comparisons ran 24 paired rounds.
Using the default prompt and writing a manifest changes the workload, so compare these values
within this series. See the [supplementary samples](benchmarks/2026-12-27-linux-x64-plugin-probes.json).

#### Interactive checks

Both Linux native builds in the original comparison failed when the TUI tried to display a
`word_count` call. This affected regular and fullscreen rendering with all three loading modes.
The Node bundle completed all 14 interactive checks. Both native builds passed the eight checks
without extensions or with a hook alone, then failed the six actual extension tool calls with
`record has no key`. The JSON and RPC tool calls in the main comparison completed successfully.
The supplementary samples include that check matrix. Failed calls have no timing.

The [renderer fix](../patches/pi/0076-coding-agent-extension-renderer-lookup.patch) checks
whether a tool has a built-in renderer before looking it up. We rebuilt the Linux x64 full PGO
worker and Node bundle at [`ebb22d5`](https://github.com/seo-rii/pi-scriptc/commit/ebb22d55ccc8d31efb47abc58645808a2ff45710).
Each passed all 14 checks, including the six `word_count` calls across both screen modes with
the built-in extension, dynamic Node host and experimental native host. The
[regression tests](../test/cli-host.test.mjs) verify the tool result in the next model request
and check that Pi restores terminal settings on exit. The tables use the original builds.

We measured the working TUI path with a hook and a fixed reply. Each configuration ran
16 timing and 16 memory rounds with two warmups per pass. These are medians, with previous
training on the left and extension training on the right. The timer includes the pseudo-terminal,
first draw, prompt, reply and exit. The memory totals exclude the terminal driver.

| TUI workload | Regular ms | Regular peak RSS MiB | Fullscreen ms | Fullscreen peak RSS MiB |
| --- | ---: | ---: | ---: | ---: |
| No extensions | 570.78 → 547.73 | 60.01 → 60.62 | 505.65 → 500.23 | 60.12 → 61.30 |
| Dynamic Node host | 924.64 → 1011.05 | 147.59 → 136.36 | 872.63 → 902.88 | 147.08 → 136.51 |
| Built-in | 514.37 → 517.90 | 65.65 → 64.50 | 514.41 → 501.25 | 65.64 → 64.85 |
| Separate native host | 553.84 → 577.57 | 79.28 → 68.67 | 552.14 → 513.27 | 78.79 → 68.17 |

The external hosts saved about 11 MiB in both renderers. With extensions disabled, median
peak RSS rose by 0.61 MiB in regular mode and 1.18 MiB in fullscreen mode.

### Dynamic extension host startup cost

On 2026-12-22 we compared two standard native builds on Linux x64. The earlier build came from
[`65bcf4d`](https://github.com/seo-rii/pi-scriptc/commit/65bcf4d807f674d1cd386fe9d5dfc35483dee7cd).
Both start one Node host when loading the first dynamic extension.
[`word-count`](../extensions/static/word-count.ts) registers a tool and changes the system prompt
for the first model request. The new host preserves that behavior, initializes Pi modules only
when an extension imports them and enables Node's compile cache.

Each mode ran 2 warmups and 20 measured iterations in alternating order. Each iteration started a
fresh process, called `word_count` once, received an answer and exited. Peak RSS includes the
dynamic extension host.

| Mode | Median / p95 time (ms) | Median / p95 peak RSS (MiB) |
| --- | ---: | ---: |
| Stock Pi | 1004.45 / 1267.35 | 119.28 / 134.67 |
| Previous dynamic loader | 1119.83 / 1377.97 | 178.00 / 179.98 |
| Previous loader with only `NODE_COMPILE_CACHE` enabled | 833.05 / 914.55 | 163.91 / 166.32 |
| Lazy module initialization and compile cache | 342.55 / 453.59 | 136.41 / 138.32 |
| Precompiled native extension | 95.75 / 127.90 | 61.82 / 62.79 |

The changes cut median elapsed time by **69.4%** and median peak RSS by **23.4%** for dynamic
extensions. The updated loader was faster than stock Pi in all 20 runs. Its median peak RSS
was 17.13 MiB higher than stock Pi's. The
[run order and raw samples](benchmarks/2026-12-22-linux-x64-dynamic-host.json) include hashes
of the worker and host before and after the changes.

We also tested an empty cache and extensions that import Pi APIs directly. Each row covers
2 warmups and 12 measured iterations per mode. Each cell shows median time (ms) followed by
median peak RSS (MiB).

| 1 tool call | Stock Pi | Previous dynamic loader | Updated dynamic loader |
| --- | ---: | ---: | ---: |
| `word_count`, empty cache on every run | 1903.36 / 160.47 | 1404.23 / 198.08 | 1007.12 / 182.77 |
| `hello`, warm cache | 1195.42 / 119.58 | 1495.10 / 179.17 | 934.13 / 160.92 |
| `todo`, warm cache | 1147.13 / 120.37 | 1041.78 / 179.17 | 570.71 / 145.88 |

`hello.ts` imports `pi-ai` and `pi-coding-agent` and returns a greeting. `todo.ts` uses `pi-ai`,
`pi-tui` and TypeBox and reads the history when the session starts. The test added one task
and checked the return value and the list. The updated loader was faster than stock Pi in
all 36 runs across the three workloads. The cost of importing Pi APIs varies by extension.
For `hello`, the updated loader's p95 was 1821.51 ms. With 12 samples, p95 is the slowest run.

The machine used an AMD EPYC 7B12 with Node 24.24.0, Pi 1.10.0 and scriptc 0.5.2. The same
[local harness](../test/conformance/harness.mjs) ran one worker at a time and varied the order of
the modes. For each run it checked the 2 model requests, tool input and return value, answer,
events, number of child hosts and whether the run created cache files. Only the `previous-cache`
configuration in the first table set `NODE_COMPILE_CACHE` for the previous worker.
The second table uses the unmodified `hello.ts` and `todo.ts` examples from Pi's
`packages/coding-agent/examples/extensions/`.

### Three modes on the standard build (2026-12-22)

A separate [plugin benchmark](#plugin-benchmark) used the same standard build. Each configuration
ran 2 warmups and 30 measured iterations. Stock Pi and the dynamic loader used the same TypeScript
file. The precompiled mode selected the same extension built into the native worker. The two
native columns share a single control with plugins disabled.

Each cell shows **median / p95** response time. In JSON mode the timer ran from process startup
to exit. For RPC it ran from just before writing each prompt to standard input until the
corresponding `agent_settled` event arrived. Each mode produced 150 follow-up RPC samples.

| Workload | Stock Pi (ms) | Dynamic (ms) | Precompiled (ms) |
| --- | ---: | ---: | ---: |
| Plugins off | 750.71 / 934.88 | 75.47 / 111.91 | 75.47 / 111.91 |
| Prompt change only | 819.12 / 911.02 | 257.95 / 345.14 | 75.99 / 111.10 |
| 1 tool call | 1042.48 / 1542.70 | 336.19 / 490.07 | 98.37 / 154.15 |
| 1 tool call, empty cache | 1502.00 / 1785.76 | 869.49 / 1185.55 | 90.01 / 145.93 |
| 2 plugins | 886.27 / 1545.69 | 276.88 / 441.91 | 93.73 / 170.28 |
| First RPC request | 1026.10 / 1806.77 | 280.52 / 604.62 | 93.33 / 160.96 |
| RPC requests 2–6 | 31.85 / 62.44 | 21.95 / 46.78 | 17.71 / 37.99 |

The next table shows **median / p95** peak RSS per run. For RPC, each session contributes
one peak across all six prompts.

| Workload | Stock Pi (MiB) | Dynamic (MiB) | Precompiled (MiB) |
| --- | ---: | ---: | ---: |
| Plugins off | 113.09 / 116.49 | 59.68 / 59.81 | 59.68 / 59.81 |
| Prompt change only | 114.89 / 119.84 | 135.00 / 137.05 | 59.89 / 61.05 |
| 1 tool call | 122.32 / 136.45 | 136.49 / 138.62 | 61.80 / 62.82 |
| 1 tool call, empty cache | 162.14 / 172.62 | 183.65 / 185.13 | 61.82 / 62.80 |
| 2 plugins | 129.79 / 138.78 | 137.17 / 140.07 | 61.90 / 62.93 |
| All 6 RPC turns | 133.97 / 139.32 | 138.55 / 140.48 | 63.44 / 63.50 |

The harness verified 1,860 local model requests across [510 measured runs](benchmarks/2026-12-22-linux-x64-plugins.json),
excluding warmups. Each worker used one Node host even with two dynamic extensions or six RPC
turns. With plugins disabled or only precompiled extensions active, the worker started no host.
The 1-minute load average was 15.68 at the start and 15.01 at the end. The
[workloads and checks](#workloads-and-checks) below describe the inputs and validation for both experiments.

The updated worker and extension host had the same hashes in both measurements. For stock Pi,
the depth of the temporary build directory affected relative paths and chunk names in the
bundle. All 93 CLI files matched after normalizing those two differences.

### PGO results before the host changes (2026-12-21)

For a single call to the same [word-count extension](../extensions/static/word-count.ts) in a
fresh process, **the precompiled extension was 10.69× as fast as stock Pi and 10.99× as fast as
dynamic loading**. Its median peak RSS was 68.6% and 76.7% lower, respectively. Reusing the RPC
process reduced the gap in median response time between dynamic and precompiled extensions to
**4.73 ms**. Precompiling frequently used extensions that rarely change can reduce both startup
time and memory use. For extensions installed after the build, load them dynamically and keep
the worker running.

| Mode | Invocation | Where the plugin runs |
| --- | --- | --- |
| Stock Pi | Stock Pi 1.10.0 CLI with `-e word-count.ts` | Jiti loads it in the CLI's Node process |
| Dynamic | PGO native worker with `-e word-count.ts` | Jiti loads it in a separate Node process |
| Precompiled | Same PGO worker with `--static-extensions word-count` | Code compiled into the native executable |

The stock runs used Pi's full distribution CLI. The Node worker built by this repository launches
a separate Node process when given `-e`. To isolate **the effect of the plugin loading method**,
compare dynamic and precompiled modes, which use the same executable.

#### Response time

Each cell shows **median / p95**. JSON mode covers the lifetime of a fresh process. RPC timing
starts just before writing each prompt to standard input and ends when the corresponding
`agent_settled` event arrives. With plugins off, both native columns show the same control.

| Workload | Stock Pi (ms) | Dynamic (ms) | Precompiled (ms) |
| --- | ---: | ---: | ---: |
| Plugins off | 931.70 / 1601.17 | 92.00 / 171.09 | 92.00 / 171.09 |
| Prompt change only | 978.07 / 1747.28 | 1099.50 / 1577.22 | 84.58 / 195.91 |
| 1 tool call | 1042.67 / 1270.40 | 1072.40 / 1530.43 | 97.57 / 140.28 |
| 1 tool call, empty cache | 1650.56 / 2086.73 | 1313.77 / 1620.71 | 94.98 / 140.39 |
| 2 plugins | 1020.88 / 1402.72 | 1043.69 / 1334.20 | 96.66 / 143.54 |
| First RPC request | 957.52 / 2054.52 | 1058.93 / 2252.86 | 74.52 / 119.60 |
| RPC requests 2–6 | 24.85 / 55.70 | 19.87 / 35.95 | 15.14 / 28.85 |

For a single tool call, dynamic loading was faster than stock Pi in 25 of 60 runs with a warm
cache and in 55 runs with an empty cache. The precompiled extension was fastest in every run
under both conditions. For follow-up RPC requests we paired prompts by round and position
within the round. Of 300 requests, the precompiled extension was faster than stock Pi on 252
and faster than dynamic loading on 220.

#### Peak RSS

Each cell shows **median / p95 peak RSS** observed from process startup to exit. Dynamic
loading used one Node host even with two plugins or six RPC requests. The totals include that
host's memory.

| Workload | Stock Pi (MiB) | Dynamic (MiB) | Precompiled (MiB) |
| --- | ---: | ---: | ---: |
| Plugins off | 109.76 / 113.60 | 32.43 / 34.13 | 32.43 / 34.13 |
| Prompt change only | 110.16 / 114.54 | 157.44 / 159.77 | 35.58 / 36.97 |
| 1 tool call | 115.95 / 128.80 | 156.70 / 159.32 | 36.44 / 37.58 |
| 1 tool call, empty cache | 158.04 / 173.66 | 175.66 / 177.61 | 36.70 / 37.53 |
| 2 plugins | 121.99 / 132.69 | 157.14 / 159.05 | 37.91 / 38.57 |
| All 6 RPC turns | 132.86 / 135.85 | 157.24 / 158.80 | 37.51 / 37.70 |

For the prompt-only workload, we calculated the difference from the native control in each
round. Dynamic loading added a median of 994.56 ms and 124.88 MiB of peak RSS. Precompilation
added 3.24 MiB of peak RSS. With precompilation enabled the worker was faster in 31 of 60 rounds,
so there was no clear timing difference from the run with plugins disabled.

#### Workloads and checks

- `hook` loads the extension, registers a tool and changes the system prompt via `before_agent_start`.
  The model answers directly without invoking the tool. The stock and native controls use the same
  prompt and reply with plugins disabled.
- `tool` calls `word_count`, sends the result back to the model and receives the final answer.
  `first-use` repeats this workload with empty Jiti and Node caches on every run.
- In `two-plugins`, after `word_count` runs, Pi's `protected-paths` extension blocks a write to
  `example.env`. The harness verifies the block message and checks that the file does not exist.
  This workload makes one more model request than the single-extension case.
- `rpc` invokes `word_count` six times in sequence in one process. Each turn makes two model
  requests. Inputs cover spaces, newlines, Korean text, emoji and an empty string. The benchmark
  times the first turn separately from turns 2–6.
- In a separate functional check, precompiled extensions passed `tool`, `two-plugins` and `rpc`
  in a Linux sandbox without Node or the extension host. The numbers above come from interleaved
  runs of all three modes.

The 2026-12-21 measurements used Linux x64 with 8 logical CPUs on an AMD EPYC 7B12, Node 24.24.0,
Pi 1.10.0 and scriptc 0.5.2. Each configuration ran 2 warmups and 60 measured iterations.
The [raw samples](benchmarks/2026-12-21-linux-x64-plugins.json) include time, memory, run order
and input hashes for 1,020 measured runs. The harness verified 3,720 local model requests.
The shared machine's 1-minute load average was 19.95 at the start and 23.98 at the end.
Run order alternated within each workload. Load varied between workloads, so subtracting two rows
cannot reliably isolate the cost of the second plugin. Timings exclude build time and response
time from external models. See [how to reproduce the plugin benchmark](#plugin-benchmark).

## Running without Node

A separate test ran the PGO worker in a Linux sandbox without the Node executable, the Node
bundle or the dynamic extension host. For ordinary requests and tool workloads we timed the
process from startup to exit. For RPC we timed each follow-up request in the same process.
RSS measures the size of the pages the operating system keeps in physical memory. The table
shows the median and p95 of the peak RSS observed in each run.

| Workload | Timing samples | Median / p95 time (ms) | Median / p95 peak RSS (MiB) |
| --- | ---: | ---: | ---: |
| `print` | 40 | 76.81 / 111.89 | 33.16 / 34.97 |
| `basic-static-tool` | 40 | 95.48 / 137.79 | 39.02 / 39.66 |
| `file-tools` | 40 | 107.28 / 140.01 | 36.63 / 38.01 |
| `session-continue` | 40 | 189.04 / 349.90 | 34.82 / 35.77 |
| `rpc-warm` | 200 | 11.56 / 24.49 | 35.16 / 35.97 |

The [sandbox samples](benchmarks/2026-12-21-linux-x64-pgo-no-node.json) used the same PGO
executable as the three-build comparison. All 210 runs passed the functional checks, including
2 warmups and 40 measured iterations per workload. The 1-minute load average was 20.50 at
the start and 20.93 at the end. The results differ from the interleaved runs above because the
tests ran at different times under different loads. None of these five workloads uses dynamic
extensions, so the native worker can also run them outside the sandbox without starting Node.

## Node bundle vs native worker

We alternated the Node bundle and the PGO worker built from the same source. Median time for a
single request was 645.14 ms on Node and 109.34 ms on the native worker. Both workers run
dynamic extensions in a separate Node process. With dynamic extensions, the native worker's
median peak RSS was 168.50 MiB, up from 34.39 MiB for a single request.

Each pair of values shows **median / p95**. The last column shows the percentage reduction in
median peak RSS for the native worker relative to Node.

| Workload | Node (ms) | Native (ms) | Speedup | Node peak RSS (MiB) | Native peak RSS (MiB) | RSS reduction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `print` | 645.14 / 1380.23 | 109.34 / 183.19 | 5.90× | 85.00 / 86.90 | 34.39 / 35.77 | 59.5% |
| `basic-static-tool` | 709.22 / 943.90 | 117.57 / 186.27 | 6.03× | 105.99 / 110.30 | 38.83 / 40.33 | 63.4% |
| `file-tools` | 705.07 / 817.80 | 114.73 / 142.31 | 6.15× | 107.27 / 110.58 | 37.33 / 38.67 | 65.2% |
| `session-continue` | 1092.01 / 1311.44 | 160.42 / 220.02 | 6.81× | 84.68 / 88.35 | 35.49 / 36.85 | 58.1% |
| `dynamic-edge-cases` | 1897.39 / 2233.24 | 1240.49 / 1443.92 | 1.53× | 223.23 / 226.71 | 168.50 / 170.62 | 24.5% |
| `rpc-warm` | 21.35 / 54.98 | 9.26 / 16.67 | 2.31× | 105.24 / 108.38 | 35.24 / 35.51 | 66.5% |

The [raw paired samples and build details](benchmarks/2026-12-21-linux-x64-pgo-rss.json)
come from the same Linux machine with Node 24.24.0. All 252 pairs, including warmups, passed
the functional checks. The native worker used less peak RSS in all 240 measured pairs.
The 1-minute load average was 20.93 at the start and 19.22 at the end. The mock server
implementations and run order differed between this experiment and the sandbox run. Node
availability alone cannot explain the timing differences.

## How memory is measured

The [Pi 1.12 extension training comparison](#reproducing-the-extension-training-comparison) and the
[native plugin comparison](#separately-compiled-plugins) measure time and memory in separate passes.
The Linux x64 [memory probe](../bench/plugin-pgo/memory.py)
reads `smaps_rollup` for the worker and its host. It checks `kcmp(KCMP_VM)` before and after
reading each child, counts a shared address space only once and discards observations that cross
an exec or exit. A newly spawned child can briefly share the parent's entire address space.
Summing both PIDs then double-counts the worker. The raw sum is retained as `RawRss`.

Each memory run records the largest simultaneous RSS total observed, and separately the largest
proportional set size (PSS) total. RSS can count a shared library once per distinct address space.
PSS apportions shared pages among their users, including other programs running on the machine.
The probe pauses for 3 ms after each sample. To cover short calls, the local model waits for one
extra snapshot at every request in memory runs only. Brief peaks can still be missed. Neither the
sampler nor the fixture server contributes to the totals. The optional child CPU counter only
includes reaped processes, which can omit a host at RPC shutdown.

For the earlier tables, the Linux harness reads `VmRSS` from each process's `/proc/<pid>/status` every 5 ms, from
just after worker startup until exit. It follows the child PIDs of every thread and sums the
RSS of the worker and its live descendants at each sample, counting each PID once. The total
includes the Node process for dynamic extensions and excludes the harness and mock server.
Shared pages can count once per process, and brief peaks can fall between samples.

- The harness records 1 peak RSS sample per run of each workload. The PGO plugin tables use 60
  samples per configuration, the native build table uses 40 and the 500-turn session table uses 6.
- Saving and resuming a session use separate processes at different times. The reported peak is
  the larger of the two process peaks.
- RPC memory covers the first request through the end of the session. Only the follow-up latency
  statistics omit the first request.
- In the JSON reports, `peakRssKiB` holds `samples`, `median` and `p95` in KiB. The tables divide
  those numbers by 1024 to show MiB. On platforms other than Linux, the Node bundle comparison
  and plugin benchmarks record only timings and set `memory` to `null`.

## Earlier measurements

The pre-optimization results [without Node](benchmarks/2026-12-21-linux-x64-no-node.json) and
[against Node](benchmarks/2026-12-21-linux-x64-rss.json) were published in
[`4a5c26b`](https://github.com/seo-rii/pi-scriptc/commit/4a5c26bed8d43cba5e2541015bfbba3dcabd3ee3).
The three-build comparison above reran that same executable as the baseline.

### Timings before RSS sampling

These samples came from earlier the same day, before the harness collected memory data.
The timings in the experiments above include the cost of reading RSS.

For a single request in a fresh process, the native worker saved about 518 ms at the median.
For a follow-up request to a running RPC worker, the gap was 3.53 ms. Both workers used a
separate Node process for dynamic extensions.

| Scenario | Samples per runtime | Node median / p95 (ms) | Native median / p95 (ms) | Speedup | Pairs where native was faster |
| --- | ---: | ---: | ---: | ---: | ---: |
| `print` | 40 | 646.64 / 924.65 | 128.96 / 183.67 | 5.01× | 40/40 |
| `basic-static-tool` | 40 | 764.64 / 967.53 | 162.74 / 288.80 | 4.70× | 39/40 |
| `file-tools` | 40 | 731.29 / 1045.16 | 157.66 / 213.64 | 4.64× | 40/40 |
| `session-continue` | 40 | 1409.16 / 1686.92 | 252.29 / 357.73 | 5.59× | 40/40 |
| `dynamic-edge-cases` | 40 | 2230.52 / 3868.79 | 1536.26 / 2045.43 | 1.45× | 40/40 |
| `rpc-warm` | 200 | 15.39 / 35.73 | 11.86 / 25.08 | 1.30× | 133/200 |

At [`b31b218`](https://github.com/seo-rii/pi-scriptc/commit/b31b218e042f2fb57ef53fb34f589d711c03a21d),
we ran `npm run bench -- --runs 40 --warmup 2` with Pi 1.10.0 (`06e5d1f818cc`), scriptc 0.5.2
and Node 24.24.0. The shared AMD EPYC 7B12 machine had 8 logical CPUs and a 1-minute load
average of 11.44 at the start and 12.84 at the end. Other jobs on the machine affected absolute
timings. In the [raw samples and build details](benchmarks/2026-12-21-linux-x64.json),
values at the same index in the two arrays form a pair. For RPC, each pair matches the
request at the same position in the same round.

All 252 pairs, including warmups, passed the functional checks and output comparisons.
The same artifacts passed all 43 checks in the conformance suite. Normalized results matched
in 10 of 11 scenarios. For `rpc-abort`, cancellation timing varies, so the harness checked
only that each runtime stopped correctly.

## Reproducing the results

### Reproducing the extension training comparison

Use Linux x64 with readable `/proc`, permission to call `kcmp`, Python 3.11 at `/usr/bin/python3`
and the [PGO build dependencies](../README.md#build). Run the setup through `scripts/stage.mjs`
in each checkout. Use matching Pi sources, compiler, build variant and toolchain for both builds.
Keep the two output directories separate and use the pinned Node version throughout.
The original comparison used `1321dc4` for the reference, `4ac2ad8` for the candidate with
[route-label training](../scripts/train-worker.mjs) and `e907a14` for the benchmark harness.
All three revisions predate the renderer fix.

```bash
# In the reference checkout (1321dc4)
export PATH="$PWD/toolchain/node_modules/.bin:$PATH"
node scripts/build-worker.mjs --pgo --out out/before
export PI_BEFORE="$PWD/out/before"

# In the candidate checkout (4ac2ad8)
export PATH="$PWD/toolchain/node_modules/.bin:$PATH"
node scripts/build-worker.mjs --pgo --out out/after
export PI_AFTER="$PWD/out/after"

# In the benchmark checkout (e907a14)
export PATH="$PWD/toolchain/node_modules/.bin:$PATH"
mkdir -p out
(
  cd bench/plugin-pgo
  node ../../upstream/pi/node_modules/typescript/bin/tsc -p tsconfig.json
  scriptc build native-host.ts --node-islands=off --strip --no-keep-llvm -o ../../out/plugin-host
)
python3 -B test/plugin_pgo_test.py
node --test test/benchmark-plugins.test.mjs test/benchmark.test.mjs
node bench/plugin-pgo/compare.mjs --before "$PI_BEFORE" --after "$PI_AFTER" \
  --adapter out/plugin-host --output out/plugin-pgo.json --runs 40 --memory 20 --warmup 2
python3 -B bench/plugin-pgo/report.py out/plugin-pgo.json
```

The [comparison](../bench/plugin-pgo/compare.mjs) requires two distinct PGO workers with matching
runtime files and build metadata. Use `--self-check` with identical workers to measure noise.
Each output path must be new. The full report is written after all checks pass. An interrupted run
can leave an incomplete `.partial` file containing finished cases. Select a subset with repeated
`--scenario` options. The [report reader](../bench/plugin-pgo/report.py) audits run order, sample
counts and request snapshots. It reports median and nearest-rank p95 times, then changes in medians.
The 95% ranges use 5,000 bootstrap draws of whole forward/reverse round pairs. For RPC, each round
keeps the five follow-ups from the same session together. The faster-round count compares each
session's median follow-up time.

Each configuration has a manifest or CLI preflight and two warmups per measurement pass. The
runner rotates the starting point and reverses every other round. It gives each configuration
separate Node and Jiti caches and resets them before each `first-use` run. All workloads disable
automatic discovery and use fresh agent directories. Stock Pi uses its own distribution entry
point. The [same workload checks](../bench/plugins.mjs) cover each run including warmups, with
the plugin-free controls compared separately. The harness checks the model requests, the hook,
tool results, rejection of a protected write and the normalized event stream.

The [separate native host](../bench/plugin-pgo/native-host.ts) is an experiment. It compiles
the two original extension factories into one executable. For this benchmark only,
`PI_SCRIPTC_NODE` points to that executable and the JS host path points to a missing file.
The executable handles the tested subset of `pi-ext-host/1` and uses the supplied paths to
select compiled factories. It cannot import a new TypeScript extension. Preflight checks the
calls and the Linux probe checks which executable actually runs. The worker manifest labels
the protocol as `node-sidecar` in both external modes. See the
[compiler and ABI experiments](scriptc-findings.md#8-compiling-extensions-separately).

### Plugin benchmark

Install the dependencies using the [build instructions](../README.md#build), then run the
benchmark with Node 22.19 or later. These measurements used Node 24.24.0.

```bash
node scripts/stage.mjs
node scripts/build-worker.mjs
node --test test/benchmark-plugins.test.mjs test/benchmark.test.mjs
npm run bench:plugins -- --runs 30 --warmup 2
```

- To reproduce the 2026-12-21 PGO measurements, add `--pgo` to the build command and use `--runs 60`.
- Use `--scenario` to select one or more of `hook`, `tool`, `first-use`, `two-plugins` and `rpc`.
  Omit it to run them all. The defaults are 2 warmups and 20 measured iterations.
- The [stock CLI build](../scripts/build-stock-pi.mjs) uses unmodified `upstream/pi` sources,
  installed dependencies and the repository's model data in a temporary directory. Node runs
  Pi's distribution entry point, `dist/bundle/cli.js`. Timings exclude the build, mock server
  setup, run metadata checks and output validation.
- Each workload and mode gets a separate temporary directory for its Jiti and Node caches.
  Each executable uses its default caching policy. The stock CLI enables the compile cache
  on startup. The current native worker sets `NODE_COMPILE_CACHE` for the child process when
  launching the dynamic extension host. Without dynamic extensions it never launches the host.
  Only `first-use` starts with an empty cache on every run. The OS file cache stays intact.
  Each run starts with a fresh configuration directory, session persistence disabled and
  automatic extension discovery turned off.
- In all modes `PATH` points to an empty directory. The stock CLI and dynamic host use an
  absolute path to Node. In precompiled mode, the configured paths to Node and the extension
  host both point to nonexistent files. On Linux the RSS sampler also checks child process
  arguments to verify that dynamic mode runs exactly one host and the other modes run none.
- All warmups and measured runs use the [same inputs and checks](../bench/plugins.mjs).
  The harness verifies the number of prompt changes, model requests, tool arguments and results,
  final answer, files and RPC order. It normalizes paths, timestamps and similar fields before
  comparing events. The stock CLI starts a response with empty content, while the worker may
  include the first chunk. For a `pending` assistant `message_start`, the comparison also omits
  just `content` and `responseId`. It compares all streaming chunks and complete messages.
- Each round runs all modes in sequence. The next round reverses the order, and the starting
  mode rotates every two rounds. The report at `out/benchmark-plugins/report.json` includes
  run order, SHA-256 hashes of the builds and inputs, timing samples and peak RSS samples.
  For `rpc`, `firstPrompt` records the first request and `samplesMs` records requests 2–6
  in order for each session.

### Benchmarking without Node

On Linux, follow the [build instructions](../README.md#build). For the final step you can use
`node scripts/build-worker.mjs --native-only`. Add `--pgo` to reproduce the PGO results above.
The benchmark requires Bash, Bubblewrap (`bwrap`), Python 3.11 or later at `/usr/bin/python3`
and support for user namespaces. If you have prebuilt artifacts, the benchmark machine needs
neither Node nor npm.

```bash
python3 -B test/benchmark_no_node_test.py -v
scripts/benchmark-no-node.sh --runs 40 --warmup 2
```

`bwrap` creates a single sandbox, and both the mock server and the worker run inside it with
only loopback networking. The worker gets `pi-native`, `pi-package/` and any `icudt*.dat` files
produced by the build. Its `PATH` points to an empty directory. The `--no-extensions` option
disables automatic loading while still allowing `--static-extensions word-count`. If isolation
fails, the benchmark stops. Timings exclude setup.

The sandbox and the Node bundle comparison use the [same inputs](../test/fixtures/worker-scenarios.json).
The sandbox harness uses the Python standard library to replay OpenAI-compatible streaming
responses. Depending on the workload, it verifies request counts, answers, tool results, files,
sessions and RPC order. Source extensions require Node. To include a separately compiled plugin,
build word-count and pass its directory first. This adds the workload `basic-native-plugin`.

```bash
npm run plugin -- build word-count -o out/plugins/word-count
scripts/benchmark-no-node.sh --plugin "$PWD/out/plugins/word-count" --runs 40 --warmup 2
```

The default report is `out/benchmark-no-node/report.json`. With `--plugin` the file is `plugin.json`.
The options `--runs`, `--warmup`, `--scenario` and the environment variable `PI_SCRIPTC_OUT` work as
in the Node comparison below.

On Linux x64 with `kcmp` and `smaps_rollup`, `--plugin` uses the [memory probe](#how-memory-is-measured)
for all selected workloads. Each has `--runs` timed runs after warmup and the same number of separate
memory runs. The probe checks the plugin executable and takes a snapshot at every model request.
`peakRssKiB` counts each address space once, `peakRawRssKiB` sums all PIDs and `peakPssKiB` apportions
shared pages. Each entry in `memorySamples` includes worker and host peaks and the number of observations
with a shared address space (`duplicateVM`). The peaks may occur at different times.

When the probe is unavailable the harness warns and marks `memory.separatePass` as `false`.
Those runs and older sandbox results use the 5 ms process-tree sampler. Its raw RSS can count the
worker twice during a spawn.

### Comparing the baseline, standard and PGO builds

Save the entire `native/` directory from the baseline build at `out/before/native/`, then
prepare the updated source. Build the standard and PGO workers from the same source into
separate empty output directories. Run these commands on Linux.

```bash
node scripts/stage.mjs
node scripts/build-worker.mjs --native-only --out out/regular
node scripts/build-worker.mjs --native-only --pgo --out out/pgo
scripts/benchmark-no-node.sh --compare-builds out/before out/regular out/pgo --runs 40 --warmup 2
scripts/benchmark-no-node.sh --compare-builds out/before out/regular out/pgo --catalog-size 500 --scenario print --runs 40 --warmup 2
scripts/benchmark-no-node.sh --compare-builds out/before out/regular out/pgo --rpc-turns 500 --runs 6 --warmup 1
```

Put `--compare-builds` first, followed by the output directories for the baseline, standard
and PGO builds, in that order. Each round runs all three workers in sequence. The next round
reverses the order, and the starting worker rotates every two rounds, cycling through all six
permutations. Over an even number of rounds, any two workers run in each order equally often.
The first measured round always runs the baseline, standard and PGO
builds in that order. The harness works backward from this order to schedule the warmups.

The harness checks the Pi version and commit and the scriptc version across all three workers.
The standard and PGO builds must also have matching stage digests and ICU data. The harness
warns if you pass the same executable more than once. Check the SHA-256 hashes and build logs
as well, since the argument names alone cannot establish which build flags were used. The report
goes to `out/benchmark-no-node/comparison.json`. Alongside elapsed time and peak RSS, it records
the sum of user and system CPU time for the worker in each round, using Linux
`getrusage(RUSAGE_CHILDREN)`. The mock server runs in a thread of the harness process, so its
CPU time is excluded from the worker's total.

`--catalog-size` sets the number of models for a single provider in `models.json`. The default
is 1. Setting it to 500 adds 499 copies of the default model with distinct IDs, then sends the
same request to the same model. Timings exclude file generation and include the worker reading
and validating the configuration. The comparison writes `comparison-500-models.json`. For a
single build, the report is `report-500-models.json`.

`--rpc-turns 500` sends 500 requests in sequence to one process. Unless you select other
scenarios, only `rpc-warm` runs. Each prompt and reply contains a sequence number followed by
128 Latin letters. On each request, the mock server checks every prompt and reply in order,
then retains only the latest prompt and the check result. Request timings include this comparison.
No login or external API is required. The mock responses report fixed token usage, so this test
does not measure how quickly a real model exhausts its context window or how long automatic
compaction takes.

Latency statistics omit the first request of each run. CPU time and peak RSS cover the first
request through shutdown. With 6 measured runs, each build yields 2,994 latency samples and
6 samples each for CPU time and peak RSS. In `comparison-500-turns.json`, `samplesMs` stores
timings in execution order. Split the array into blocks of 499 to see how latency changes
with conversation length in each session. Single-build results go to `report-500-turns.json`.

### Comparing against the Node bundle

Install the dependencies using the [build instructions](../README.md#build), then rebuild
both workers together.

```bash
node scripts/stage.mjs
node scripts/build-worker.mjs --pgo
node --test test/benchmark.test.mjs
npm run bench -- --runs 40 --warmup 2
```

For a quick check, select a subset of scenarios.

```bash
npm run bench -- --warmup 0 --runs 1 --scenario print --scenario rpc-warm
```

- `--runs` sets the number of measured pairs per scenario. The default is 20 and the minimum is 1.
  `--warmup` sets the number of warmup pairs. The default is 2 and the minimum is 0.
- Omit `--scenario` to run all six scenarios. Use `npm run bench -- --help` to list their names.
- If you built with `--out <dir>`, set `PI_SCRIPTC_OUT` to the same directory for the benchmark.
- A successful run replaces `out/benchmark/report.json`. It records raw timings (ms), median,
  p95 and speedup, along with host details, executable sizes and SHA-256 hashes, the Pi version
  and commit, the scriptc version and the stage digest.

## Timing boundaries for the Node bundle comparison

| Scenario | What one sample includes |
| --- | --- |
| `print` | Start a fresh process, run `-p` once, print the reply and exit |
| `basic-static-tool` | Run the precompiled word count extension and the built-in file reader |
| `file-tools` | Create, edit and reread a file, excluding the shell delay in the conformance test |
| `session-continue` | Sum the times for two processes, one saving the session and one resuming it with `--continue` |
| `dynamic-edge-cases` | Load a dynamic extension in a Node sidecar, handle tools and events and call the model from the extension |
| `rpc-warm` | Send 6 requests in sequence to one process, discard the first and time requests 2–6 individually |

For the first five scenarios, a monotonic clock measures from just before process creation until
the output streams close after exit. Timings include writing the worker's run metadata file
and communicating with the local model. They exclude test directory and server setup and result
validation. The OS file cache stays intact. For `rpc-warm`, the timer starts just before writing
each request to standard input and stops when the harness reads its `agent_settled` event.
With the defaults, each runtime yields 20 samples per fresh-process scenario and 100 RPC samples
across 20 processes. RPC samples from the same process share conversation history.

## Interpreting and validating the results

The two runs in a pair execute sequentially. Node runs first in the first measured pair, and
the order alternates thereafter. For an even number of samples, the median is the mean of
the two middle values. The p95 is the value at position `ceil(0.95 × sample count)` in ascending
order, counting from 1. Speedup is the Node median divided by the native median. A value
greater than 1 means the native worker was faster. With small samples, a few slow runs can
have a large effect on p95.

Every run, including warmups, must pass its scenario checks. The harness normalizes and
compares events, model requests, files and sessions from both runtimes using the
[same method as the conformance suite](../test/conformance/harness.mjs). It also checks the
exit code, runtime, Pi version and commit, scriptc version and stage digest. The digest covers
only the staged source, including Pi patches and overlays, so rebuild both artifacts together
after changing worker or extension code. On failure the benchmark exits with code 1 and keeps
the last successful report.
