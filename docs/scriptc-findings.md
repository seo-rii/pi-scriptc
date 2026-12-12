# scriptc 0.5.2 감사 결과

Pi를 islands-off native profile로 컴파일하면서 실제로 만난 문제를 기록한다. 각 항목에 재현 위치와 pi-scriptc의 대응을 적는다.
여기 적지 않은 문제가 없다는 뜻은 아니다. 이 목록은 이 저장소가 지나간 경로에서 관찰한 것만 담는다.

## 1. 잘못된 컴파일(조용한 결과 차이)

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

## 2. 관찰 가능한 런타임 차이 (문서화한 divergence)

| ID | 내용 | 영향 | 처리 |
| --- | --- | --- | --- |
| D1 | native `fetch` 오류에 `cause`가 없다. 스트림이 끊기면 Node는 `other side closed (UND_ERR_SOCKET)`, native는 `fetch failed`만 보고 | provider 오류 메시지 문구 | 허용 차이로 기록 (`experiments/probes/fetch-error-cause.ts`) |
| D2 | `JSON.stringify` 키 순서: native는 선언된 멤버를 먼저 쓴다 | JSON 바이트열(의미는 같음) | conformance는 키를 정렬해 비교. 바이트 단위 동일성은 주장하지 않음 |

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

## 4. 런타임 표현 오류

| 메시지 | 위치 | 대응 |
| --- | --- | --- |
| `undefined is not representable in a Theme slot` | 초기화 전 theme 전역 | patch 0008 |
| `undefined is not representable in the target union` | `tool-definition-wrapper.ts` ctx 인자 | patch 0008: 선택적 ctx 시그니처로 cast |

## 5. 진단과 도구 사용에서 알게 된 것

- SC8005("calls into Node.js but no libnode pack")는 원인 모듈 이름을 항상 알려주지 않는다. 도구별 작은 entry로
  bisect해서 원인(photon 타입, readline)을 찾았다.
- `--define`은 상수 치환만 하고 죽은 분기를 제거하지 않는다. 실행되지 않는 분기도 컴파일 가능해야 한다.
- `scriptc coverage`를 `openai` SDK 전체에 돌리면 메모리가 부족해 끝나지 않았다. SDK 대신 필요한 표면만 구현한
  adapter를 쓰는 이유다.
- 진단 문자열 일부(`partialRecordAssertion:cyclic`)는 문서에 없고 컴파일러 바이너리 안에서 찾아 의미를 확인했다.

## 6. Node islands

native profile은 island를 하나도 쓰지 않는다. island가 필요한 코드는 위 표대로 profile에서 빼거나 대체했다.
island 경계 자체의 동작(callback, Promise, Buffer, identity)은 probe C12에서 다룬다([probes.md](probes.md)).
