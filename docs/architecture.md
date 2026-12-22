# 구조

pi-scriptc는 Pi의 원본 TypeScript를 그대로 두고, 고정한 upstream 위에 **작은 patch와 overlay**만 얹어 scriptc로 네이티브
실행 파일을 만든다. 같은 staged 소스에서 Node 번들(esbuild)도 만들어, 두 실행 결과를 항상 나란히 비교한다.

```
upstream/pi (submodule, 06e5d1f8)          patches/pi/*.patch      overlays/pi/**
              \______________________________|_______________________/
                                             v
                          node scripts/stage.mjs  ->  .stage/pi  (+ stage-manifest.json, src/generated/build-info.ts)
                                             |
            +--------------------------------+---------------------------------+
            v                                                                  v
  esbuild (tsconfig.json)                                           scriptc build (tsconfig.json)
  out/node/pi-worker.mjs   <---- 같은 입력, 출력 비교 ---->            out/native/pi-native
            \                                                                  /
             +-------- out/native/pi-ext-host.mjs (동적 확장용 Node sidecar) ---+
```

## 고정 버전

| 항목 | 값 | 위치 |
| --- | --- | --- |
| Pi | `06e5d1f818ccee0a4dbd10972918afecc68094eb` | `upstream/pi` submodule |
| scriptc | 0.5.2 | `toolchain/package.json`, `toolchain/package-lock.json` |
| scriptc 실행용 Node | 24.24.0 | `toolchain` (scriptc 0.5.2가 Node 24를 요구) |
| Node 비교군·테스트 | 22 이상 | 시스템 Node |

Pi의 최소 Node(22.19)와 scriptc 개발 도구가 요구하는 Node(24)를 섞지 않는다. 제품 실행에는 Node가 필요 없고, 동적 확장을
쓸 때만 sidecar용 Node가 필요하다.

## stage

`scripts/stage.mjs`가 하는 일:

1. `upstream/pi/packages/*`의 `src`, `examples`, `docs`, `package.json`을 `.stage/pi.next`로 복사한다.
   Pi가 생성 파일로 두는 모델 데이터(`packages/ai/src/providers/data`, upstream git에 없음, 네트워크에서 받아 생성)는
   `vendor/pi-model-data`의 고정 사본으로 바꾼다. 그래서 어느 checkout에서든 같은 카탈로그로 빌드된다.
   설치된 의존성의 **선언 파일**(`.d.mts`)만 고치는 수정은 `patches/deps/declarations.json`에 둔다. 지금은 typebox
   `TUnsafe`의 `'~unsafe'` 필드 하나다(JS는 바뀌지 않으므로 Node 기준선의 실행 코드는 같다). 원문도 수정문도 없으면
   stage가 실패해서, 의존성이 바뀌었을 때 모르고 지나가지 않는다.
2. `patches/pi/*.patch`를 이름 순서대로 `git apply`로 적용한다. 적용되지 않거나 건너뛴 hunk가 있으면 stage 전체가 실패한다.
3. `overlays/pi/**`를 덮어쓴다(원본 파일을 통째로 바꾸는 것과 새 파일을 추가하는 것을 manifest에서 구분한다).
4. [모델 검사기 생성 스크립트](../scripts/gen-model-check.mjs)가 새로 준비한 소스에서 `ModelsConfigSchema`를 가져와
   TypeBox의 `Code`로 독립 실행 가능한 검사 함수를 만든다. 스키마에 쓰인 정규식도 함께 저장한다.
5. 어댑터 경로를 포함한 `tsconfig.json`과 원래 의존성을 사용하는 `tsconfig.upstream-sdk.json`을 만든다.
6. `.stage/stage-manifest.json`에 upstream 커밋, 패치·오버레이·모델 검사기 해시, 의존성 선언 수정,
   모델 데이터 manifest 해시를 기록하고 `src/generated/build-info.ts`를 쓴다.

## native profile의 경계

native profile은 **Node islands를 쓰지 않는다**(`nodeIslands: []`). 대화형 CLI, 동적 확장, 이미지 변환에
필요한 Node 코드는 별도 프로세스에서 실행한다. [명령별 실행 방식](../README.md#지원-범위)을 참고한다.

| 영역 | 처리 | 근거 |
| --- | --- | --- |
| OpenAI SDK | `openai-lite`가 Chat Completions와 Responses의 HTTP 요청 및 SSE 디코딩을 공유한다 | SDK 전체의 타입과 런타임을 컴파일할 필요가 없다 |
| Anthropic SDK | `anthropic-lite`가 Messages HTTP 응답을 Pi에 전달한다 | 원본 Pi가 SSE, 추론, 도구 호출과 스레드 재시도를 처리한다 |
| `chalk` | `chalk-lite` (chalk 6의 색상 감지 이식) | chalk의 동적 객체 모델 |
| `highlight.js` | `highlight-lite` (escape만, 강조 없음) | CJS island |
| Photon(이미지) | 크기·포맷·EXIF 방향은 워커에서 확인하고 변환만 `image-host.cjs`에서 처리한다 | Photon은 CommonJS와 WASM을 함께 로드한다 |
| `readline` | `line-reader.ts` | child process stdout에 대한 `createInterface` 미지원 |
| `ignore` (gitignore 규칙) | `ignore-lite` (ignore@7.0.8의 TS 이식, 쓰는 API만) | npm 패키지가 gap island(SC8005). Node에서 실제 패키지와, native에서 Node와 출력이 같은지 `test/ignore-lite.test.mjs`가 확인 |
| `proper-lockfile` (auth, settings, trust, MCP OAuth, 업데이트 lock) | `proper-lockfile-lite` (proper-lockfile@4.1.2와 retry@0.12.0의 lock 경로 이식) | `fs`를 값으로 전달(gap fence), retry·signal-exit는 object-model island. signal 정리는 빠짐(scriptc에 `process.listeners`가 없음, adapter 머리말). `test/proper-lockfile-lite.test.mjs`가 확인 |
| `hosted-git-info` (git 패키지 source 해석) | `hosted-git-info-lite` (`fromUrl`과 Pi가 읽는 필드) | 원본은 module 초기화 중에 native fence를 실행 |
| `cross-spawn` (Windows의 `spawnProcessSync`) | `cross-spawn-lite` (sync·async, which/isexe 포함) | 비-literal 옵션, `process.chdir`. Windows native 실행은 아직 검증하지 못함 |
| `diff` | `diff-lite` (실제 패키지 재수출 + `formatPatch` 이식) | 파일을 모두 지우는 edit에서 native fence |
| 확장 import(jiti) | Node sidecar (`ext-sidecar.ts`) | jiti/Babel은 런타임 TS 컴파일러 |
| 확장 모듈 해석 | `extension-resolution-sidecar.ts` (patch 0014) | `require.resolve`, 전체 패키지 가상 모듈 표 |
| 등록된 API 구현 | `builtin-apis-native.ts`에 `openai-completions`, `openai-responses`, `anthropic-messages`를 등록한다 | 런타임에 모듈 경로를 계산하는 동적 import를 피한다 |
| 내장 provider 카탈로그 | `providers-all-native.ts`가 OpenAI와 Anthropic 채팅 모델을 제공한다 | 고정된 JSON을 사용해 OAuth 모듈을 불러오지 않고도 API 키로 실행한다 |
| `compat.ts`의 재수출(이미지 생성, legacy alias) | `compat-surface-native.ts` (patch 0016) | 전체 SDK의 지연 로딩 코드를 네이티브 의존성에서 제외한다 |
| OpenRouter 카탈로그 개인화 | `openrouter-native.ts`: 카탈로그를 그대로 반환 | 내장 OpenRouter provider가 profile에 없음 |

### profile 치환(substitution)

위 표에서 "patch 00NN"으로 표시한 항목은 **specifier 치환**으로 구현한다. patch는 upstream의 import 하나를 가상 specifier
(`pi-scriptc-builtin-apis` 등)로 바꾸기만 하고, `scripts/stage.mjs`의 `substitutions` 표가 그 specifier를 어느 파일로 연결할지
정한다.

| 설정 | 연결 대상 | 쓰는 곳 |
| --- | --- | --- |
| `tsconfig.json` | `native` (profile 구현) | scriptc native 빌드, 그리고 그와 비교하는 Node 번들 |
| `tsconfig.upstream-sdk.json` | `real` (upstream 원래 코드를 옮긴 모듈) | 원래 의존성으로 도는 Node 기준선 |
| `.stage/profile-substitutions.json` | `real` | `pi-ext-host.mjs` 빌드 (sidecar는 실제 jiti와 전체 카탈로그를 씀) |

그래서 native와 비교 대상 Node 번들은 **같은 profile**을 컴파일한다. 비교에서 나온 차이는 profile 차이가 아니라 컴파일러·런타임 차이다.

### 헤드리스 워커 초기화

워커의 테마와 도구 렌더러는 `tui/src/pi-scriptc/headless.ts`에서 필요한 Pi 구현을 가져온다.
색상과 텍스트 너비를 계산하는 데 쓰이지 않는 대화형 화면, 편집기, Markdown 파서는 이 경로에서 로드하지 않는다.
확장이 직접 가져오는 `@earendil-works/pi-tui`의 공개 API는 그대로다. 단어와 문자 경계를 구하는
`Intl.Segmenter`도 처음 쓰는 시점에 만들어 공유한다.

설정 관리자는 첫 세션이 시작 디렉터리와 프로젝트 신뢰 상태를 그대로 사용하는 경우에만 재사용한다.
HTTP 대기 시간 설정을 읽을 때는 파서만 불러온다. 패키지 버전 비교가 필요할 때만 `semver`가 정규식을 만든다.
`src/worker/load-semver.cjs`에서 불러오는 6개 함수는 `--npm-static semver`로 컴파일한다.

`models.json`을 읽을 때 미리 생성한 `Check`를 호출하고, 실패한 경우에만 원래 스키마와 `Errors`로 진단을 만든다.
[검사기 생성 스크립트](../scripts/gen-model-check.mjs)는 공급자·모델·재정의에서 이름과 제약이 모두 같은
필드를 찾아 컴파일용 복사본에만 TypeBox 참조를 넣는다. 이렇게 하면 같은 검사 코드가 여러 번 생성되지 않는다.
Node에서는 JSON을 읽어서 새로 만든 객체를 재귀적으로 동결한다. scriptc는 `modelOverrides`처럼
키가 동적인 중첩 객체에서 `Object.freeze`를 지원하지 않아, 네이티브 워커는 원본을 내부에 보관하고
`getProvider()`를 호출할 때 복사본을 준다.
목록을 합칠 때는 채팅 모델별 첫 위치를 `Map`에 기록해 같은 ID를 원래 위치에서 교체한다.
모델과 공급자 설정에 API와 기본 URL이 모두 있으면 기존 모델을 순회해 기본값을 찾는 단계도 생략한다.

일반 워커는 시작할 때 모델 파일을 한 번만 읽는다. 확장이 있으면 기존처럼 초기 목록으로
등록 충돌을 판단하고, 등록이 모두 끝난 뒤 한 번 더 읽어 확장이 수정한 파일과 사용 가능한 모델을 반영한다.
초기 확인 시간이 초과되거나 확장 로딩에 실패한 경우에도 마지막 오프라인 갱신을 수행한다.
호출자가 제공한 모델 런타임과 시작 후의 등록은 기존 갱신 방식을 유지한다.

`openai-lite`의 SSE 디코더는 한 줄과 빈 줄이 한 청크에 오면 바로 처리한다. 여러 줄이 한꺼번에 오면
줄바꿈을 한 번 정규화한 뒤 분리한다. 청크 끝의 미완성 줄과 CR 상태는 다음 청크까지 보존한다.
요청별 모델 옵션은 원본 객체에서 복사한다. scriptc가 제네릭 타입에 선언된 필드만 복사하면서
세션 ID, 추론 강도, 캐시 설정을 누락하는 문제를 막는다. 스트림 시작 시점에는 첫 메시지를 복사해 둔다.
소비자가 시작 이벤트를 읽기 전에 도착한 델타나 응답 ID가 시작 이벤트에 섞이지 않도록 하기 위해서다.

### 긴 대화에서 반복되는 작업

요청마다 현재 세션의 분기를 읽어 모델에 보낼 대화를 구성한다. 분기 경로는 한 번만 만들고,
시스템 메시지를 합치는 동안 도구 추가·삭제도 순서대로 반영한다. OpenAI 호환 요청을 직렬화할 때는
그 요청에서 이미 합친 이력과 도구 변경 위치를 재사용한다. 대화 도중 시스템 메시지를 받을 수 있는 모델은
변경 시점을 유지한다. 유효한 문자열은 그대로 보내고, 짝이 없는 UTF-16 서로게이트가 있을 때만 정규식으로 제거한다.

- CLI에서 `--no-extensions`를 지정하고 별도로 요청한 정적·동적 확장도 없으면 읽기 전용 이력을 사용한다.
  매 요청마다 실제 로드된 확장을 확인한다. 확장 핸들러와 일반 SDK 호출에는 기존처럼 복사본을 넘긴다.
- `prepareRequest`와 `finishTurn`은 등록할 때 에이전트 루프가 기대하는 함수 타입으로 맞춘다.
  scriptc 0.5.2가 비동기 구현의 반환 타입을 맞추기 위해 매 호출마다 대화 전체를 동적 값으로 변환하던 비용을 줄인다.
- 같은 모델의 정상 응답에 사용량이 있고, 편집과 압축 이력이 없으며, 압축 임계값과 컨텍스트 한도 이내라면
  압축 검사에서 이력을 다시 구성할 필요가 없다. 오류·길이 제한·사용량 누락·편집·기존 압축에는 전체 검사를 유지한다.

[이력 회귀 테스트](../test/rpc-history.test.mjs)는 도구 재정의, 확장의 메시지 수정, 사용량과 압축 경계,
유니코드 보존을 확인한다. [긴 세션 측정 방법](benchmark.md#최적화-전후와-pgo-비교)으로 실제 워커의 시간과 RSS도 비교할 수 있다.

### 프로파일 기반 최적화

`node scripts/build-worker.mjs --pgo`는 Linux에서 호스트용 워커를 빌드할 때 쓴다.
[scriptc의 프로파일 수집 기능](https://github.com/vercel-labs/scriptc/blob/v0.5.2/docs/content/docs/cli.mdx#profile-guided-optimization)으로
수집한 호출과 분기 횟수를 컴파일러가 함수 인라인과 코드 배치에 사용한다. 자주 함께 실행되는 코드가 가까이 있으면
워커를 시작하거나 도구를 호출할 때 메모리로 읽어야 할 실행 파일 페이지 수가 줄어든다.

1. 출력 디렉터리 아래에 임시 디렉터리를 만들고 `--profile-generate`로 계측용 실행 파일을 빌드한다.
2. [학습 시나리오](../scripts/train-worker.mjs)는 로컬 서버와 전용 홈·설정 디렉터리를 사용한다.
   print 모드에서 한글 파일을 저장하고, RPC 모드에서 같은 세션을 이어 파일을 읽고 수정한다.
   벤치마크 입력과 분리했으며 확장 자동 로드와 프로젝트의 컨텍스트 파일 읽기를 끈다.
3. 응답과 파일을 검증한 뒤 두 프로세스의 프로파일을 합쳐 `--profile-use`로 최종 실행 파일을 만든다.
   기본 링크 드라이버는 [clang과 LLD](../scripts/link-lld.sh)다. `SCRIPTC_LINKER`로 드라이버를 별도 지정하면
   해당 설정을 우선하며, 링커에 따라 메모리 측정값이 달라질 수 있다.
4. 빌드를 마치거나 오류로 중단하면 임시 디렉터리를 정리한다. 배포할 때 프로파일이나 학습용 서버는 필요 없다.

각 patch가 무엇을 왜 바꾸는지는 patch 파일 이름과 본문, 그리고 [scriptc-findings.md](scriptc-findings.md)에 있다.

## worker

`src/worker/main.ts`는 Pi `main()`을 print·json·rpc 모드에 필요한 만큼 줄인 것이다. 세션 서비스, 모델 해석, 리소스 로더,
확장 runner, 출력 모드는 모두 Pi 원본 코드를 호출한다. 첫 인자가 `bundle`이면 Pi의 인자 파서에 넘기기 전에
`src/worker/bundle.ts`가 빌드 스크립트를 실행한다. 워커를 실행할 때는 다음 두 플래그를 추가로 쓸 수 있다.

- `--static-extensions all|none|a,b`로 정적 확장을 선택한다. 일반 빌드는 `none`, 번들은 `all`이 기본이다.
  `--no-extensions`는 자동 선택과 탐색을 끈다. 명시적으로 지정한 정적 확장은 계속 실행한다.
- `--run-manifest <file>`로 실행 정보를 JSON 파일에 기록한다. API 키 인자는 `<redacted>`로 바뀐다.

print·json 모드는 끝날 때 동적 확장 host를 명시적으로 종료한다(`shutdownExtensionSidecar()`). native 런타임에는 pipe 단위
`ref`/`unref`가 없어서, host가 프로세스를 붙잡지 않게 하는 일을 child 하나의 `ref`/`unref`로만 한다. Node에서는 열린 pipe가
프로세스를 붙잡으므로 명시적 종료가 필요하다. rpc 모드는 입력이 끝나면 Pi 원본 `shutdown()`이 `process.exit`로 끝낸다.

### 세션과 터미널

`src/worker/session-commands.ts`는 `--export`를 모델 초기화 전에 처리한다. 예전 JSONL을 내보낼 때는
메모리에서 형식을 갱신한다. `--fork`는 현재 디렉터리의 세션 ID와 접두사를 먼저 확인하고,
다른 프로젝트까지 검색해 새 세션에 원본 경로를 기록한다. 두 명령은 원본의 마지막 줄도 수정하지 않는다.

입력과 출력이 모두 TTY이고 print·JSON·RPC 모드를 지정하지 않았으면 `src/worker/cli-host.ts`가
원본 Pi CLI를 실행하고 표준 입출력을 물려준다. `--resume`은 터미널에서만 허용하며 선택이 끝나면
`--resume -p` 같은 나머지 옵션도 같은 CLI에서 처리한다. 원본 프로세스의 종료 코드를 반환한다.

### 계정과 모델

`auth`는 Pi의 전용 인자 파서로 직접 전달한다. 일반 프롬프트로 해석하거나 실행 기록에 남기지 않는다.
워커는 헤드리스 요청에서 `ReadOnlyAuthStorage.list()`로 저장된 제공자 ID와 인증 종류를 확인한다.
인라인 키가 없고 선택한 계정이 OAuth이면 토큰 처리와 모델 호출을 함께 원본 Pi CLI에 맡긴다.
제공자를 생략해 계정 선택이 필요한 경우도 같다. Anthropic의 워크로드 ID 연동은 전체 SDK를 쓰는 이 경로에서 처리한다.
저장된 API 키, 환경 변수, `--api-key`는 네이티브에서 해석할 수 있다.

### 배포 디렉터리

`scripts/build-cli-host.mjs`는 고정된 Pi CLI와 모델 데이터에 워커의 확장 목록을 연결한다.
`pi-package/dist/pi-cli-host.mjs`가 진입점이고, SDK와 OAuth 모듈은 `dist/cli-host/`에서 필요한 시점에 불러온다.
실행할 코드는 항상 워커 파일 옆에서 찾는다. 프로젝트나 `PI_PACKAGE_DIR`가 가리키는 위치에서 호스트를 실행하지 않는다.

`scripts/build-image-host.mjs`는 이미지 처리에 쓰는 Photon과 WASM을 `pi-package/dist/photon/`에 함께 둔다.
워커가 변환을 요청하면 `image-host.cjs`가 표준 입력으로 받은 이미지를 처리해 결과를 반환하고 종료한다.
TUI는 같은 Photon 파일을 사용한다.

## 확장

[plugins.md](plugins.md)를 본다. 요약:

- **정적(E1/E2)** 일반 빌드는 `extensions/static.json`에서 `extensions/registry.ts`를 생성한다.
  [`bundle`](plugins.md#build-a-worker-with-your-extensions)을 실행하면 `scripts/bundle.mjs`가 입력받은
  이름과 경로를 해석해 선택한 확장만 가져오는 임시 진입점을 만든다. 두 방식 모두
  `scripts/gen-static-registry.mjs`로 factory 목록을 만들고 Pi의 `loadExtensionFromFactory`로 적재한다.
  네이티브 워커에서 정적 확장을 실행할 때는 Node가 필요 없다.
- **동적(E3, hybrid)**: `-e path.ts`, settings, 패키지로 지정한 확장. Pi 원본 loader가 그대로 돌고, 모듈 import만
  Node sidecar(`pi-ext-host.mjs`, 실제 jiti)가 맡는다. sidecar에서 등록한 handler·tool·command는 native 쪽의 진짜
  `pi.*` API로 다시 등록되므로 순서, 차단, 결과 수정, `/reload`는 Pi 원본 runner가 결정한다.
