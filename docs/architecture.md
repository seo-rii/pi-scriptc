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
4. `tsconfig.json`(native profile: adapter 경로 포함)과 `tsconfig.upstream-sdk.json`(adapter 없음: 원래 의존성)을 만든다.
5. `.stage/stage-manifest.json`(upstream sha, patch·overlay 해시, 의존성 선언 수정, 모델 데이터 manifest 해시)과 `src/generated/build-info.ts`를 쓴다.

## native profile의 경계

native profile은 **Node islands를 쓰지 않는다**(`nodeIslands: []`). island가 필요한 코드는 profile에서 빼거나 대체한다.

| 영역 | 처리 | 근거 |
| --- | --- | --- |
| `openai` SDK | `openai-lite` adapter (chat completions 스트리밍만) | SDK 전체는 coverage 단계에서 메모리 부족, 타입 표현 불가 |
| Responses API | 호출 시 명시적 오류 | profile 밖 |
| `chalk` | `chalk-lite` (chalk 6의 색상 감지 이식) | chalk의 동적 객체 모델 |
| `highlight.js` | `highlight-lite` (escape만, 강조 없음) | CJS island |
| Photon(이미지) | `photon-lite` (호출 시 오류), `loadPhoton()`은 null | WASM/CJS. 이미지 처리는 profile 밖 |
| `readline` | `line-reader.ts` | child process stdout에 대한 `createInterface` 미지원 |
| `ignore` (gitignore 규칙) | `ignore-lite` (ignore@7.0.8의 TS 이식, 쓰는 API만) | npm 패키지가 gap island(SC8005). Node에서 실제 패키지와, native에서 Node와 출력이 같은지 `test/ignore-lite.test.mjs`가 확인 |
| `proper-lockfile` (auth, settings, trust, MCP OAuth, 업데이트 lock) | `proper-lockfile-lite` (proper-lockfile@4.1.2와 retry@0.12.0의 lock 경로 이식) | `fs`를 값으로 전달(gap fence), retry·signal-exit는 object-model island. signal 정리는 빠짐(scriptc에 `process.listeners`가 없음, adapter 머리말). `test/proper-lockfile-lite.test.mjs`가 확인 |
| `hosted-git-info` (git 패키지 source 해석) | `hosted-git-info-lite` (`fromUrl`과 Pi가 읽는 필드) | 원본은 module 초기화 중에 native fence를 실행 |
| `cross-spawn` (Windows의 `spawnProcessSync`) | `cross-spawn-lite` (sync·async, which/isexe 포함) | 비-literal 옵션, `process.chdir`. Windows native 실행은 아직 검증하지 못함 |
| `diff` | `diff-lite` (실제 패키지 재수출 + `formatPatch` 이식) | 파일을 모두 지우는 edit에서 native fence |
| 확장 import(jiti) | Node sidecar (`ext-sidecar.ts`) | jiti/Babel은 런타임 TS 컴파일러 |
| 확장 모듈 해석 | `extension-resolution-sidecar.ts` (patch 0014) | `require.resolve`, 전체 패키지 가상 모듈 표 |
| 등록된 API 구현 | `builtin-apis-native.ts` (patch 0015): `openai-completions` 하나 | 나머지 10개 API(Bedrock, Anthropic, Codex WebSocket 등)가 미지원 기능을 많이 씀 |
| 내장 provider 카탈로그 | `providers-all-native.ts`: 빈 카탈로그 | 모델은 `models.json`과 확장에서 온다. 카탈로그 전체가 OAuth 동적 import를 끌어들임 |
| `compat.ts`의 재수출(이미지 생성, legacy alias) | `compat-surface-native.ts` (patch 0016) | 위와 같음 |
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
profile 덕분에 Node 번들은 13 MB에서 4.2 MB로, native 빌드가 보는 모듈은 1666개에서 약 1280개로 줄었다.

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

interactive TUI, `--resume` 선택기, `--export`, `--fork`는 포함하지 않았고 요청하면 명시적으로 거부한다.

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
