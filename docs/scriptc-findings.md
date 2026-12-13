# scriptc 0.5.2 감사 결과

Pi를 islands-off native profile로 컴파일하면서 실제로 만난 문제를 기록한다. 각 항목에 재현 위치와 pi-scriptc의 대응을 적는다.
여기 적지 않은 문제가 없다는 뜻은 아니다. 이 목록은 이 저장소가 지나간 경로에서 관찰한 것만 담는다.

## 1. 잘못된 컴파일과 layout 문제 (1.1, 1.2는 오류 없이 결과가 달라짐)

### 1.1 `Array.map` callback의 여러 object literal 모양 → 이후 멤버 쓰기 소실

callback이 서로 다른 모양의 object literal을 반환하고 반환 타입이 추론되면, 결과 배열 원소에 나중에 쓴 멤버
(대상 union의 한쪽에만 선언된 멤버)가 **오류 없이 사라진다**. Pi에서는 OpenAI tool 정의의 `cache_control` 표시가
native에서만 빠졌다. 요청 본문 비교로 발견했다.

- 재현: `test/scriptc-repros/map-literal-layout-write-loss.ts` (`conv1`은 소실, 반환 타입을 명시한 `conv3`은 정상)
- 대응: patch 0007에서 `tools.map((tool): OpenAI.Chat.Completions.ChatCompletionTool => …)`로 반환 타입 명시.

### 1.2 `FileHandle.createReadStream()` 비동기 반복이 끝나지 않음

`for await (const chunk of handle.createReadStream())`가 native에서 한 번도 yield하지 않고, event loop가 비면서
프로세스가 **종료 코드 0으로 조용히 끝난다**. Pi의 `read` 도구가 결과 없이 끝나는 증상으로 나타났다.

- 재현: `test/scriptc-repros/filehandle-readstream-hang.ts`
- 대응: patch 0012에서 `handle.read` 반복(64 KiB)으로 바꿈. 작은 파일, 200 KB, 1바이트, `/proc` 파일에서 Node와 같음을 확인.

### 1.3 같은 interface가 문맥에 따라 다른 layout을 받음 (빌드 오류로 드러남)

Pi의 `Extension` interface 하나가 native 빌드 안에서 두 가지 layout으로 펼쳐졌다. 한쪽은 `toolRenderers`의 resolver
반환형이 `unknown`으로 잘렸고, 다른 쪽은 도구 `execute`의 `onUpdate` 인자가 `(unknown) => void`로 잘렸다. 같은 파일에서
둘 다 `Promise<Extension>`으로 선언한 두 함수 사이의 `return`조차 SC2002("record shapes must match exactly")로 거부됐다
(`loader.ts`, `runner.ts`의 `emit` 인스턴스 27곳, `resource-loader.ts`). 진단의 타입 문자열은 4096자에서 잘려서 갈라지는
지점을 직접 찾아야 했다(전체 로그에서 expected/got 문자열의 첫 차이 위치를 비교).

- 공통점: 잘린 두 곳 모두 `ToolDefinition<any, any, any>`를 `Pick`으로 다시 쓰는 타입(`ToolRenderers`, `ToolInfo`)과
  `any` 기본값 generic(`AgentToolUpdateCallback<T = any>`)에 걸려 있었다. 원인을 컴파일러 안에서 확인하지는 못했다.
- 작은 재현(같은 타입을 import해 같은 패턴을 쓰는 파일)에서는 재현되지 않았다. 전체 그래프에서 타입을 처음 만나는 경로에
  따라 달라지는 것으로 보인다.
- 대응: patch 0017에서 `ToolRenderers`와 `ToolInfo`를 `Pick` 대신 필드를 직접 적은 타입으로 바꿈. 이후 해당 오류 31개가
  모두 사라졌다. 타입 검사(tsc) 결과는 그대로다.

### 1.3b 중첩 loop 안에서 `return`하는 함수의 마지막 `return undefined`

`string | undefined`를 반환하는 함수가 중첩 loop 안에서 값을 반환하면, 끝의 `return undefined`가 native에서
`undefined is not representable in the target union`을 던진다. 전체 프로그램에서는 호출하는 쪽의 SC2003으로 나타났다.

- 재현: `test/scriptc-repros/nested-loop-return-undefined.ts`
- 대응: cross-spawn-lite의 `which`는 찾지 못하면 `""`를 반환한다.

### 1.4 EventEmitter 이벤트 시그니처는 프로그램 전체에서 이름당 하나

scriptc는 이벤트 이름 하나에 인자 tuple 하나를 프로그램 전체에서 요구한다. 서로 다른 EventEmitter 하위 클래스라도
`"data"`를 쓰면 모두 같은 인자 타입이어야 한다. **도달하지 않는 코드도 센다**: barrel로 import만 되고 한 번도 만들어지지
않는 tui의 `StdinBuffer`(`"data"`에 string)가 컴파일러 자체 undici shim(`"data"`에 `Uint8Array`)과 충돌했다. 오류(SC2020
"the event 'data' with conflicting argument types")는 shim 쪽에만 보고되고 원인 클래스를 가리키지 않는다.

- 재현: `test/scriptc-repros/event-name-signature-program-wide.ts`
- 대응: patch 0020. 대화형 터미널(`StdinBuffer`, `ProcessTerminal`)을 profile 치환으로 뺐다([architecture.md](architecture.md)).
- 참고: child stdout, `process.stdin`, `Readable` 타입 값의 listener(string, `Uint8Array`)는 충돌하지 않았다.

### 1.5 다른 layout의 멤버에 넣은 배열은 복사된다 (SC6001, 오류 없이 결과가 달라짐)

`filter()` 결과처럼 layout이 다른 배열을 object literal의 멤버에 넣으면 native는 멤버의 layout으로 **변환하며 새 배열을
만든다**. Node에서는 두 이름이 한 배열이므로, 멤버를 통한 제자리 수정(`event.messages.push(...)`)이 원래 변수에 보이지
않게 된다. Pi의 extension runner는 `{ type: "context", messages: visibleMessages }`를 handler에 주고 수정을
`visibleMessages`로 다시 읽는다. 그래서 `context` handler의 제자리 수정이 native에서만 **조용히 사라졌다**(컴파일된 static
extension과 sidecar extension 모두). `turn_end`/`agent_before_settle`의 `event.entries`도 같다.

- 발견: dynamic extension conformance(`probe context` 메시지 누락). 확인: native runner에 임시 trace를 넣어 handler 직후
  `event.messages.length = 2`, `visibleMessages.length = 1`을 관찰했다.
- 재현: `probes/c06b-layout-copy.ts`(`expect: diverges`). 작은 재현에서는 scriptc가 SC6001 경고("converting ... copies
  it ... under Node both names refer to one object")를 낸다. 전체 빌드에서는 경고 727개 중 25개만 출력되고 나머지는
  "876 more warnings not shown"으로 숨는다. `scriptc coverage --print=diagnostics`가 전체 목록을 준다.
- 대응: patch 0022에서 runner가 제자리 수정을 event 객체(`event.messages`, `event.entries`)에서 읽는다. Node에서는 같은
  배열이라 동작이 같다.

### 1.6 SC6001 전수 조사 (worker 진입점에서 도달하는 728곳)

`scriptc coverage src/worker/cli.ts --coverage reached --print=diagnostics`로 SC6001 경고 728곳을 모두 뽑았다. 그중
쓰기나 identity 비교가 복사본과 원본을 구별할 수 있는 곳을 조사했다. 판정마다 별도 검증자가 반박을 시도했다. 대부분은
읽기만 하는 변환이라 무해했다. runner/SDK 98곳과 coding-agent 나머지 288곳 등은 결과가 같다. 결과가 달라지는 곳은 셋으로
확인됐다.

| 위치 | 무엇이 달라지나 | 처리 |
| --- | --- | --- |
| `agent-loop.ts` `streamAssistantResponse`: `Object.assign(await response.result(), { thinkingLevel })` | 교차 타입(`AssistantMessage & {...}`)은 자기 layout을 가진다. 그래서 loop context, `message_end` event, 반환값에 넣을 때마다 따로 복사됐다. native에서 `message_end` handler의 메시지 교체가 agent의 다음 요청 context와 `turn_end`에 닿지 않았다. `turn_end` boundary가 한 turn에 두 번 dispatch됐다(`_boundaryDispatchedMessages`는 identity 기반 `WeakSet`). 그래서 extension이 `turn_end`에 넣은 entry가 두 번 기록됐다 | patch 0024: 필드를 직접 대입해 평범한 `AssistantMessage`로 둔다(Node에서는 같은 객체에 같은 쓰기). 이것으로 `message_end` 교체가 다음 요청에 닿는다(conformance `dynamic-edge-cases`). 작은 재현에서는 identity도 돌아왔다. 전체 worker에서는 `turn_end` event가 여전히 다른 객체를 실었다. 복사하는 경로는 경고 목록에서 찾지 못했다. 그래서 patch 0026이 dispatch 확인에 내용 key fallback(native 전용)을 더하고, patch 0023이 entry ID를 내용으로 찾는다. Node에서는 두 fallback 모두 쓰이지 않는다 |
| `openai-completions.ts` `addCacheControlToLastTextPart(content: ReadonlyArray<{ type: string }>)` | 역할별 content 배열이 helper 인자로 변환되며 복사됐다. 그래서 `cache_control` 표시가 복사본에만 쓰였다. compat `cacheControlFormat: "anthropic"`에서 이미 배열인 user/assistant/tool content의 마지막 text part에 표시가 빠진 채 요청이 나갔다(문자열 content와 tool 정의는 정상) | patch 0025: 표시한 part로 바꾼 새 배열을 content에 넣는다. 요청 body는 Node와 같다. conformance `provider-cache-control`이 고정 |
| `agent-session.ts` `getSystemPromptOptions: () => this._currentBaseSystemPromptOptions()` | `NormalizedBuildSystemPromptOptions`를 `BuildSystemPromptOptions`로 돌려주며 얕게 복사한다. Node에서는 extension이 반환값의 최상위 필드를 바꾸면(`appendSystemPrompt = ...`) 살아 있는 기본 옵션이 바뀐다. native static extension에서는 그 쓰기가 사라진다(중첩 배열/객체 수정은 공유됨) | 기록만 함. 반환값 수정은 문서화된 API가 아니다. dynamic extension은 두 런타임 모두 snapshot을 받으므로 원래 닿지 않는다 |

patch 0024 뒤 다시 뽑은 목록에는 728곳 대신 707곳이 남았다. `streamAssistantResponse`의 경고가 사라졌다. 남은 경고 중
`finishTurn`과 `turn_end` event 사이의 경로에 있는 것은 없다. 그런데 native 전체 빌드에서 두 곳의 메시지 identity가 여전히
달랐다(sidecar trace에서 turn_end handler가 turn마다 두 번 실행). 즉 **경고 없는 identity 차이**가 적어도 하나 있다. 원인은
찾지 못했다. 그래서 identity에 기대는 native 경로에는 내용 기반 fallback(0023, 0026)을 두었다.

남은 위험: 경고 목록은 도달한 코드 기준이다. extension이 새 경로로 같은 패턴을 만들면 다시 생길 수 있다. 작은 재현에서는
경고가 정확히 그 줄을 가리키므로, 의심되는 곳은 `zz-*.ts` 진입점으로 몇 초 안에 확인할 수 있다.

## 2. 관찰 가능한 런타임 차이 (문서화한 divergence)

| ID | 내용 | 영향 | 처리 |
| --- | --- | --- | --- |
| D1 | native `fetch` 오류에 `cause`가 없다. 스트림이 끊기면 Node는 `other side closed (UND_ERR_SOCKET)`, native는 `fetch failed`만 보고 | provider 오류 메시지 문구 | 허용 차이로 기록 (`experiments/probes/fetch-error-cause.ts`) |
| D2 | `JSON.stringify` 키 순서: native는 선언된 멤버를 먼저 쓴다 | JSON 바이트열(의미는 같음) | conformance는 키를 정렬해 비교. 바이트 단위 동일성은 주장하지 않음 |
| D3 | `spawnSync` 옵션 값이 `undefined`(`cwd: undefined`, 없는 선택 필드에서 읽은 `o.cwd`, `timeout`)면 native는 `TypeError: undefined is not representable ...`을 던진다. Node는 "없음"으로 취급 | 해당 호출 실패 | patch 0019의 `spawnProcessSync`는 호출자가 실제로 쓰는 `encoding`, `env`, `stdio`만 받고 `env`가 없으면 `process.env`를 넘긴다. 재현 `test/scriptc-repros/spawnsync-undefined-option.ts` |
| D4 | 없는 명령의 `spawnSync`(ENOENT): Node는 `stdout`/`stderr`가 `null`, native는 `""` (`status`, `error.code`는 같음) | `null` 검사를 하는 호출자 | 기록만 함 |
| D5 | `{ ...base, ...over } as U`(판별자 없는 record union)로 만든 값에서 다른 arm의 필드가 JSON에는 남지만 `"z" in v`는 native에서 `false` | `in` 검사 | 기록만 함. staged 소스에서 compat 객체에 `in`을 쓰는 곳은 찾지 못함(grep). 재현 `test/scriptc-repros/spread-union-in-operator.ts` |
| D6 | `JSON.parse(text) as T`가 native에서는 **검사하는 변환**이다(모양이 다르면 실패) | 세션 파일의 오래된 줄 등 | probe C05, [probes.md](probes.md). 재현 `test/scriptc-repros/json-parse-as-checked-cast.ts` |
| D8 | yaml: 명시적 `? key` 항목 뒤에 일반 `key:`가 오는 block map을 native는 `TypeError: expected boolean at $[1].explicitKey`로 거부 | skill/prompt frontmatter (드묾) | 기록만 함. `test/yaml-minimatch-native.test.mjs`가 알려진 차이로 고정 |
| D9 | POSIX class glob(`[[:alpha:]]` 등): `@isaacs/nonrecursive-glob-match`의 한 원소 tuple 분해가 native에서 실패 | package 설정 패턴, `--models` glob (드묾) | 같음 |
| D10 | proper-lockfile-lite: native에서 처리하지 않은 치명적 signal로 죽으면 lock 디렉터리가 남는다(scriptc에 `process.listeners`가 없어 signal-exit 규칙을 적용할 수 없음) | 다음 lock은 stale 시간 뒤에 가져감 (원본에서 SIGKILL 때와 같음) | adapter 머리말 |
| D7 | spawn 실패 시 `close` 이벤트 시점, `process.argv`/`import.meta.url` 모양, `WebAssembly.Memory.grow` 없음 | 해당 API를 쓰는 코드 | probe C09, C10, C11b, [probes.md](probes.md) |

## 3. 지원하지 않는 언어·런타임 기능 (빌드 거부)

| 기능 | 진단 | Pi에서 만난 위치 | 대응 |
| --- | --- | --- | --- |
| `as any`를 통한 쓰기 | 빌드 오류 | openai-completions 요청 파라미터 | patch 0007: index signature 인터페이스 |
| `Object.assign` | 빌드 오류 | bash/powershell 도구 정의 | patch 0008: spread literal |
| `Object.defineProperty` | 빌드 오류 | streaming-json | patch 0006: native 분기 |
| 클래스 인스턴스에 대한 `Proxy` | 빌드 오류 | theme 전역 | patch 0008: 초기화 없는 `let` |
| 라이브러리 함수를 값으로 사용 | 빌드 오류 | ls 도구의 `fsStat` | patch 0008: async wrapper |
| `{} as Record<…>` (partialRecordAssertion) | `partialRecordAssertion:cyclic` (위치가 `theme.ts:1:1`로 표시됨) | `splitThemeColors` | patch 0008: `Partial<Record>`로 모은 뒤 한 번 단언 |
| `in Object.prototype` | 빌드 오류 | schema compiler | patch 0003: 이름 목록으로 대체 |
| 넓은 record의 aliasing 대입 | SC2021 | 비용 계산 tier | patch 0005: 필요한 값 복사 |
| union 변환 | SC2003 | cache-control, ls stat | null 검사, wrapper |
| `readline.createInterface`(child stdout) | island 필요 | grep/find | patch 0011 + `line-reader.ts` |
| CJS `require`/`createRequire` | SC8005 (island 필요) | provider-env, 확장 loader | patch 0010, 0014 |
| `worker_threads` | island 필요 | 이미지 resize worker | overlay `image-resize.ts`(in-process) |
| 중첩된 generic 함수 선언 | SC1090 (top-level generic 함수 선언만 지원) | rpc 모드 `createDialogPromise<T>` | 의존 값을 인자로 받는 top-level 함수로 옮김 |
| `process.stdin`을 `Readable` 인자로 전달 | SC1090 (`'WriteStream' values where 'Readable' is expected`) | rpc 모드 JSONL reader | stdin 전용 reader `attachJsonlStdinReader` |
| `data` listener 인자가 `string \| Buffer` union | SC1090 (`Uint8Array` 또는 `string` 하나만) | 같은 곳 | `Uint8Array` listener + `StringDecoder` |
| child stdio를 `net.Socket`으로 cast해 `ref`/`unref` | SC2003 (`Readable` → `Socket \| undefined`) | 확장 sidecar 연결 | child의 `ref`/`unref`만 사용, worker가 끝날 때 host를 명시적으로 종료 |
| generic helper가 반환한 `readonly T[] \| undefined`를 `Array.isArray`로 좁혀 capture | SC1090 (runtime-optional capture) | sidecar ctx snapshot | helper 안에서 배열을 만들고 `!== undefined`로 좁힘 |
| key를 바꾸는 mapped type으로 만든 generic 값의 rest binding (`const { open, ...rest } = options`) | SC1031, SC2008 | schema `obj`, `openObject` | patch 0018: destructuring에 generic이 아닌 타입을 붙임 |
| `Record<string, V>`를 특정 record 타입으로 cast (`as unknown as T`도 꿰뚫어 봄) | SC2002 | compat schema 병합 | patch 0018: Record를 그대로 반환하고 런타임 모양이 없는 타입에서만 cast |
| 서로 다른 literal record의 union에 `Object.entries`, `Record` 두 개의 spread | SC2020, SC1090 | 같은 곳 | patch 0018: 넓힌 타입으로 반복, 제자리 쓰기 |
| class의 generic private method가 `<unknown>`으로 추가 인스턴스화됨 | SC1090 | schema compiler `dynamicLookup` | patch 0018: module 수준 generic 함수로 옮김 (작은 재현에서는 안 나옴) |
| 해결되지 않은 generic 매개변수의 선택적 함수 멤버 호출 (`options.transformHeaders(...)`) | SC1090 | `models.ts` `applyAuth` | patch 0018: 타입을 명시한 local로 복사해 호출 |
| 멤버 읽기 두 번째에 `Array.isArray` 좁히기가 적용되지 않음 (전체 프로그램에서만) | SC1090 | `streaming-json.ts` | patch 0018: local로 좁힘 |
| `on`에 `() => void`가 넘어가는 프로그램에서 가변 인자 라이브러리 함수를 `() => void`로 저장 | SC1090 | proper-lockfile release | patch 0019: `() => release()`로 감쌈 |
| `T = void`인 generic record를 destructuring | SC2001 | auth storage `withLock` | patch 0019: 멤버로 읽음 |
| 하나의 record 값을 판별자 없는 record union으로 변환 (`as U`도 불가) | SC2003 | provider compat 병합, MCP 서버 설정 | patch 0019: spread literal로 만들거나 판별 arm별로 cast |
| `spawnSync` 옵션 모양 (옵션은 inline literal, `env`는 `undefined`가 아닌 record, `stdio`는 literal·literal union·3-tuple) | SC1090 등 | `utils/child-process.ts` | patch 0019: 호출자가 쓰는 필드만 받는 `SpawnProcessSyncOptions` |
| npm `ignore`@7.0.8 (replacer tuple 배열, union의 문자열 변환, `matcher.test` 호출) | SC8005 (gap island) | skills, package manager | `ignore-lite` adapter (차이 테스트 포함) |

## 4. 런타임 표현 오류

| 메시지 | 위치 | 대응 |
| --- | --- | --- |
| `undefined is not representable in a Theme slot` | 초기화 전 theme 전역 | patch 0008 |
| `undefined is not representable in the target union` | `tool-definition-wrapper.ts` ctx 인자 | patch 0008: 선택적 ctx 시그니처로 cast |
| `expected object at $.~unsafe, got null` (시작 직후, `model-config.ts`의 `Type.Optional(ThinkingLevelMapSchema)`) | typebox `TUnsafe<T>`는 `'~unsafe': T`로 선언하지만 `Unsafe()`는 `null`을 저장한다. native는 선언된 field 타입을 런타임에 확인한다 | `patches/deps/declarations.json`: 설치된 typebox의 선언만 `T \| null`로 고친다(JS는 그대로). `scriptc types patch`의 selector 문법은 `~`가 든 멤버 이름을 표현하지 못해(`'TUnsafe.~unsafe' is not a selector`) 쓸 수 없었다 |

### 4.1 sidecar의 JSON 값과 checked cast

native에서 `unknown`(JSON) 값을 선언된 타입으로 cast하면 런타임에 검사한다. Node는 검사하지 않는다. 그래서 Pi가
in-process에서 너그럽게 읽는 untyped(JS) extension의 값이 sidecar를 건너면 native에서만 실패했다. 실행 중 하나를 찾고
(`ctx.ui.input(title, placeholder)`의 빠진 `opts`가 JSON `null`로 와서 `expected object | undefined at $, got null`),
bridge 전체를 감사해 같은 종류를 모았다(검증된 항목 10개).

| 값 | native 증상 | 대응 |
| --- | --- | --- |
| 빠진 선택 인자 → `null` | action 실패 | host가 끝의 `undefined` 인자를 보내지 않음, native `optionalArg` |
| `onUpdate`에 `content` 없는 partial | stdout listener에서 throw → **native process 종료** | `normalizeToolResult`, stdout 처리 전체를 try/catch (`(protocol)` 보고) |
| tool에 `label`/`description` 없음 | import 실패, 늦은 등록은 process 종료 | host가 descriptor 필수 멤버를 채움 |
| handler가 `true`나 null 멤버 반환 | `tool_call`이 cast 오류로 막힘, `tool_result` patch 전체 거부 | `normalizeHandlerValue` |
| tool 결과에 `content` 없음 | malformed 오류 | upstream처럼 `content ?? []` |
| `registerProvider`의 `oauth: { name }` 껍데기 | provider 전체 거부 | 함수가 든 멤버는 통째로 빼고 보고 |
| `modelRegistry.complete`에 `timestamp` 없는 메시지 | cast 오류 | host가 Pi의 필수 멤버를 채움 |
| `pi.events.emit(ch, undefined)` | listener가 `null`을 받음(양쪽 runtime) | `data` 멤버를 보내지 않음 |

이 규칙은 `overlays/.../pi-scriptc/ext-wire.ts`에 있고 host와 native가 같은 함수를 쓴다. conformance 시나리오
`dynamic-edge-cases`(`test/fixtures/extensions/edge.js`)가 두 runtime에서 확인한다. 감사에서 나온 기능 차이(dialog/
`complete`의 abort signal, model catalog)도 고쳤다([plugins.md](plugins.md)).

## 5. 진단과 도구 사용에서 알게 된 것

- SC8005("calls into Node.js but no libnode pack")는 원인 모듈 이름을 항상 알려주지 않는다. 도구별 작은 entry로
  bisect해서 원인(photon 타입, readline)을 찾았다.
- `--define`은 상수 치환만 하고 죽은 분기를 제거하지 않는다. 실행되지 않는 분기도 컴파일 가능해야 한다.
- `scriptc coverage`를 `openai` SDK 전체에 돌리면 메모리가 부족해 끝나지 않았다. SDK 대신 필요한 표면만 구현한
  adapter를 쓰는 이유다.
- `scriptc types patch <pkg> <selector> <type>`의 selector는 `Name.member` 꼴만 받는다. `TUnsafe.~unsafe`,
  `TUnsafe['~unsafe']`, `TUnsafe["~unsafe"]`는 모두 거부되었다. 그런 멤버는 선언 파일을 직접 고쳐야 한다(4절).
- 진단 문자열 일부(`partialRecordAssertion:cyclic`)는 문서에 없고 컴파일러 바이너리 안에서 찾아 의미를 확인했다.
- SC8005(island 필요)는 다른 컴파일 오류가 모두 사라진 **뒤 단계**에서만 보고된다. 오류 수가 0에 가까워져도 island가
  숨어 있을 수 있다.
- 진단에 찍히는 타입 문자열은 4096자에서 잘린다. 큰 record 타입의 expected/got 차이는 전체 로그에서 두 문자열의 첫 차이
  위치를 직접 비교해 찾았다.
- 전체 프로그램에서만 나오고 같은 패턴의 작은 재현에서는 안 나오는 오류가 여럿 있었다(1.3, `dynamicLookup`,
  `streaming-json`). 타입을 처음 만나는 경로에 따라 결과가 달라지는 것으로 보인다.

## 6. Node islands

### 6.1 island 정책은 이 버전에서 "보고만" 한다

`scriptc build --help`에 따르면 `--node-islands`, `--node-island`는 0.5.2에서 report-only다. coverage는 build가 고를
island를 보고하지만 build 자체는 예전처럼 컴파일한다. 그 결과 npm 패키지는 두 가지로 갈린다.

- **object-model island** (sloppy mode `this` 등): build가 Node를 부르는 코드로 남기고, libnode pack이 없으면
  `SC8005 this program calls into Node.js`로 실패한다. 이 오류의 hint는 원인 패키지를 **이름으로 알려주지 않을 수 있다**.
  `scriptc coverage <entry> --coverage reached`의 "Node islands" 절이 원인을 보여준다(전체 worker에서도 메모리 안에 끝남).
- **gap island** (scriptc가 컴파일해야 하지만 아직 못 하는 패키지): build는 성공하고, 지원하지 않는 문장은
  **실행될 때 던지는 fence**로 컴파일된다(coverage의 "deferred to runtime"). 빌드 성공만으로는 알 수 없고, 그 경로를
  실행해야 드러난다. module 초기화 중에 실행되는 fence라면 프로그램이 시작하자마자 죽는다.

Pi worker에서 관찰한 것(coverage, reached 모드):

| 패키지 | 종류 | 첫 이유 | Pi에서 실행되는가 | 대응 |
| --- | --- | --- | --- | --- |
| `retry`, `signal-exit` (proper-lockfile 의존) | object-model → 해결 | sloppy-mode `this` | 예 (`lockSync`/`lock`) | proper-lockfile-lite adapter (retry 이식, signal-exit는 `exit` listener만) |
| `proper-lockfile` | gap → 해결 | `fs`를 값으로 전달 (lock, unlock, check) | 예: `lockSync`도 `lock`을 거침 | proper-lockfile-lite adapter |
| `hosted-git-info` (+ `lru-cache`) | gap → 해결 | record에 동적 key로 쓰기 (`addHost`) | **module 초기화에서** | hosted-git-info-lite adapter (`fromUrl`과 Pi가 읽는 필드) |
| `cross-spawn` (+ `which`, `isexe`) | gap → 해결 | 비-literal spawnSync 옵션, `process.chdir` 값 | Windows에서만 | cross-spawn-lite adapter (Windows native 실행은 미검증) |
| `diff` | gap → 해결 | `formatPatch`의 필드 복합 대입 | **예**: 파일 내용을 모두 지우는 edit (native에서 edit 실패) | diff-lite: 실제 패키지를 다시 내보내고 `formatPatch`만 이식 |
| `yaml` | gap (남음) | `delete this.directives` | 아니오: Pi는 `parse(text)`만 쓰고 version은 1.1/1.2뿐 | 없음. `test/yaml-minimatch-native.test.mjs` |
| `minimatch` | gap (남음) | 계산식을 extends하는 class (`defaults`) | 아니오: Pi와 의존 패키지 모두 `defaults`를 부르지 않음 | 없음. 같은 테스트 |
| `ignore` | gap → 해결 | REPLACERS tuple 등 | 예 | ignore-lite adapter |

native profile은 island를 하나도 쓰지 않는다. island가 필요한 코드는 위 표대로 profile에서 빼거나 대체했다.
island 경계 자체의 동작(callback, Promise, Buffer, identity)은 probe C12에서 다룬다([probes.md](probes.md)).

## 7. Windows (계획의 주 대상)

### 7.1 막힌 것과 우회 방법

scriptc 0.5.2 그대로는 Windows용 native worker를 만들 수 없다. 공식 windows-x64 runtime pack에 ICU가 없어서다.
[scriptc-intl-windows](https://github.com/seo-rii/scriptc-intl-windows)(같은 계정의 비공개 저장소)가 이 pack에 ICU
78.3 기반 Intl을 더하는 overlay다. 이것을 설치하고 **Linux에서 cross-build**하면 worker가 만들어진다(아래 7.2).
Windows host에서 직접 빌드하는 길은 여전히 막혀 있다.

| 현상 | 어디서 | 근거 / 지금 상태 |
| --- | --- | --- |
| `error SC3002: the windows-x64-msvc runtime pack has no Intl support: it carries no ICU, and only the linux-x64-gnu and macos-arm64 packs ... provide Intl` | Linux에서 `SCRIPTC_TARGET=x86_64-windows-gnu`로 worker 전체를 cross-build (`@scriptc/runtime-win32-x64-msvc@0.5.2`) | Pi는 도달 코드에서 Intl을 쓴다: `localeCompare` 25곳, `toLocaleString` 16곳, `String.prototype.normalize` 11곳, `toLocaleTimeString`, `Intl.Segmenter`(staged 소스 grep, 21개 파일). 이것들을 바꾸면 정렬·숫자 표기·grapheme 처리가 Node와 달라지므로 patch로 덮지 않았다. **scriptc-intl-windows overlay를 설치하면 해결된다** |
| 빌드된 Windows worker가 시작하자마자 `ERR_INVALID_FILE_URL_PATH`로 끝남 (`config.ts`) | overlay로 cross-build한 worker를 Wine에서 실행 | native binary의 `import.meta.url`은 빌드한 기계의 소스 경로다. Linux에서 만든 Windows binary에는 `file:///home/...`이 들어가고, Windows의 `fileURLToPath`는 드라이브 문자가 없는 이 URL을 거부한다. patch 0027: native 빌드는 Pi의 Bun binary처럼 실행 파일 위치(`process.execPath`)로 자기 위치를 찾는다. 확장 loader의 `.ts` 판정도 URL의 pathname으로 바꿨다 |
| `process.on("SIGHUP", …)`이 `uv_signal_start EINVAL`을 던짐 (print·rpc·interactive mode의 종료 처리) | 같은 worker를 Wine에서 실행 | scriptc의 Windows runtime은 C runtime의 `signal()`이 받는 신호(SIGINT, SIGTERM, SIGBREAK 등)만 등록한다(`scr_events.c`의 `scr_signal_on`). Windows의 Node는 콘솔 창 닫힘을 SIGHUP으로 흉내 내지만 scriptc는 그렇지 않다. patch 0028: native Windows 빌드는 SIGHUP을 등록하지 않는다. 그래서 콘솔 창을 닫을 때의 정리(세션 종료 처리)는 native Windows worker에서 돌지 않는다 |
| Windows host에서 `diff`, `yaml`을 Node island 모듈로 분류 (`SC8010 re-exporting the Node island module 'diff/lib/index.js'`, `SC8005 ... no libnode pack is installed for windows-x64-msvc`) | GitHub Actions `windows-latest`의 어댑터 테스트 | 같은 fixture를 Linux에서 Windows 대상으로 cross-build하면 둘 다 정적으로 컴파일된다(`yaml-minimatch-native.ts`는 링크까지 성공). host에 따라 분류가 달라지는 scriptc 문제로 보인다. 원인은 확인하지 못했다. cross-build에는 영향이 없다 |
| `diff-lite-native.ts`, `cross-spawn-lite-native.ts`의 Windows 대상 링크에서 `scr_rl_*`, `scr_sym_new`, `scr_sym_release`, `scr_stream_from_dyn_iter`가 정의되지 않음. 작은 프로그램에서는 `scr_warning_new`, `scr_warning_emit_deferred`도 | Linux에서 cross-build, `windows-latest`(cross-spawn-lite) | 정의는 pack에 있다(예: `scr_warning_new`는 `scr_async_dyn.o`). 쓰는 쪽 object(`scr_events.o` 등)만 링크에 들어가고 정의한 object는 그 프로그램의 기능 조건에 걸리지 않아 빠진다. Linux 링커는 쓰이지 않는 section의 미정의 참조를 넘기지만 `lld-link`는 오류로 낸다. Pi worker는 정의한 object들도 함께 끌어오므로 걸리지 않는다 |
| `windows-latest`에서 worker를 빌드하면 scriptc 자체가 약 3분 뒤 아무 출력 없이 죽는다. 종료 코드는 실행마다 3221225725(0xC00000FD, `STATUS_STACK_OVERFLOW`) 또는 3221225477(0xC0000005, `ACCESS_VIOLATION`)이었다 | `windows-latest` (CI의 native worker 단계) | 컴파일러 프로세스의 crash다. Windows의 기본 thread stack이 Linux보다 작아서로 보이지만 확인하지 않았다. 그래서 Windows worker는 Linux에서 cross-build한다 |
| zig 0.14.1로 링크하면 `undefined symbol: stat64i32`, `__chkstk` | `windows-latest`, cross-build 모두 | zig 0.15.2, 0.16.0, 0.17.1은 작은 프로그램과 `ignore-lite-native.ts`를 링크한다. 어댑터 CI는 0.15.2, Windows worker cross-build는 overlay를 만든 0.16.0을 쓴다 |

### 7.2 Windows native worker 만들기 (Linux에서)

zig 0.16.0이 `PATH`에 있어야 한다(overlay를 만든 버전이고, 이 조합으로 확인했다).

```bash
npm install --prefix toolchain --no-save --force @scriptc/runtime-win32-x64-msvc@0.5.2
node <scriptc-intl-windows>/bin/scriptc-intl-windows.mjs install --pack toolchain/node_modules/@scriptc/runtime-win32-x64-msvc
SCRIPTC_TARGET=x86_64-windows-gnu node scripts/build-worker.mjs --native-only
```

결과는 `out/native/pi-native.exe`(약 79 MiB, PE32+, export table 없음)와 그 옆의 `icudt78l.dat`(ICU 데이터,
실행 파일과 같은 디렉터리에 있어야 한다)다. 빌드에 약 5분 걸린다. Windows에서 conformance를 돌리려면 Windows에서
`node scripts/build-worker.mjs --node-only`로 Node worker와 확장 host를 만들고, 이 두 파일을 `out/native/`에 넣는다.
CI의 `windows-native-cross`, `windows-native-conformance` job이 이 순서대로 한다. overlay 저장소가 비공개이므로 그것을
읽을 수 있는 token이 `SCRIPTC_INTL_WINDOWS_TOKEN` secret에 있어야 하고, 없으면 두 job은 경고만 남기고 건너뛴다.

### 7.3 확인한 것

- **Wine 9.0(Linux)에서 conformance가 Node와 native를 비교하는 10개 시나리오 모두 정규화된 출력이 같다**(11번째인
  `rpc-abort`는 `compare: false`라 비교하지 않고 각 runtime의 확인만 한다. 둘 다 통과).
  test runner, 모의 서버, Node worker는 Windows용 Node 24.24.0(`node.exe`)이 Wine에서 돌린다. 테스트 43개 중 40개가
  통과했다. 실패한 3개는 모두 `static-guards-print` 한 시나리오(시나리오 자체와 그 안의 Node·native 확인)다. Wine에서 Git for Windows의 bash(MSYS2)가 출력 앞에 Cygwin 경고
  (`Couldn't compute FAST_CWD pointer`)를 붙이기 때문이고, Node와 native가 똑같이 실패한다.
  `scripts/wine/conformance.sh`가 이 방법을 스크립트로 둔 것이다. 필요한 것: Windows `node.exe`, Wine prefix의
  `C:\Program Files\Git`(PortableGit), `PATH`의 `rg.exe`, `fd.exe`. Wine에 맞춘 우회 두 가지도 들어 있다:
  `XDG_RUNTIME_DIR`가 없으면 Wine이 시작하다 죽는 것, 그리고 연결 전에 keep-alive를 설정하면 Wine에서 TCP 연결이
  실패해 Node의 `fetch`가 안 되는 것(`scripts/wine/keepalive-after-connect.mjs`).
- conformance 정규화가 JSON 안에 escape된 Windows 경로(백슬래시 두 개)를 가리지 못해 `dynamic-extension`이 실행
  디렉터리 차이로 실패했다. 하네스를 고쳤다(Windows에서도 같은 문제가 났을 것이다).
- 실제 Windows에서는 아직 돌리지 않았다. Wine은 Windows가 아니다. CI job이 준비되어 있지만 이 계정의 GitHub
  Actions가 결제 문제로 job을 시작하지 않는 상태다(2026-12-13 기준).

Windows에서 확인된 것(`windows-latest` CI, overlay 이전): Node 번들 worker와 Node sidecar(확장 E0–E3), Node 쪽
conformance, 어댑터 테스트의 Node 부분, 그리고 `ignore-lite`의 native 빌드. CI의 Windows matrix job은 여전히
Windows host에서의 native worker 빌드가 위의 알려진 오류로만 실패하는지 확인한다. toolchain이 바뀌어 빌드가
성공하거나 새 오류가 나면 그 step이 실패해 드러난다.
