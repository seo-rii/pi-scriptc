# Minimal compiler probes C01–C12

Each probe is a small, deterministic TypeScript program that isolates one aspect of the language or runtime.
We build and run **the same entry point** with Node (an esbuild bundle) and scriptc 0.5.2 (a native executable),
then compare stdout. Each observation takes one line of JSON. The formatter sorts object keys to avoid the
known difference in key order (D2), where the native runtime writes declared members first.

```bash
node scripts/run-probes.mjs [name-filter...]     # Runs scripts/compare.sh once per matching probes/c*.ts file
upstream/pi/node_modules/.bin/tsc --noEmit -p probes/tsconfig.typecheck.json
```

- The first line of each file declares the expected result with `// expect: identical` (the default),
  `// expect: build-fails SC8005` or `// expect: diverges <reason>`. The runner reports PASS when the observed
  result matches that declaration. A known difference or a specific build failure can be a passing result.
- `out/probes/report.json` records the expected and actual result, exit status, diagnostic codes and first lines
  of `compare.sh` output for each probe. The traces are in `out/traces/<probe>.{node,native}.jsonl` and the build
  logs are in `out/native/<probe>.build.txt`.
- The original results came from three runs of `run-probes.mjs` on x86_64 Linux with scriptc 0.5.2 and the
  toolchain's Node 24.24.0. All 14 probes matched their declarations on every run, and the trace files were
  byte-for-byte identical across runs. The suite now also includes C06b, bringing the total to 15.

## Results

| Probe | What it tests | Expected | Observed |
| --- | --- | --- | --- |
| C01 `c01-async-generator` | Async generator `next`, `return` and `throw`, yield order, `finally` (including `await` inside it), state after completion, `yield*` delegation, `return` and `throw` before the first step, multiple pending `next()` calls | identical | **Match** (10 lines) |
| C02 `c02-promise-microtask` | Order of synchronous code, `then`, `queueMicrotask`, `nextTick` and timers, interleaved async functions, timing of thenable adoption, rejection propagation, `finally`, synchronous throws in `async` functions, `all`, `allSettled`, `race`, `any` (`AggregateError`), `return` versus `return await`, `unhandledRejection` | identical | **Match** (9 lines) |
| C03 `c03-abort-signal` | Listeners added before and after abort, `onabort`, `once`, removed listeners, repeated abort (first reason retained, listener called once), default and custom reasons, `throwIfAborted`, throwing listeners, preventing a tool from starting with an already aborted signal, abort during execution, `AbortSignal.any` and `AbortSignal.timeout` | identical | **Match** (7 lines) |
| C04 `c04-tool-callbacks` | Tool registry results, synchronous and asynchronous exceptions, reentrancy (a tool calling a tool), update order for parallel calls, function identity (prototype methods, arrow fields and Set/Map keys), `this` in detached methods, unregistering during dispatch | identical | **Match** (7 lines) |
| C05 `c05-json-assertions` | Missing legacy fields in `JSON.parse(line) as Entry`, `null`, `??` and `\|\|`, `in`, invalid JSON (SyntaxError), stringify rules, `__proto__` keys, revivers and large integers | diverges | **Differs** (D-C05). Six of 12 entries throw a TypeError in the native build. The other 41 lines match. |
| C06 `c06-object-identity` | `===`, mutation through aliases, copies via spread and `structuredClone`, identity in containers, object keys in WeakMap/WeakSet/Map, argument mutation, `Object.is` and writes to frozen objects | identical | **Match** (7 lines) |
| C06b `c06b-layout-copy` | Whether storing a filtered array in an event field preserves its identity and makes in-place edits visible through the original variable | diverges | **Differs** (D-C06b). The native build copies the filtered array. Both builds preserve the identity of a plain array literal. |
| C07 `c07-typebox-schema` | The actual `typebox` 1.3.27 package, using Pi's `Type` builders, `Compile` from `typebox/compile` and `Value` from `typebox/value`. Covers unions, optional fields, `additionalProperties: false`, nested error paths, Record, Integer, Parse, Clean, Default and Create. | identical | **Match** (41 lines, including error `keyword`, `instancePath`, `schemaPath`, `message` and `params`) |
| C08 `c08-utf8-sse` | `TextDecoder` with `stream:true` at every split point and one byte at a time, truncated tails, fatal mode, BOM, Pi's `SseDecoder` at every split point and one byte at a time, events without a final newline, Pi's `parseStreamingJson` and `parseToolCallArguments`, `TextDecoderStream` | diverges | **Differs** (D-C08). The other 7 lines match. |
| C09 `c09-child-process` | `exit` and `close` order, stdout/stderr, exit codes, large output, stdin, SIGTERM on timeout, grandchildren (killing only the shell versus the process group with `kill(-pid)`), spawn failure, signal termination as reported by the shell (137). Prints `{"step":"skip"}` on win32. | diverges | **Differs** (D-C09). The other 7 lines match. |
| C10 `c10-modules` | Module evaluation order, live bindings and namespaces, dynamic imports with a string literal (single evaluation, same namespace, shared singleton state, default export, class identity), dynamic import of a missing module, shape of `import.meta` and `process.argv` (booleans only) | diverges | **Differs** (D-C10). The other 4 lines match. |
| C11 `c11-worker-threads` | Message round trips, `workerData`, exit codes and exceptions for a worker with `eval: true` | build-fails SC2020 | **Native build rejected** at two sites with `SC2020 'this Worker entry point' ... has no scriptc lowering yet`. The hint reads `the worker entry must resolve to a statically compiled source file`. |
| C11b `c11b-wasm` | Validation and instantiation of an inline Wasm module, calls to imported functions, i32 overflow, data segments, traps (RuntimeError), `Memory.grow`, LinkError and CompileError | diverges | **Differs** (D-C11b). The other 4 lines match. |
| C12 `c12-island-bridge` | Importing a `.ts` module at runtime with `jiti`, as Pi's extension loader does. This requires a Node island. | build-fails SC8005 | **Native build rejected** with `SC8005 this program calls into Node.js (@scriptc/node), but no libnode pack is installed`. The hint names `jiti` as the island module. |
| C12b `c12b-create-require` | Using `createRequire` to load a built-in module (`node:path`) and a CommonJS-only package (`ms`) | build-fails SC2013 | **Native build rejected** with `SC2013 cannot compile npm package 'ms' statically: its implementation is not part of the compiled module graph`. |

We also ran the three probes with rejected native builds directly in Node. C11 sent four messages, one with
`ready: true` and three with the inputs 1, 2 and 3 and their doubled values. It exited with code 0. Its throwing worker reported
`RangeError:in worker` and exited with code 1. C12 printed
`{"name":"c12-plugin","result":{"sum":6,...},"sameModule":false,"sameFactory":true}` and C12b printed
`{"join":"b/c","twoHours":7200000,...}`. There was no native output to compare for these probes.

## Differences in the native build

### D-C05 The native runtime checks `JSON.parse(text) as T`

Node erases the assertion and passes the value through. The native runtime throws
`TypeError: expected <type> at $.<path>, got <type>` when the parsed value has the wrong shape for `T`.

| Input | Node | Native |
| --- | --- | --- |
| Missing required field (`parentId`) | Accepted as `undefined` | `expected null \| string at $.parentId, got undefined` |
| `null` for `usage?: Usage` | Accepted | `expected object \| undefined at $.usage, got null` |
| String for `tags: string[] \| null` | Accepted | `expected array \| null at $.tags, got string` |
| Number for `string \| null` | Accepted | `expected null \| string at $.parentId, got number` |
| String for nested field `usage.input: number` | Accepted | `expected number at $.usage.input, got string` |
| `"other"` for `type: "message"` | Accepted | **Accepted** (string literal values go unchecked) |
| Only an additional undeclared field (`extra`) | Accepted | Accepted |

Reading the same lines as `unknown` and narrowing the values explicitly gives identical results in both builds.
See the [minimal reproduction](../test/scriptc-repros/json-parse-as-checked-cast.ts).

At the time of the probe, Pi's `.stage/pi/packages/*/src` tree had 37 instances of `JSON.parse(...) as Type`
where the type name started with a capital letter. In `session-manager.ts`, `parseSessionEntries` and
`parseSessionEntryLine` caught exceptions and skipped the offending line. Older session entries that no
longer match the current type could therefore disappear silently in the native build. **This was an inference
from the probe. We did not test that scenario with a session file in this experiment.**

### D-C06b Converting an array to a different layout copies it

The probe assigns the result of `filter()` to `event.messages` and calls a handler that pushes another
message onto that array. In Node, both `event.messages` and the original variable have length 2. In the
native build, `event.messages` has length 2 and the original still has length 1. With a plain array literal,
both runtimes preserve the reference. See sections 1.5 and 1.6 of the
[compiler findings](scriptc-findings.md#15-storing-an-array-in-a-field-with-a-different-layout-copies-it-sc6001).

### D-C08 Error text from Pi's `parseToolCallArguments("[1]")`

The checked cast in D-C05 also affects Pi's `parseJsonWithRepair<T>`, which uses `JSON.parse(json) as T`.
For array arguments, the native build puts `expected null | object at $, got array` in `argumentsError`,
the text the model sees. Pi's own message is `Tool arguments must be a JSON object`. Both builds return
`arguments: {}` and report an error.

For syntax errors, the native runtime reproduced V8's messages exactly, including `Unexpected end of JSON input`
and `Expected property name or '}' in JSON at position 1 (line 1 column 2)`. UTF-8 decoding across chunk
boundaries, `SseDecoder` (zero mismatches at every split point) and partial JSON all matched.

### D-C09 Timing of `close` after a spawn failure

When the command or working directory is missing, both builds emit `error` (ENOENT) followed by `close`
(code -2). Node emits `close` on the next tick. The native runtime has already emitted `close` by the time
the Promise continuation in the `error` handler runs. The probe's `closeSeenByContinuation` is `false` on
Node and `true` on native. See the [minimal reproduction](../test/scriptc-repros/spawn-error-close-same-tick.ts).

The `exit` → `close` order, output, SIGTERM handling and status 137 all matched. Killing the process group
terminated the grandchild in both builds. Killing only the shell left the grandchild running.

### D-C10 The shape of `process.argv` and `import.meta.url`

| Value | Node bundle | Native |
| --- | --- | --- |
| `argv[0]` | Absolute path to Node | `"scriptc"` |
| `argv[1]` | Absolute path to the script | Path as invoked (`./out/native/c10-modules`, or just the name when resolved via `PATH`) |
| `import.meta.url` | The running bundle at `out/node/c10-modules.mjs` | **Path to the `.ts` source at build time** (`import.meta.dirname` also points to the source directory) |

Each build reported absolute paths for `execPath` and `cwd`. Module evaluation order, singleton behavior and
dynamic imports matched, including `ERR_MODULE_NOT_FOUND` for a missing module. See the
[minimal reproduction](../test/scriptc-repros/argv-import-meta-shape.ts). Code that uses `import.meta.url`
to locate files beside a native executable ends up looking in the source tree on the build machine.

### D-C11b `WebAssembly.Memory` has no `grow()` method

The native executable runs Wasm. Both builds produced the same results for validation, instantiation, calls
to imports, i32 overflow, data segments, `WebAssembly.RuntimeError` on a trap, `TypeError` in the LinkError
test and `CompileError`. In the native build, both exported memory and `new WebAssembly.Memory()` report
`typeof grow === "undefined"`, so `mem.grow(1)` throws `TypeError: mem.grow is not a function`.
See the [minimal reproduction](../test/scriptc-repros/wasm-memory-grow-missing.ts).

## Other observations

- **C07** reports `true` from `Compile(...).IsAccelerated()` on Node and `false` on native. The native
  runtime uses TypeBox's interpreter in place of the `new Function` JIT. This engine detail goes to stderr
  only and stays out of the comparison. All 41 lines of validation results and errors matched.
- **C03** showed that the `AbortSignal.timeout` timer keeps neither process alive. The first version of the
  probe exited in both builds before printing that step. The current version waits with a referenced guard timer.
- **C02** showed that when execution starts at module scope, `nextTick` runs after Promise jobs in both builds.

## Findings that changed the original plan

- **C11** was intended to demonstrate that `worker_threads` requires a Node island. The actual diagnostic
  in 0.5.2 is SC2020, which means the compiler cannot lower an `eval` worker. In a separate experiment,
  a worker with a file entry point (`new Worker(new URL("./w.ts", import.meta.url))`) **built and ran
  natively**, printing `{"got":42}`. The Node bundle could not locate the worker file via the same relative
  path, so we left this case out of the comparison suite.
- **C12** originally assumed that `createRequire` would produce SC8005. Separate test builds showed that
  the result depends on the import form. `createRequire` with `require("node:path")` built and ran natively
  (`a/b`). So did the ESM import `import ms from "ms"` of a CommonJS package (`7200000`).
  `require("ms")` produced SC2013 (C12b), `require(name)` with a computed specifier produced SC2020,
  `node:vm` produced SC1010 and `jiti` produced SC8005 (C12). `readline.createInterface` compiled,
  but we did not run it.

## Build restrictions encountered while writing the probes

These features were outside the scope of their respective probes. Each workaround has a comment in the source.

| Diagnostic | Trigger | Workaround |
| --- | --- | --- |
| SC1071 | Calling `.next()` with no value on `AsyncGenerator<_, _, string \| undefined>` | Set `TNext` to `unknown` (C01). |
| SC1071 | Calling `.return(undefined)` on a generator with `TReturn` set to `void` | Call `.return()` (C01). |
| SC1090 | `'void' values where 'string' is expected` in a Promise chain containing `.then(() => arr.push(...))` | Specify each callback's return type (C02). |
| SC2020 | Passing an array literal directly to `Promise.any` | Use a `Promise<string>[]` variable (C02). |
| SC2020 | `process.listeners` | Remove the call (C03). |
| SC0001 | TypeScript errors such as `NaN === NaN` also fail the build | Compare variables (C06). |
| SC1010 | When `probes/tsconfig.json` extends `../tsconfig.json`, scriptc cannot resolve the inherited `paths` | Name the file `probes/tsconfig.typecheck.json` so scriptc uses the root tsconfig. |

`probes/webassembly-globals.d.ts` supplies the WebAssembly types that tsc needs because the ES2024 library
and `@types/node` lack these declarations. scriptc does not read this file.

## Files

- [Probe sources](../probes/) from `probes/c01-…ts` through `probes/c12b-…ts`, with helper modules in
  `probes/c10-lib/` and `probes/c12-lib/`.
- [scripts/run-probes.mjs](../scripts/run-probes.mjs) runs probes sequentially and waits whenever at least
  two other scriptc builds are running.
- [Minimal reproductions](../test/scriptc-repros/) include `json-parse-as-checked-cast.ts`,
  `spawn-error-close-same-tick.ts`, `argv-import-meta-shape.ts` and `wasm-memory-grow-missing.ts`.
