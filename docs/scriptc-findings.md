# Findings from compiling Pi with scriptc 0.5.2

These are the issues we encountered while compiling Pi with Node islands disabled in the native profile.
Each entry describes where to reproduce the issue and how pi-scriptc handles it. The findings cover
only the code paths exercised by this repository. Other paths may have additional issues.

## 1. Miscompilations and layout issues

Sections 1.1 and 1.2 describe cases where the native build silently produces a different result. The one in
1.3c ends the process.

### 1.1 Writes disappear when an `Array.map` callback returns different object shapes

When the callback returns object literals with different shapes and the compiler infers its return type,
later writes to a property declared on only one member of the target union **silently disappear** from
elements of the resulting array. In Pi, only the native build lost the `cache_control` marker on OpenAI
tool definitions. Comparing request bodies exposed the difference.

- Reproduce this with [map-literal-layout-write-loss.ts](../test/scriptc-repros/map-literal-layout-write-loss.ts).
  `conv1` loses the write. `conv3` preserves it by declaring the callback's return type.
- Patch 0007 adds the explicit return type `tools.map((tool): OpenAI.Chat.Completions.ChatCompletionTool => …)`.

### 1.2 Async iteration over `FileHandle.createReadStream()` never completes

In the native build, `for await (const chunk of handle.createReadStream())` never yields a chunk.
The event loop drains and the process **exits silently with code 0**. Pi's `read` tool finished without
returning a result.

- Reproduce this with [filehandle-readstream-hang.ts](../test/scriptc-repros/filehandle-readstream-hang.ts).
- Patch 0012 replaces the stream with a `handle.read` loop using 64 KiB chunks. Results matched Node for
  small files, a 200 KB file, a one-byte file and files under `/proc`.

### 1.3 The same interface gets different layouts in different contexts

The native build expanded Pi's `Extension` interface into two layouts. One reduced the return type of
a `toolRenderers` resolver to `unknown`. The other reduced the `onUpdate` parameter of a tool's `execute`
method to `(unknown) => void`. Even a `return` between two functions declared to return `Promise<Extension>`
in the same file failed with SC2002 ("record shapes must match exactly"). This affected `loader.ts`,
27 instantiations of `emit` in `runner.ts` and `resource-loader.ts`. Type strings in diagnostics stop at
4096 characters. To find where the layouts diverged, we compared the expected and actual strings in
the full log and located the first differing character.

- Both truncated types involved aliases (`ToolRenderers`, `ToolInfo`) that used `Pick` on
  `ToolDefinition<any, any, any>`, and a generic with an `any` default (`AgentToolUpdateCallback<T = any>`).
  We could not confirm the cause inside the compiler.
- A small program importing the same types and using the same pattern compiled successfully.
  The result seems to depend on which path in the full graph first encounters the type.
- Patch 0017 spells out the fields of `ToolRenderers` and `ToolInfo` explicitly in place of `Pick`.
  All 31 related errors disappeared. The tsc results stayed the same.

### 1.3b A final `return undefined` after a return inside nested loops

In a function returning `string | undefined` with a value-returning branch inside nested loops, the final
`return undefined` throws `undefined is not representable in the target union` in the native build.
In the full program the issue appeared as SC2003 at the call site.

- Reproduce this with [nested-loop-return-undefined.ts](../test/scriptc-repros/nested-loop-return-undefined.ts).
- The `which` function in cross-spawn-lite returns `""` when it cannot find the executable.

### 1.3c Two union members with the same `type`

When a value is converted to a union at run time, scriptc picks the member by its `type`. If two members
share one `type`, it compares fields for the **whole** union instead and tries the members with the most fields
first. A field declared `any` also matches when it is missing. `AgentSessionEvent` had two
`summarization_retry_attempt_start` members, so a `tool_execution_start` event passed for a
`tool_execution_update`, which has the same fields plus `partialResult: any`. The next `case` on the event then
failed with `a narrowed value does not have the type its narrowing proved` and ended the process. In the native
terminal this happened on **every tool call**. The print, JSON and RPC modes never read those fields.

- Reproduce this with [union-shared-discriminant.ts](../test/scriptc-repros/union-shared-discriminant.ts).
- Patch 0071 merges the two members into one with an optional `reason`. [cli-host.test.mjs](../test/cli-host.test.mjs)
  runs the built-in tools in both terminal modes.
- Of the 78 unions converted this way in the worker's LLVM IR, 27 are compared by fields. This was the only one
  where a missing `any` field let a value pass for an earlier member.

### 1.4 EventEmitter signatures must be unique per event name across the program

scriptc requires one argument tuple per event name across the whole program. Even unrelated EventEmitter
subclasses using `"data"` must agree on the argument types. **Unreachable code counts.** The TUI's
`StdinBuffer` emits `"data"` with a string. Even a barrel import conflicted with the compiler's own
undici shim, which uses `Uint8Array` for `"data"`. The diagnostic
SC2020 ("the event 'data' with conflicting argument types") points only to the shim, leaving the class
that triggered the conflict unidentified.

- Reproduce this with [event-name-signature-program-wide.ts](../test/scriptc-repros/event-name-signature-program-wide.ts).
- Patch 0020 uses `tuiKey` for decoded key sequences in the compiled profile. The extension host
  retains the upstream `data` event. This lets the native build include Pi's `StdinBuffer`,
  `ProcessTerminal` and editor. The [platform adapter](../overlays/pi/packages/tui/src/pi-scriptc/terminal-native.ts)
  skips optional Node addons because scriptc cannot load a computed `.node` path (SC2020).
- Listeners on child stdout, `process.stdin` and values typed as `Readable` accepted strings and
  `Uint8Array` without this conflict.

### 1.5 Storing an array in a field with a different layout copies it (SC6001)

When an array such as the result of `filter()` has a different layout from the field in an object literal,
the native runtime **creates a new array** when converting it to the field's layout. In Node, both names
refer to a single array. In the native build, an in-place edit through the field (`event.messages.push(...)`)
leaves the original variable unchanged.

Pi's extension runner passes `{ type: "context", messages: visibleMessages }` to a handler and reads
edits back through `visibleMessages`. In the native build, in-place edits by a `context` handler
**silently disappeared** for both compiled static extensions and sidecar extensions. The same issue
affected `event.entries` in `turn_end` and `agent_before_settle`.

- A missing `probe context` message in the dynamic extension conformance test exposed the issue.
  Temporary tracing in the native runner showed `event.messages.length = 2` and `visibleMessages.length = 1`
  immediately after the handler returned.
- [Probe C06b](../probes/c06b-layout-copy.ts) declares `expect: diverges`. In the small reproduction,
  scriptc warns at the assignment with SC6001 ("converting ... copies it ... under Node both names refer
  to one object"). The full build exposed only 25 warnings by default, making this one easy to miss
  among 727 layout warnings. The abbreviated output included "876 more warnings not shown".
  `scriptc coverage --print=diagnostics` prints the full list.
- Patch 0022 makes the runner read edits back from the event object (`event.messages` and `event.entries`).
  Node's behavior stays the same because both references already point to the same array.

### 1.6 Review of all 728 SC6001 warnings reachable from the worker

We collected all 728 SC6001 warnings with
`scriptc coverage src/worker/cli.ts --coverage reached --print=diagnostics`. We examined sites where a
write or an identity check could distinguish a copy from the original, and a second reviewer challenged
each assessment. Most conversions were read-only and harmless. The unaffected sites included 98 in the
runner and SDK and 288 elsewhere in the coding agent. We confirmed three cases where the result changed.

#### Assistant messages in `agent-loop.ts`

In `streamAssistantResponse`, `Object.assign(await response.result(), { thinkingLevel })` produced an
intersection type (`AssistantMessage & {...}`) with its own layout. The runtime copied the message each
time it stored it in the loop context, a `message_end` event or the return value. In the native build,
replacing a message in a `message_end` handler had no effect on the agent's next request context or on
`turn_end`. The same turn triggered the `turn_end` boundary twice because `_boundaryDispatchedMessages`
is a `WeakSet` that relies on identity. An extension appending an entry at `turn_end` would record it twice.

Patch 0024 writes the field directly, keeping the value a plain `AssistantMessage`. In Node this writes
the same field to the same object. A replacement in `message_end` now reaches the next request, as the
`dynamic-edge-cases` conformance scenario verifies. The small reproduction also regained object identity.
In the full worker the `turn_end` event still carried a different object, and the warning list did not
reveal where the copy happened. Patch 0026 adds a native-only fallback that uses a content key to check
for previous dispatch. Patch 0023 looks up the entry ID by content. Node uses neither fallback.

#### Cache control in `openai-completions.ts`

The helper `addCacheControlToLastTextPart(content: ReadonlyArray<{ type: string }>)` received copies of
role-specific content arrays when they converted to the parameter type. Only the copies received the
`cache_control` marker. With the compatibility option `cacheControlFormat: "anthropic"`, requests were
missing the marker on the final text part of user, assistant and tool content that was already an array.
String content and tool definitions were unaffected.

Patch 0025 assigns a new array containing the marked part back to the content field. The request body now
matches Node. The `provider-cache-control` conformance scenario covers this case.

#### System prompt options in `agent-session.ts`

The callback `getSystemPromptOptions: () => this._currentBaseSystemPromptOptions()` returns
`NormalizedBuildSystemPromptOptions` as `BuildSystemPromptOptions`. This creates a shallow copy in the
native build. In Node, an extension changing a top-level field of the return value (`appendSystemPrompt = ...`)
changes the live base options. A native static extension loses that write. Changes to nested arrays and
objects remain visible through both references.

We left this difference in place because the API makes no guarantees about mutating the return value.
Dynamic extensions already receive a snapshot in both runtimes, so changing their copy has no effect.

#### Remaining uncertainty

After patch 0024 the warning count fell from 728 to 707. The warning in `streamAssistantResponse` disappeared.
None of the remaining warnings lay on the path from `finishTurn` to the `turn_end` event. The full native
build still passed different message objects at those two points, and a sidecar trace showed the `turn_end`
handler running twice per turn. This demonstrates at least one **identity difference without a warning**.
The cause remains unknown, which is why the native paths that rely on identity have content-based fallbacks
(patches 0023 and 0026).

This review covered reachable code. Extensions that introduce the same pattern along new paths can trigger
the issue again. In small reproductions the warning points to the exact line, so a temporary `zz-*.ts`
entry point can check a suspected site in a few seconds.

### 1.7 A callback stored through a wider function type converts its arguments on every call

Pi's session assigns closures to the agent's hooks, for example
`this.agent.beforeToolCall = (context) => this._beforeToolCall(context)`. The closure returns a promise, while the field
also allows a plain value. In the full program, scriptc 0.5.2 stores such a closure behind an adapter that takes dynamic
values. **Each call then converts all arguments, here the whole transcript, to dynamic values and back.** Results are correct,
but with a small plugin a tool call took 0.7 ms at the start of a session and 4.1 ms after 150 requests.

- `perf` attributed 23% of the time in the second half of such a session to the adapters of `beforeToolCall` and
  `afterToolCall`.
- Patches 0042 and 0078 pass every such closure through `asLoopHook<T>(hook: T): T` with the field's type as `T`. The
  compiled code then calls it directly. After patch 0078 a tool call took 0.9 ms after 150 requests, and the whole
  request fell from 20.6 to 13.7 ms.
- A small program with the same agent loop and 3,000 messages calls the hooks directly with and without the helper
  (0.01 ms per call). As in section 1.3, the outcome depends on the whole program, so check new hooks with a profile.

## 2. Observable runtime differences

| ID | Observation | Impact | Handling |
| --- | --- | --- | --- |
| D1 | Native `fetch` errors lack `cause`. On a dropped stream Node reports `other side closed (UND_ERR_SOCKET)` and the native runtime reports only `fetch failed`. | Provider error text | Documented as an accepted difference in [fetch-error-cause.ts](../experiments/probes/fetch-error-cause.ts). |
| D2 | Native `JSON.stringify` writes declared members first. | Different JSON bytes with the same meaning | Conformance tests sort keys before comparing. We make no claim of byte-for-byte equality. |
| D3 | A `spawnSync` option set to `undefined` (`cwd: undefined`, `o.cwd` from a missing optional field, or `timeout`) throws `TypeError: undefined is not representable ...` in the native runtime. Node treats the option as absent. | The call fails. | Patch 0019 limits `spawnProcessSync` to the `encoding`, `env` and `stdio` options callers actually use, supplying `process.env` when `env` is missing. See [spawnsync-undefined-option.ts](../test/scriptc-repros/spawnsync-undefined-option.ts). |
| D4 | For `spawnSync` with a missing command (ENOENT), Node returns `null` for `stdout` and `stderr`. Native returns `""`. Both runtimes agree on `status` and `error.code`. | Callers that check for `null` | Documented only. |
| D5 | With `{ ...base, ...over } as U` for a record union without a discriminant, a field from the other variant survives in JSON but `"z" in v` returns `false` in the native build. | `in` checks | Documented only. A search of the staged source found no `in` checks on compatibility objects. See [spread-union-in-operator.ts](../test/scriptc-repros/spread-union-in-operator.ts). |
| D6 | The native runtime treats `JSON.parse(text) as T` as a **checked cast** and rejects an incompatible shape. | Older session entries, among other cases | See [probe C05](probes.md#d-c05-the-native-runtime-checks-jsonparsetext-as-t) and [json-parse-as-checked-cast.ts](../test/scriptc-repros/json-parse-as-checked-cast.ts). |
| D7 | The timing of `close` after a failed spawn and the values of `process.argv` and `import.meta.url` differ. `WebAssembly.Memory.grow` is missing. | Code using these APIs | See [probes C09, C10 and C11b](probes.md#d-c09-timing-of-close-after-a-spawn-failure). |
| D8 | The native YAML parser rejects a block map containing an explicit `? key` followed by a normal `key:` with `TypeError: expected boolean at $[1].explicitKey`. | Skill and prompt frontmatter (rare) | Recorded as a known difference in [yaml-minimatch-native.test.mjs](../test/yaml-minimatch-native.test.mjs). |
| D9 | POSIX character classes in globs (e.g. `[[:alpha:]]`) fail in the native build when `@isaacs/nonrecursive-glob-match` destructures a single-element tuple. | Package configuration patterns and `--models` globs (rare) | Recorded in the same [test](../test/yaml-minimatch-native.test.mjs). |
| D10 | With proper-lockfile-lite, an unhandled fatal signal leaves the lock directory behind. scriptc lacks `process.listeners`, so the adapter cannot implement the full signal-exit behavior. | The next caller can acquire the lock after the stale timeout, as with SIGKILL in the original package. | Documented in the adapter's header comment. |
| D11 | Native strings are stored as UTF-8. Reading `length` or an index on a string that contains any non-ASCII text scans it from the start and records an index for that string. V8 answers in constant time. | Appending to a string and checking its length in a loop takes quadratic time. | Patch 0068 collects the pieces of terminal output in an array and counts their lengths. See [section 4.2](#42-terminal-editor-and-markdown). |

## 3. Language and runtime features that blocked the build

These restrictions describe the specific forms Pi used. The [probe results](probes.md#findings-that-changed-the-original-plan) show how a
different form of the same API can change the diagnostic or compile successfully.

| Feature | Diagnostic | Where Pi used it | Workaround |
| --- | --- | --- | --- |
| Writes through `as any` | Build error | OpenAI Completions request parameters | Patch 0007 uses an interface with an index signature. |
| `Object.assign` | Build error | Bash and PowerShell tool definitions | Patch 0008 uses an object literal with spread. |
| `Object.defineProperty` | Build error | streaming-json | Patch 0006 adds a native branch. |
| `Proxy` around a class instance | Build error | Global theme | Patch 0008 declares a `let` without an initializer. |
| Using a library function as a value | Build error | `fsStat` in the ls tool | Patch 0008 adds an async wrapper. |
| `{} as Record<…>` (partialRecordAssertion) | `partialRecordAssertion:cyclic` (reported at `theme.ts:1:1`) | `splitThemeColors` | Patch 0008 accumulates fields in a `Partial<Record>` and makes one final assertion. |
| `in Object.prototype` | Build error | Schema compiler | Patch 0003 uses a list of names. |
| Aliasing a wide record through assignment | SC2021 | Cost calculation tiers | Patch 0005 copies the required values. |
| Union conversions | SC2003 | Cache control and ls stat | Check for null and use a wrapper. |
| `JSON.stringify` of a declared type, when a part of it has the shape of a type that other values are narrowed to | SC3001 (`jsonStringify:func`), only in the full worker | Messages of a Chat Completions request | The generated serializer also covers the wider source types, here tool definitions with an optional function. `openai-lite` passes the value as `unknown`. |
| Conditional spread of a partial classifier record | SC2002 | Pi 1.12 `nonChatModelFromJson` | Patch 0072 builds the classifier first and adds `compat` only if the provider or model supplies it. Model fields take precedence. |
| Collecting the chat, image and classifier override maps in one array | SC2003 | Pi 1.12 `applyModelsJson` | Patch 0072 tests each map for keys separately, preserving the check for an empty provider. |
| `readline.createInterface` on child stdout | Requires an island | grep and find | Patch 0011 and `line-reader.ts`. |
| CommonJS `require` and `createRequire` | SC8005 (requires an island) | provider-env and the extension loader | Patches 0010 and 0014. |
| `worker_threads` | Requires an island | Image resize worker | The [image-resize.ts overlay](../overlays/pi/packages/coding-agent/src/utils/image-resize.ts) checks images in process and starts a Node helper only for resizing or conversion. |
| Nested generic function declarations | SC1090 (only top-level generic function declarations are supported) | `createDialogPromise<T>` in RPC mode | Move the function to module scope and pass its dependencies as arguments. |
| Passing `process.stdin` as a `Readable` argument | SC1090 (`'WriteStream' values where 'Readable' is expected`) | RPC mode JSONL reader | Use `attachJsonlStdinReader`, a dedicated stdin reader. |
| A `data` listener taking a `string \| Buffer` union | SC1090 (must be either `Uint8Array` or `string`) | Same JSONL reader | Use a `Uint8Array` listener and `StringDecoder`. |
| Casting child stdio to `net.Socket` for `ref` and `unref` | SC2003 (`Readable` → `Socket \| undefined`) | Extension sidecar connection | Call `ref` and `unref` only on the child process and explicitly shut down the host when the worker exits. |
| Capturing a generic helper's `readonly T[] \| undefined` result after narrowing it with `Array.isArray` | SC1090 (runtime-optional capture) | Sidecar context snapshot | Construct the array in the helper and narrow the result with `!== undefined`. |
| Rest binding on a generic value from a mapped type with remapped keys (`const { open, ...rest } = options`) | SC1031, SC2008 | Schema `obj` and `openObject` | Patch 0018 gives the destructuring pattern a non-generic type. |
| Casting `Record<string, V>` to a specific record type (even through `as unknown as T`) | SC2002 | Compatibility schema merge | Patch 0018 returns the Record unchanged and casts only where the type has no runtime shape. |
| `Object.entries` on a union of different literal record types, spreading two `Record` values | SC2020, SC1090 | Same schema merge | Patch 0018 iterates over a widened type and writes in place. |
| An extra `<unknown>` instantiation of a class's private generic method | SC1090 | Schema compiler `dynamicLookup` | Patch 0018 moves it to a module-level generic function. A small example failed to reproduce this. |
| Calling an optional function member on an unresolved generic parameter (`options.transformHeaders(...)`) | SC1090 | `applyAuth` in `models.ts` | Patch 0018 copies the function to an explicitly typed local variable before calling it. |
| Losing the `Array.isArray` narrowing on the second read of a member (full program only) | SC1090 | `streaming-json.ts` | Patch 0018 narrows a local variable. |
| Storing a variadic library function as `() => void` in a program that passes `() => void` to `on` | SC1090 | proper-lockfile release | Patch 0019 wraps the call in `() => release()`. |
| Destructuring a generic record with `T = void` | SC2001 | Auth storage `withLock` | Patch 0019 reads the individual members. |
| Converting one record to a record union without a discriminant (even with `as U`) | SC2003 | Provider compatibility merge and MCP server configuration | Patch 0019 uses an object literal with spread or casts each variant separately. |
| `spawnSync` option types (inline literal options, an `env` record that cannot be `undefined`, and a literal, literal union or three-element tuple for `stdio`) | SC1090 and others | `utils/child-process.ts` | Patch 0019 defines `SpawnProcessSyncOptions` with only the fields callers use. |
| npm `ignore`@7.0.8 (array of replacer tuples, union-to-string conversion, `matcher.test` calls) | SC8005 (gap island) | Skills and package manager | Use the `ignore-lite` adapter and its differential tests. |

## 4. Runtime representation errors

| Message | Where it occurred | Workaround |
| --- | --- | --- |
| `undefined is not representable in a Theme slot` | The global theme before initialization | Patch 0008. |
| `undefined is not representable in the target union` | The `ctx` argument in `tool-definition-wrapper.ts` | Patch 0008 casts to a signature with an optional `ctx`. |
| `undefined is not representable in the target union` | Converting a `models.json` image entry to the image or classifier union reads the classifier's required `contextWindow`. | Patch 0073 keeps the validated value as `unknown` until the type check, then casts it to the narrowed type. |
| Process exit during `structuredClone` in a release build | `ModelConfig.getProvider` copies a typed provider containing `imageModelOverrides` or `classifierModelOverrides`. An empty map is sufficient. | Patch 0074 keeps the validated JSON untyped until after the copy. The schema checker still runs before storing any provider. [The RPC tests](../test/native-catalog.test.mjs) exercise the compiled worker with empty and populated maps. |
| `expected object at $.~unsafe, got null` (at startup, in `Type.Optional(ThinkingLevelMapSchema)` in `model-config.ts`) | TypeBox declares `'~unsafe': T` in `TUnsafe<T>`, but `Unsafe()` stores `null`. The native runtime checks the declared field type. | `patches/deps/declarations.json` changes only the installed TypeBox declaration to `T \| null`, leaving the JavaScript intact. The `scriptc types patch` selector syntax cannot express a member name containing `~` (`'TUnsafe.~unsafe' is not a selector`). |

### 4.1 JSON values and checked casts in the sidecar

The native runtime checks casts from `unknown` JSON values to declared types. Node erases these casts.
Some values from untyped JavaScript extensions that Pi accepts in process therefore failed after crossing
the sidecar boundary in the native build.

The first case surfaced in `ctx.ui.input(title, placeholder)`. The missing `opts` argument arrived as JSON
`null` and triggered `expected object | undefined at $, got null`. We reviewed the entire bridge and
confirmed ten cases in the following groups.

| Value | Native symptom | Handling |
| --- | --- | --- |
| Omitted optional arguments serialized as `null` | Action fails | The host omits trailing `undefined` arguments. The native worker uses `optionalArg`. |
| Partial result passed to `onUpdate` without `content` | The stdout listener throws and **terminates the native process**. | Use `normalizeToolResult` and wrap the entire stdout handler in try/catch, reporting `(protocol)` errors. |
| Tool without `label` or `description` | Import fails. Late registration terminates the process. | The host fills in required descriptor fields. |
| A handler returning `true` or fields set to null | A cast error blocks `tool_call` or rejects the entire `tool_result` patch. | Use `normalizeHandlerValue`. |
| Tool result without `content` | Malformed result error | Use `content ?? []`, as upstream does. |
| An `oauth: { name }` stub in `registerProvider` | The entire provider is rejected. | Drop each field containing functions as a whole and report the omission. |
| A message without `timestamp` passed to `modelRegistry.complete` | Cast error | The host supplies Pi's required fields. |
| `pi.events.emit(ch, undefined)` | The listener receives `null` in both runtimes. | Omit the `data` field. |

The host and the native worker share the functions in [ext-wire.ts](../overlays/pi/packages/coding-agent/src/pi-scriptc/ext-wire.ts). The
`dynamic-edge-cases` conformance scenario ([edge.js](../test/fixtures/extensions/edge.js)) checks both
runtimes. The review also exposed differences in abort signals for dialogs and `complete`, as well as differences
in the model catalog. We fixed those too. See the [extension guide](plugins.md) for details.

### 4.2 Terminal editor and Markdown

The native editor probe used the same key events as the terminal. Backspace, cursor motion and
wrapping after a long paste exposed a call through an iterable return type that failed at runtime.
Patch 0056 returns concrete arrays of word and grapheme segments. It also consumes a whole Unicode
code point for plain input, so a non-BMP character reaches the editor as one key. Patch 0063 tests
the segment count before reading the character under the cursor. The optional lookup on an empty
input field failed with `expected string at $.segment, got undefined` in the native login dialog.

The Markdown parser associates blocks with arrays in the inline queue. A set of token arrays is
unsupported (`SC1090`). Patch 0059 uses a `WeakSet<object>` for identity while the queue and the token
tree hold the arrays, and gives the block cache a concrete record shape. The parser also creates its
link dictionary with a null prototype. A checked conversion of the nested records during key
enumeration failed at runtime. Patch 0062 enumerates keys through `Record<string, unknown>`. A separate
native renderer probe matched the Node output in 14 comparisons, including streaming updates, changes
to link targets, tables, Hangul, emoji and line wrapping at widths of 20 and 64 columns.

That probe missed a fence in the complete worker. `marked` builds links and images in one function with
`title || null`, which the full program compiled to a throw (`SC1042`). The first `[text](url)` in an answer,
`/changelog` and resuming a session with a link each ended the terminal. Small programs with the same
version of `marked` compiled the expression. `patches/deps/javascript.json` writes it as `title ? title : null`.
[native-fences.test.mjs](../test/native-fences.test.mjs) compares the deferred statements in the worker's build log
with a reviewed list, and [cli-host.test.mjs](../test/cli-host.test.mjs) renders links in the real terminal.

Reopening a long session in `regular` mode was slow in the native terminal. The output writer appended each
line to one string and read its `length` to keep chunks below 1 MiB, which is quadratic here (D11). Patch 0068
counts the pieces instead. It also reads the previous frame's fields once per frame, because every line of the
transcript passes through those loops. Pi 1.12.0 reuses unchanged child output and joins nested containers
on demand, replacing patch 0069.
[tui-render.test.mjs](../test/tui-render.test.mjs) checks the bytes written for large, changed and unchanged frames.

### 4.3 Handing the terminal back to the editor

In the complete Linux worker, an input callback still received a key after the session picker or
project trust prompt had destroyed its `StdinBuffer`. A separate two-screen sample did not reproduce
the crash. Patch 0065 keeps one native stdin listener and clears its target when a screen closes.
The [PTY regression tests](../test/cli-host.test.mjs) send another question after `--resume`
and verify the complete conversation on a loopback server. They also ensure a declined project trust
prompt leaves an interactive terminal that accepts Ctrl+D.

On Windows under Wine, redirecting terminal control sequences through stderr during `--resume -p`
garbled Korean titles. The same selector could display English titles and wrote Korean correctly
without redirection. The worker installs the print-mode output guard after the selection.

## 5. Working with diagnostics and compiler tools

- SC8005 ("calls into Node.js but no libnode pack") can omit the name of the offending module.
  We isolated the causes (Photon types and readline) by bisecting with small entry points for individual tools.
- `--define` substitutes constants but leaves dead branches in place. Even branches that never execute must compile.
  This includes modules that only a dead `import()` refers to. In a small program LLVM still removes them, but in the
  worker they stayed and saved no space. Leave such modules out of the entry point's imports instead, and look for
  them in the output of `--emit ir`.
- `scriptc coverage` ran out of memory on the full `openai` SDK. An adapter implements the subset Pi needs.
- The selector in `scriptc types patch <pkg> <selector> <type>` accepts only the `Name.member` form.
  It rejected `TUnsafe.~unsafe`, `TUnsafe['~unsafe']` and `TUnsafe["~unsafe"]`. Such members require
  a direct edit to the declaration file (section 4).
- Some diagnostic strings, including `partialRecordAssertion:cyclic`, were undocumented.
  We found them in the compiler binary to confirm what they meant.
- SC8005 (island required) appears **only after** the compiler has cleared other compilation errors.
  Even a nearly clean build can still hide an island.
- Diagnostics truncate type strings at 4096 characters. For large records, we compared the expected and
  actual strings in the full log to locate the first differing character.
- Several errors appeared only in the full program (section 1.3, `dynamicLookup` and `streaming-json`).
  Small programs using the same patterns compiled. The result seems to depend on which path first
  encounters a type.

## 6. Node islands

### 6.1 Island policy flags are report-only in this version

According to `scriptc build --help`, `--node-islands` and `--node-island` are report-only in 0.5.2.
Coverage reports which islands the build would select. The build itself continues to use its existing
compilation rules. We saw two kinds of islands in npm dependencies.

- **Object-model islands** cover behavior such as sloppy-mode `this`. The compiler emits code that calls
  into Node. Without a libnode pack the build fails with `SC8005 this program calls into Node.js`.
  The hint **can omit the package name**. The "Node islands" section of
  `scriptc coverage <entry> --coverage reached` identifies the package. This command finished within
  the available memory even on the full worker.
- **Gap islands** cover packages that scriptc aims to compile but cannot yet handle completely. The build
  succeeds. Unsupported statements compile to **guards that throw when executed**, called fences
  ("deferred to runtime" in coverage). The build log lists them under "statements defer to run time", and
  `test/native-fences.test.mjs` fails on any that has not been reviewed. A fence in module initialization
  can terminate the program at startup.

The table summarizes the Pi worker's coverage report in `reached` mode.

| Package | Kind and status | First reported cause | Does Pi execute this path? | Handling |
| --- | --- | --- | --- | --- |
| `retry` and `signal-exit` (dependencies of proper-lockfile) | Object-model, resolved | Sloppy-mode `this` | Yes, in `lockSync` and `lock`. | The proper-lockfile-lite adapter ports retry and uses only an `exit` listener for signal-exit. |
| `proper-lockfile` | Gap, resolved | Passing `fs` as a value in lock, unlock and check | Yes. Even `lockSync` calls `lock`. | Use the proper-lockfile-lite adapter. |
| `hosted-git-info` and `lru-cache` | Gap, resolved | Writing to a record with a dynamic key in `addHost` | **During module initialization.** | The hosted-git-info-lite adapter supplies `fromUrl` and the fields Pi reads. |
| `cross-spawn`, `which` and `isexe` | Gap, resolved | Nonliteral spawnSync options and using `process.chdir` as a value | Only on Windows. | Use the cross-spawn-lite adapter. Native execution on Windows remains unverified. |
| `diff` | Gap, resolved | Compound assignment to a field in `formatPatch` | **Yes.** An edit deleting all file contents failed in the native build. | diff-lite re-exports the original package and ports only `formatPatch`. |
| `marked` | Gap, resolved | `title \|\| null` in the function that builds links and images | **Yes.** Any inline link or image ended the native terminal. | `patches/deps/javascript.json` rewrites the expression. |
| `yaml` | Gap, remaining | `delete this.directives` | No. Pi uses only `parse(text)` with versions 1.1 and 1.2. | No workaround needed. See [yaml-minimatch-native.test.mjs](../test/yaml-minimatch-native.test.mjs). |
| `minimatch` | Gap, remaining | A class extending a computed expression in `defaults` | No. Neither Pi nor its dependencies call `defaults`. | No workaround needed. The same test covers this case. |
| `ignore` | Gap, resolved | The REPLACERS tuple, among other issues | Yes. | Use the ignore-lite adapter. |

The native profile uses no Node islands. It excludes or replaces the paths that require them, as shown
above. [Probe C12](probes.md#results) investigates the island boundary, where callbacks, Promises, Buffers and
object identity matter. Without libnode the native build stops at SC8005, so the probe can record the
Node behavior but cannot compare values across a live native bridge.

## 7. Windows, the project's original primary target

### 7.1 Build and runtime issues

The stock scriptc 0.5.2 toolchain cannot build a native Windows worker because the official windows-x64
runtime pack lacks ICU. [scriptc-intl-windows](https://github.com/seo-rii/scriptc-intl-windows), a private
repository under the same account, supplies an overlay that adds Intl based on ICU 78.3 to this pack.
With the overlay installed, **cross-compiling on Linux** produces a Windows worker (section 7.2).
Building directly on a Windows host remains blocked.

| Symptom | Environment | Evidence and current status |
| --- | --- | --- |
| `error SC3002: the windows-x64-msvc runtime pack has no Intl support: it carries no ICU, and only the linux-x64-gnu and macos-arm64 packs ... provide Intl` | Cross-compiling the full worker on Linux with `SCRIPTC_TARGET=x86_64-windows-gnu` and `@scriptc/runtime-win32-x64-msvc@0.5.2` | Pi uses Intl in reachable code. A search across 21 staged files found 25 uses of `localeCompare`, 16 of `toLocaleString`, 11 of `String.prototype.normalize`, plus `toLocaleTimeString` and `Intl.Segmenter`. Replacing these could change sorting, number formatting and grapheme handling relative to Node, so we left the calls intact. **Installing the scriptc-intl-windows overlay resolves this error.** |
| The Windows worker exits at startup with `ERR_INVALID_FILE_URL_PATH` in `config.ts`. | Running the cross-compiled worker with the overlay under Wine | The native binary's `import.meta.url` points to the build machine's source file. A Windows binary built on Linux contains `file:///home/...`. Windows `fileURLToPath` rejects that URL because it lacks a drive letter. Patch 0027 uses the executable path (`process.execPath`) to locate Pi in native builds, as Pi's Bun binary does. The extension loader now checks the URL pathname for `.ts`. |
| `process.on("SIGHUP", …)` throws `uv_signal_start EINVAL` in shutdown handling for print, RPC and interactive modes. | Same worker under Wine | The Windows runtime in scriptc registers only signals accepted by the C runtime's `signal()`, such as SIGINT, SIGTERM and SIGBREAK (`scr_signal_on` in `scr_events.c`). Node on Windows emulates SIGHUP when the console window closes. scriptc lacks that behavior. Patch 0028 skips SIGHUP registration in native Windows builds. Closing the console window therefore bypasses session shutdown cleanup in the native Windows worker. |
| A Windows host classifies `diff` and `yaml` as Node island modules (`SC8010 re-exporting the Node island module 'diff/lib/index.js'`, `SC8005 ... no libnode pack is installed for windows-x64-msvc`). | Adapter tests on GitHub Actions `windows-latest` | Both fixtures compile statically when cross-compiled from Linux for Windows. `yaml-minimatch-native.ts` also links successfully. This appears to be a host-dependent classification issue in scriptc. The cause is unconfirmed. Cross-compilation is unaffected. |
| Windows links for `diff-lite-native.ts` and `cross-spawn-lite-native.ts` fail with undefined symbols `scr_rl_*`, `scr_sym_new`, `scr_sym_release` and `scr_stream_from_dyn_iter`. Small programs also hit `scr_warning_new` and `scr_warning_emit_deferred`. | Cross-compilation on Linux and `windows-latest` (cross-spawn-lite) | The pack contains the definitions, e.g. `scr_warning_new` in `scr_async_dyn.o`. The linker receives the referencing object (e.g. `scr_events.o`), but the program's feature selection omits the object containing the definition. The Linux linker tolerates unresolved references in unused sections. `lld-link` reports them as errors. The Pi worker pulls in the defining objects too, avoiding this problem. |
| On `windows-latest`, scriptc itself exits without output about three minutes into the worker build. Exit codes varied between 3221225725 (0xC00000FD, `STATUS_STACK_OVERFLOW`) and 3221225477 (0xC0000005, `ACCESS_VIOLATION`). | Native worker step on `windows-latest` | The compiler process crashes. A smaller default thread stack on Windows than on Linux may explain it, but we have not confirmed this. We therefore cross-compile the Windows worker on Linux. |
| Linking with Zig 0.14.1 fails with `undefined symbol: stat64i32` and `__chkstk`. | Both `windows-latest` and cross-compilation | Zig 0.15.2, 0.16.0 and 0.17.1 link small programs and `ignore-lite-native.ts`. Adapter CI uses 0.15.2. The Windows worker cross-build uses 0.16.0, the version used to build the overlay. |

### 7.2 Building the native Windows worker on Linux

Follow the [build instructions](../README.md#build) through the staging step and put Zig 0.16.0 on
`PATH`. Building from source requires access to the private ICU overlay. If you only want to run Pi,
download the [Windows x64 ZIP](https://github.com/seo-rii/pi-scriptc/releases) and extract it in full.

Set `overlay` to your local checkout of `scriptc-intl-windows`. The commands below install the
Windows runtime in the project toolchain and select that pack for the cross-build.

```bash
overlay=/path/to/scriptc-intl-windows
pack="$PWD/toolchain/node_modules/@scriptc/runtime-win32-x64-msvc"
npm install --prefix toolchain --no-save --force @scriptc/runtime-win32-x64-msvc@0.5.2
node "$overlay/bin/scriptc-intl-windows.mjs" install --pack "$pack"
node "$overlay/bin/scriptc-intl-windows.mjs" status --pack "$pack"
SCRIPTC_RUNTIME_PACK="$pack" SCRIPTC_TARGET=x86_64-windows-gnu node scripts/build-worker.mjs
cp "$pack/artifacts/icu/icudt78l.dat" out/native/
node "$overlay/test/pe-exports.mjs" out/native
```

For the interactive terminal, the build invokes `zig cc` to compile
[`windows-console.c`](../src/worker/windows-console.c) for the same target and links it through
scriptc FFI. The Windows executable requires no separate console DLL. In a Wine 11 probe a console
wait timed out with input still queued. The reader checks `GetNumberOfConsoleInputEvents` and reads
one bounded batch of available records per tick. While active it is the only input consumer. Standard
input remains available to the normal stream reader for pipes and redirection.

Ship `pi-native.exe`, `icudt78l.dat`, `pi-package/` and `pi-ext-host.mjs` together from `out/native/`.
The v0.1.0 cross-build produced a 62.3 MiB PE32+ executable with no export table. The compiler left the
ICU data in the runtime pack, so the copy step above is explicit. An earlier build produced a roughly
79 MiB executable and took about five minutes.

To run conformance tests on Windows, build the Node worker and extension host on Windows with
`node scripts/build-worker.mjs --node-only`, then put the two cross-compiled files in `out/native/`.
The `windows-native-cross` and `windows-native-conformance` CI jobs follow this sequence.
The private overlay repository requires a token with read access in the `SCRIPTC_INTL_WINDOWS_TOKEN`
secret. Without it, the workflow issues a warning and skips both jobs.

### 7.3 Verification results

For v0.1.0, we extracted the Windows x64 ZIP and ran the packaged executable under Wine 11 with
Windows Node 22.23.3, Git for Windows 2.56.1.2, ripgrep 16.0.0 and fd 10.5.2. All 23 CLI dispatch,
session, image and Responses tests passed in each runtime. The conformance suite matched all
10 comparable scenarios, and both runtimes cancelled the RPC request correctly. The same
`static-guards-print` warning described below accounts for the three failed checks out of 43.
We verified the two protected files, both blocked tool calls and the final `safe` line separately.
The test expectations are unchanged. These are Wine results. The native Windows CI job was skipped.

#### Earlier tests

**On Wine 9.0 (Linux), all 10 conformance scenarios that compare Node and native output matched after
normalization.** The eleventh scenario, `rpc-abort`, sets `compare: false` and checks each runtime separately.
Both passed that check.

- Windows Node 24.24.0 (`node.exe`) ran the test runner, mock server and Node worker under Wine.
  Of 43 tests, 40 passed. All three failures came from `static-guards-print`, covering the scenario itself
  and its Node and native checks. Under Wine, Bash from Git for Windows (MSYS2) prefixes its output with
  a Cygwin warning (`Couldn't compute FAST_CWD pointer`). Both builds failed in the same way.
- [scripts/wine/conformance.sh](../scripts/wine/conformance.sh) automates the run. It requires Windows
  `node.exe`, PortableGit in `C:\Program Files\Git` inside the Wine prefix, and `rg.exe` and `fd.exe`
  on `PATH`. It includes two Wine workarounds. Wine can crash during startup without `XDG_RUNTIME_DIR`.
  Setting keep-alive before connecting can also cause TCP connections to fail in Wine, breaking Node's
  `fetch`. [keepalive-after-connect.mjs](../scripts/wine/keepalive-after-connect.mjs) defers that setting.
- The harness originally failed to normalize Windows paths escaped inside JSON (double backslashes).
  Different working directories then caused `dynamic-extension` to fail. We fixed the harness.
  The same problem likely would have affected a run on Windows.
- At the time of this experiment, the cross-compiled worker had **only been tested under Wine**.
  The CI jobs were ready, but as of 2026-12-13 a billing issue on this account prevented GitHub Actions
  from starting them.

Earlier `windows-latest` CI runs, before the overlay, verified the bundled Node worker, the Node sidecar
(extension levels E0–E3), the Node conformance suite, the Node parts of the adapter tests and the native
build of `ignore-lite`. The Windows matrix job still checks that building the native worker on a Windows
host fails only with the known errors listed above. If a toolchain update makes the build succeed or
introduces a new error, the step fails to flag that change.

## 8. Compiling extensions separately

[native-plugins.md](native-plugins.md) describes the result: a separate executable per plugin directory. This section has
the evidence for that choice and for what scriptc would need to offer more. It was checked against scriptc 0.5.2, which
this repository pins, the published 0.6.0, and the source of 0.6.1 and of the canary at `38f957a` (2026-12-28).

### 8.1 Which parts exist upstream?

**No version loads a separately compiled TypeScript module at run time.** `import()` needs a finite set of modules that
the build knows. A path from `process.argv` gives `SC1090` in 0.5.2 and in 0.6.0
([computed-import.ts](../test/scriptc-repros/computed-import.ts)). Choosing between two literal paths works, also after
the source files are gone, but a new candidate requires another build.

| Upstream work | Kind | Use for plugins |
| --- | --- | --- |
| [Compilation units](https://github.com/vercel-labs/scriptc/pull/4251), [merged shard output](https://github.com/vercel-labs/scriptc/pull/4954), [reused lowered IR](https://github.com/vercel-labs/scriptc/pull/5426) | build time | Faster rebuilds of one program whose modules are all known. No unit can be loaded or exchanged later. |
| [Host-driven event loop](https://github.com/vercel-labs/scriptc/pull/5133) for libraries | run time, canary only | A library may export async functions and call async host operations. It refuses child processes, sockets and streams with `SC4005`, so `pi.exec` and most tools do not compile. |
| [Runtime `require` backed by Node](https://github.com/vercel-labs/scriptc/pull/2629), [module RFC](https://github.com/vercel-labs/scriptc/pull/5044) | proposals, open | Would need Node or a stable module format. |
| [Node-API addons](https://github.com/vercel-labs/scriptc/pull/5315) with `process.dlopen` | run time, 0.6.1 | Loads C addons into a compiled program. It does not make scriptc output such an addon. |

So the plugin builder uses only released features: one more executable, pipes and JSON. It duplicates none of the above
and can switch to a library when the restrictions of the host-driven loop fall away.

### 8.2 Can the worker stay compiled?

Two small Linux experiments used a synchronous function taking a UTF-8 string and returning a number.
The two implementations counted words and lines. These were ABI tests with toy hosts.

- **At installation time**, compile the host with `--ffi` and `--print=native-link-info` and the plugin
  with `--lib --profile`. Relinking the same host object with either archive worked. Each
  [program object](https://github.com/vercel-labs/scriptc/blob/v0.5.2/docs/content/docs/native-objects.mdx)
  defines `main`, so use library mode for the second entry. An installer would need a matching
  target toolchain, runtime pack and link recipe.
- **At process startup**, a small C bridge loaded either shared library via `dlopen` and looked up
  the declared entry points. The same host binary ran each implementation without Node or TypeScript
  sources. A third library advertised an incompatible ABI and was rejected before calling the
  plugin's initialization function. Native code runs with the host's privileges. A version check
  provides compatibility information only. Use trusted inputs.

With [`abi.localize_runtime`](https://github.com/vercel-labs/scriptc/blob/v0.5.2/packages/compiler/src/library/library-profile.ts#L99-L126),
each library owns its allocator and runtime state. A single process can still contain multiple runtimes. A shared
library by itself provides no guarantee of a lower memory footprint.

Compiling the original [word-count extension](../extensions/static/word-count.ts) into a library failed with `SC4005` at
its async `execute` method. The pinned compiler enforces an
[async-free library graph](https://github.com/vercel-labs/scriptc/blob/v0.5.2/packages/compiler/src/library/ir-policy.ts#L5-L14).
Every Pi tool has an async `execute`.

### 8.3 What belongs to scriptc, and what to Pi?

A loader for compiled plugins has a part that any scriptc program could use. **scriptc** could own target and ABI checks,
module identity, typed entry points, ownership and lifetimes of buffers, operation ids, cancellation and shutdown.
**Pi** keeps the meaning: event order, permissions, session state, which context fields a call needs, and what a tool
result is. This repository now has the Pi part in a form that does not depend on the transport:
[core.ts](../src/ext-host/core.ts) serves the same requests in the Node host and in a native plugin. A library with a
host-driven loop could be a third entry point, with the messages passed as buffers instead of lines on a pipe.

### 8.4 What would let more extensions compile?

These came up while compiling Pi's 78 examples. Each has a reproduction that behaves the same in 0.5.2 and 0.6.0.

| Gap | Seen in | Handled by |
| --- | --- | --- |
| Cast from a recursive JSON union to a record, `SC2003` ([repro](../test/scriptc-repros/json-union-cast.ts)) | extensions that read `details` or session entries | the builder inserts a conversion to `unknown` |
| `import.meta.url` is the source path on the build machine ([repro](../test/scriptc-repros/import-meta-moved.ts)) | extensions that read their own files | the builder replaces it. `--asset` copies the files |
| `execFile` without a callback, `SC1090` ([repro](../test/scriptc-repros/execfile-no-callback.ts)) | `notify` | — |
| `data.toString().split()` on an `any` listener parameter, `SC1090` ([repro](../test/scriptc-repros/pop-any-lines.ts)) | `subagent` | — |
| `module.createRequire`, `SC2020` ([repro](../test/scriptc-repros/create-require.ts)) | `doom-overlay` | — |
| Conversion to a union without a common discriminant takes the first member that fits (section 1.3c) | `ToolCallEvent`, `ToolResultEvent` | [plugin-types.mjs](../scripts/plugin-types.mjs) generates a `switch` over the tool name |
| A barrel import compiles and initializes every module behind it | every extension | the builder imports each function from the module that declares it |

Also useful would be a way to end the type checker that a build leaves running. It holds 0.5 to 1.6 GiB for ten minutes,
for the next build in the same directory. The plugin and bundle builders turn it off with `SCRIPTC_CHECKER_SERVER=0`,
because each of their builds has a directory of its own.
