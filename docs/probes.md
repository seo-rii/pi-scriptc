# 최소 probe 세트 C01–C12

언어·런타임 동작 하나씩을 작고 결정적인 TypeScript 프로그램으로 만들어, **같은 entry**를 Node(esbuild 번들)와
native(scriptc 0.5.2)로 빌드·실행하고 stdout을 비교한다. 각 probe는 관찰 하나당 JSON 한 줄을 출력하며, 객체는
키를 정렬하는 출력기로 찍는다(native는 선언된 멤버를 먼저 쓰므로, 알려진 D2 차이를 피하려는 것).

```
node scripts/run-probes.mjs [이름 일부...]     # probes/c*.ts를 하나씩 scripts/compare.sh로 실행
upstream/pi/node_modules/.bin/tsc --noEmit -p probes/tsconfig.typecheck.json
```

- 기대 결과는 파일 첫 줄 주석으로 적는다: `// expect: identical`(기본), `// expect: build-fails SC8005`,
  `// expect: diverges <이유>`. runner는 실제 결과가 선언과 같으면 PASS로 본다.
- 결과: `out/probes/report.json`(probe별 기대·실제·exit·진단 코드·compare.sh 출력 앞부분), 비교 산출물은
  `out/traces/<probe>.{node,native}.jsonl`, 빌드 로그는 `out/native/<probe>.build.txt`.
- 이 문서의 결과는 x86_64 Linux, scriptc 0.5.2, Node 24.24.0(toolchain)에서 `run-probes.mjs`를 세 번 돌려 얻었다.
  세 번 모두 14/14가 선언과 일치했고, trace 파일도 세 번 모두 바이트 단위로 같았다.

## 결과 요약

| Probe | 확인하는 것 | 선언 | 관찰 결과 |
| --- | --- | --- | --- |
| C01 `c01-async-generator` | async generator의 next/return/throw, yield 순서, `finally`(안의 `await` 포함), 완료 후 상태, `yield*` 위임, 시작 전 return/throw, 대기 중인 `next()` 여러 개 | identical | **같음** (10줄) |
| C02 `c02-promise-microtask` | sync/then/queueMicrotask/nextTick/timer 순서, 두 async 함수의 교차, thenable 채택 tick, rejection 전파, `finally`, `async` 함수의 동기 throw, all/allSettled/race/any(AggregateError), `return` vs `return await`, `unhandledRejection` | identical | **같음** (9줄) |
| C03 `c03-abort-signal` | abort 전·후 listener, `onabort`, `once`, 제거된 listener, 이중 abort(reason 유지, listener 1회), 기본·사용자 reason, `throwIfAborted`, 예외를 던지는 listener, 이미 abort된 signal이면 도구가 시작하지 않음, 실행 중 abort, `AbortSignal.any`, `AbortSignal.timeout` | identical | **같음** (7줄) |
| C04 `c04-tool-callbacks` | 도구 registry의 결과, sync/async 예외, 재진입(도구 안에서 도구 호출), 병렬 호출의 update 순서, 함수 identity(prototype 메서드, arrow field, Set/Map 키), 떼어낸 메서드의 `this`, dispatch 중 자기 해제 | identical | **같음** (7줄) |
| C05 `c05-json-assertions` | `JSON.parse(line) as Entry`의 빠진 legacy 필드, `null`, `??`/`||`, `in`, 잘못된 JSON(SyntaxError), stringify 규칙, `__proto__` 키, reviver, 큰 정수 | diverges | **다름** — 아래 D-C05. entry 12개 중 6개가 native에서 TypeError, 나머지 41줄은 같음 |
| C06 `c06-object-identity` | `===`, alias를 통한 변경, spread/structuredClone 복사, 컨테이너 안의 identity, WeakMap/WeakSet/Map 객체 키, 인자 변경, `Object.is`, 동결 객체 쓰기 | identical | **같음** (7줄) |
| C07 `c07-typebox-schema` | 실제 `typebox` 1.3.27(Pi가 쓰는 `Type`, `typebox/compile`의 `Compile`, `typebox/value`의 `Value`): union, optional, `additionalProperties: false`, 중첩 오류 경로, Record, Integer, Parse/Clean/Default/Create | identical | **같음** (41줄, 오류의 keyword·instancePath·schemaPath·message·params 포함) |
| C08 `c08-utf8-sse` | TextDecoder `stream:true`로 모든 분할 지점, 바이트 단위 입력, 잘린 꼬리, fatal, BOM, Pi의 `SseDecoder`를 모든 분할 지점·1바이트 단위로, 마지막 줄바꿈 없는 이벤트, Pi의 `parseStreamingJson`/`parseToolCallArguments`, `TextDecoderStream` | diverges | **다름** — 아래 D-C08. 나머지 7줄은 같음 |
| C09 `c09-child-process` | exit/close 순서, stdout/stderr, 종료 코드, 큰 출력, stdin, SIGTERM timeout kill, 손자 프로세스(셸만 kill vs `kill(-pid)` 그룹 kill), spawn 실패, 셸이 본 signal 종료(137). win32면 `{"step":"skip"}` | diverges | **다름** — 아래 D-C09. 나머지 7줄은 같음 |
| C10 `c10-modules` | 모듈 평가 순서, live binding·namespace, 정적 문자열 동적 import(1회 평가, 같은 namespace, singleton 상태 공유, default export, class identity), 없는 모듈의 동적 import, `import.meta`·`process.argv` 모양(불리언으로만) | diverges | **다름** — 아래 D-C10. 나머지 4줄은 같음 |
| C11 `c11-worker-threads` | `eval: true` worker의 메시지 왕복, workerData, 종료 코드, 예외 | build-fails SC2020 | **native 빌드 거부**: `SC2020 'this Worker entry point' ... has no scriptc lowering yet`, hint `the worker entry must resolve to a statically compiled source file` (2곳) |
| C11b `c11b-wasm` | 인라인 wasm 모듈의 validate/instantiate, import 함수 호출, i32 overflow, 데이터 세그먼트, trap(RuntimeError), `Memory.grow`, LinkError/CompileError | diverges | **다름** — 아래 D-C11b. 나머지 4줄은 같음 |
| C12 `c12-island-bridge` | Pi 확장 loader처럼 `jiti`로 런타임에 `.ts` 모듈을 import(island가 필요한 코드) | build-fails SC8005 | **native 빌드 거부**: `SC8005 this program calls into Node.js (@scriptc/node), but no libnode pack is installed`, hint는 island 모듈 `jiti`를 지목 |
| C12b `c12b-create-require` | `createRequire`로 builtin(`node:path`)과 CJS 전용 패키지(`ms`) require | build-fails SC2013 | **native 빌드 거부**: `SC2013 cannot compile npm package 'ms' statically: its implementation is not part of the compiled module graph` |

Node 쪽 결과(직접 실행해 확인): C11은 메시지 4개(`ready`, 1·2·3의 두 배), 종료 코드 0, 예외 worker의
`RangeError:in worker`와 종료 코드 1을, C12는 `{"name":"c12-plugin","result":{"sum":6,...},"sameModule":false,"sameFactory":true}`를,
C12b는 `{"join":"b/c","twoHours":7200000,...}`를 출력한다(native가 빌드되지 않아 비교는 하지 않음).

## 발견한 native 차이

### D-C05 `JSON.parse(text) as T`가 native에서는 검사되는 변환이다

Node에서는 단언이 지워져 값이 그대로 지나가지만, native는 파싱한 값이 `T`와 맞지 않으면
`TypeError: expected <type> at $.<path>, got <type>`을 던진다. 관찰한 경우:

| 입력 | Node | native |
| --- | --- | --- |
| 필수 필드 없음(`parentId`) | 통과, `undefined` | `expected null \| string at $.parentId, got undefined` |
| `usage?: Usage`에 `null` | 통과 | `expected object \| undefined at $.usage, got null` |
| `tags: string[] \| null`에 문자열 | 통과 | `expected array \| null at $.tags, got string` |
| `string \| null`에 숫자 | 통과 | `expected null \| string at $.parentId, got number` |
| 중첩 필드 `usage.input: number`에 문자열 | 통과 | `expected number at $.usage.input, got string` |
| `type: "message"`에 `"other"` | 통과 | **통과** (문자열 literal은 검사하지 않음) |
| 선언에 없는 추가 필드(`extra`)만 있음 | 통과 | 통과 |

같은 줄을 `unknown`으로 읽어 직접 좁히면 두 빌드가 같다. 최소 재현: `test/scriptc-repros/json-parse-as-checked-cast.ts`.
Pi의 `.stage/pi/packages/*/src`에는 `JSON.parse(...) as 대문자로 시작하는 타입` 형태가 37곳 있고, 그중
`session-manager.ts`의 `parseSessionEntries`/`parseSessionEntryLine`은 예외를 잡아 그 줄을 건너뛴다. 따라서 현재 타입과
맞지 않는 오래된 session 줄은 native에서 조용히 빠질 수 있다. **이 영향은 추론이며 session 파일로 확인하지는 않았다.**

### D-C08 Pi `parseToolCallArguments("[1]")`의 오류 문구

D-C05와 같은 원인이 Pi 코드 안에서 드러난다. `parseJsonWithRepair<T>`의 `JSON.parse(json) as T`가 native에서 검사되어,
배열 인자에 대해 Pi 자신의 문구 `Tool arguments must be a JSON object` 대신
`expected null | object at $, got array`가 `argumentsError`(모델에게 돌아가는 문구)에 들어간다. 결과(`arguments: {}`,
오류 있음)는 같다. JSON 문법 오류의 V8 문구(`Unexpected end of JSON input`,
`Expected property name or '}' in JSON at position 1 (line 1 column 2)`)는 native도 똑같이 냈다.
UTF-8 분할, `SseDecoder`(모든 분할 지점에서 불일치 0), partial JSON은 모두 같았다.

### D-C09 spawn 실패 시 `close` 이벤트 시점

없는 명령이나 없는 cwd로 spawn하면 두 빌드 모두 `error`(ENOENT) 뒤 `close`(code -2)를 낸다. Node는 `close`를 다음 tick에
내지만, native는 `error` 처리기의 Promise 후속 코드가 실행되기 전에 이미 `close`를 냈다(`closeSeenByContinuation`
false/true). 최소 재현: `test/scriptc-repros/spawn-error-close-same-tick.ts`. exit→close 순서, 출력, SIGTERM kill,
그룹 kill로 손자 종료(셸만 kill하면 손자가 남음), 137 상태는 같았다.

### D-C10 `process.argv`와 `import.meta.url`의 모양

| 항목 | Node(번들) | native |
| --- | --- | --- |
| `argv[0]` | node의 절대 경로 | `"scriptc"` |
| `argv[1]` | 스크립트의 절대 경로 | 실행할 때 쓴 경로 그대로(`./out/native/c10-modules`, PATH로 찾으면 이름만) |
| `import.meta.url` | 실행 중인 `out/node/c10-modules.mjs` | **빌드 시점의 `.ts` 소스 경로** (`import.meta.dirname`도 소스 디렉터리) |

`execPath`, `cwd`는 둘 다 절대 경로였다. 모듈 평가 순서, singleton, 동적 import(없는 모듈은 둘 다
`ERR_MODULE_NOT_FOUND`)는 같았다. 최소 재현: `test/scriptc-repros/argv-import-meta-shape.ts`. 실행 파일 옆의 파일을
`import.meta.url` 기준으로 찾는 코드는 native에서 빌드한 기계의 소스 트리를 가리키게 된다.

### D-C11b `WebAssembly.Memory`에 `grow()`가 없다

native 실행 파일도 wasm을 실제로 실행한다(validate, instantiate, import 호출, i32 overflow, 데이터 세그먼트, trap의
`WebAssembly.RuntimeError`, LinkError 자리의 TypeError, CompileError 모두 같음). 다만 export된 memory와
`new WebAssembly.Memory()` 모두 `typeof grow === "undefined"`라 `mem.grow(1)`이
`TypeError: mem.grow is not a function`이 된다. 최소 재현: `test/scriptc-repros/wasm-memory-grow-missing.ts`.

## 차이 아님, 참고 관찰

- C07: `Compile(...).IsAccelerated()`는 Node `true`, native `false`(native는 `new Function` JIT 대신 typebox의 해석 경로를
  쓴다). 엔진 세부라 stderr로만 출력하고 비교에서 뺐다. 검사·오류 결과는 41줄 모두 같았다.
- C03: `AbortSignal.timeout`의 타이머는 두 빌드 모두 프로세스를 붙잡지 않는다. 처음 버전은 둘 다 그 단계를 출력하지 않고
  끝났고, 지금은 ref된 guard 타이머로 기다린다.
- C02: 모듈 최상위에서 시작한 코드에서 `nextTick`이 Promise 작업 뒤에 실행되는 Node의 순서를 native도 따랐다.

## 계획과 다르게 나온 것

- C11: 계획은 "worker_threads는 island 필요"였지만 0.5.2의 실제 진단은 island 계열이 아니라 SC2020(eval worker는
  lowering 없음)이다. 따로 scratch에서 파일 entry worker(`new Worker(new URL("./w.ts", import.meta.url))`)를 빌드해 보니
  **native로 빌드되고 실행도 됐다**(`{"got":42}`). Node 번들 쪽은 같은 상대 경로로 worker 파일을 찾을 수 없어서 이 형태는
  비교 probe로 만들지 않았다.
- C12: 계획은 "createRequire → SC8005"였지만 실제로는 형태마다 달랐다(모두 scratch에서 직접 빌드함).
  `createRequire` + `require("node:path")`는 native로 빌드·실행됨(`a/b`), ESM `import ms from "ms"`(CJS 패키지)도
  빌드·실행됨(`7200000`), `require("ms")`는 SC2013(C12b), 계산된 specifier의 `require(name)`은 SC2020, `node:vm`은 SC1010,
  `jiti`는 SC8005(C12). `readline.createInterface`는 빌드는 됐다(실행은 하지 않음).

## probe를 쓰며 만난 빌드 제한 (probe를 고쳐 피함)

probe가 해당 기능 자체를 다루지 않으므로 아래는 피해 갔고, 각 위치에 주석을 남겼다.

| 진단 | 내용 | 피한 방법 |
| --- | --- | --- |
| SC1071 | `AsyncGenerator<_, _, string \| undefined>`에 값 없는 `.next()` | TNext를 `unknown`으로 (C01) |
| SC1071 | TReturn이 `void`인 generator에 `.return(undefined)` | `.return()` (C01) |
| SC1090 | `'void' values where 'string' is expected` — `.then(() => arr.push(...))`가 섞인 Promise 체인 | 각 callback의 반환 타입 명시 (C02) |
| SC2020 | `Promise.any`에 배열 literal을 바로 넘김 | `Promise<string>[]` 변수로 (C02) |
| SC2020 | `process.listeners` | 제거 (C03) |
| SC0001 | `NaN === NaN` 같은 TS 오류도 빌드 오류 | 변수로 비교 (C06) |
| SC1010 | `probes/tsconfig.json`이 `../tsconfig.json`을 extends하면 scriptc가 상속된 `paths`를 풀지 못함 | 파일 이름을 `probes/tsconfig.typecheck.json`으로 해서 scriptc가 루트 tsconfig를 쓰게 함 |

`probes/webassembly-globals.d.ts`는 tsc용 WebAssembly 타입 선언이다(lib ES2024와 @types/node에 없음). scriptc는 이
파일을 읽지 않는다.

## 파일

- `probes/c01-…ts` … `probes/c12b-…ts`, 보조 모듈 `probes/c10-lib/`, `probes/c12-lib/`
- `scripts/run-probes.mjs` — 순차 실행, 다른 scriptc 빌드가 둘 이상 돌고 있으면 기다림
- 최소 재현: `test/scriptc-repros/json-parse-as-checked-cast.ts`, `spawn-error-close-same-tick.ts`,
  `argv-import-meta-shape.ts`, `wasm-memory-grow-missing.ts`
