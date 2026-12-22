# pi-scriptc

[Pi](https://github.com/earendil-works/pi) 코딩 에이전트의 **원본 TypeScript**를 [scriptc](https://www.npmjs.com/package/scriptc) 0.5.2로
네이티브 실행 파일로 컴파일하는 연구용 harness다. Pi 소스를 다시 쓰지 않고, 고정한 upstream 위에 작은 patch와 overlay만
얹는다. 같은 소스로 Node 번들도 만들어 동작과 성능을 비교할 수 있다.

## 지원 범위

`pi-native` 하나로 터미널에서 대화하거나 스크립트에서 실행할 수 있다. **API 키로 실행하는 일반적인
print·JSON·RPC 작업에는 Node가 필요 없다.** 대화형 화면과 계정 로그인은 함께 배포하는 원본 Pi CLI가 맡는다.

| 작업 | 실행 방식 |
| --- | --- |
| `-p`, `--mode json`, `--mode rpc` | 네이티브 워커 |
| 세션 저장, `--continue`, `--session`, `--fork`, `--export` | 네이티브로 가능. `--export`는 모델이나 확장도 시작하지 않는다 |
| OpenAI Responses, Anthropic Messages, OpenAI 호환 Chat Completions | API 키와 네이티브 HTTP 스트리밍 |
| PNG·JPEG·GIF·WebP 입력 | 크기 제한 안에서는 원본을 전송한다. 변환이나 축소가 필요할 때 Node와 Photon을 실행한다 |
| TUI, `--resume` 선택기, `--list-models`, `auth`, 저장된 OAuth 계정 사용 | 요청한 명령 동안 원본 Pi CLI를 Node에서 실행한다 |
| 정적 확장과 동적 확장 | [확장 지원 수준](#확장-지원-수준)에 따라 네이티브 실행 또는 Node 호스트를 사용한다 |

네이티브 워커에는 `read`, `write`, `edit`, `ls`, `grep`, `find`, `bash` 도구가 있다.
Bedrock 등 나머지 SDK와 이미지 생성은 네이티브 API에 포함되지 않는다.
Node가 필요한 기능은 Node 22.19 이상을 사용한다. 경로를 직접 지정하려면 `PI_SCRIPTC_NODE`를 설정한다.

## 확장 지원 수준

| 수준 | 내용 | native | 방법 |
| --- | --- | --- | --- |
| E0 | 확장 없음 | 예 | |
| E1 | 빌드에 넣은 정적 확장: 도구, event handler | 예 | `npm run bundle -- <경로>` 또는 `extensions/static.json`으로 빌드 |
| E2 | 정적 확장의 command, UI dialog(rpc) | 예 | 같음 |
| E3 | 실행 시 지정하는 동적 확장 (`-e path.ts`, settings, package) | 예, **Node 필요** | Pi 원본 loader + Node sidecar(실제 jiti)가 모듈만 import |

헤드리스 E3에서는 네이티브 Pi runner가 handler 순서, 차단, 결과 수정을 결정한다.
TUI와 OAuth처럼 Pi CLI 전체를 실행하는 경우에는 같은 정적 확장 목록을 사용하고 동적 확장도 그 프로세스에서 실행한다.

## 빌드

빌드에는 git, Node 22.19 이상(비교군·테스트), 그리고 `toolchain`이 설치하는 Node 24와 scriptc 0.5.2가 필요하다. native 링크에는
Linux(glibc)에서 clang, Windows 대상에는 zig 0.15.2 이상이 필요하다(0.14.1은 scriptc 0.5.2 runtime 링크에 실패).
Windows worker의 cross-build는 Intl overlay를 만든 zig 0.16.0으로 확인했다([docs/scriptc-findings.md](docs/scriptc-findings.md) 7.2). Pi의
`grep`/`find` 도구는 `rg`와 `fd`(`fdfind`)를 쓴다. conformance는 offline으로 돌리므로 미리 설치해야 한다.

```bash
git clone --recurse-submodules https://github.com/seo-rii/pi-scriptc.git
```

```bash
cd pi-scriptc && npm ci --prefix upstream/pi && npm ci --prefix toolchain
```

```bash
node scripts/stage.mjs
```

```bash
npm run -s typecheck
```

```bash
node scripts/build-worker.mjs
```

결과물은 `out/node/pi-worker.mjs`(Node 번들), `out/native/pi-native`(native), `out/native/pi-ext-host.mjs`(동적 확장 호스트)다.
복사할 때는 실행 파일 옆의 **`pi-package/`를 통째로** 옮긴다. 이 디렉터리에 Pi의 테마, HTML 템플릿,
대화형 CLI, 이미지 처리 코드와 WASM이 들어 있다. 대상 머신에 Pi나 전용 npm 패키지를 따로 설치할 필요는 없다.
`--node-only`로 Node 번들과 확장 호스트를, `--native-only`로 네이티브 워커를 따로 빌드할 수 있다.
기본 빌드는 바이너리의 심볼을 제거하고 중간 LLVM 파일을 남기지 않는다. 디버깅할 때는 `--debug-artifacts`를 추가한다.

Linux에서 같은 머신용으로 빌드할 때는 `--pgo`로 자주 쓰는 코드를 모아 배치할 수 있다. clang과 `ld.lld`가 필요하다.

```bash
node scripts/build-worker.mjs --pgo
```

이 옵션은 두 번 컴파일한다. 첫 실행 파일로 로컬 모의 서버에서 파일을 쓰고, RPC로 세션을 이어서 읽고 수정한다.
두 번째 컴파일에 이 실행 기록을 반영한다. 빌드 과정에서 외부 모델을 호출하지 않는다.
자세한 내용은 [프로파일 기반 최적화](docs/architecture.md#프로파일-기반-최적화)에 정리했다.

## 확장을 넣은 네이티브 워커 만들기

[빌드](#빌드)의 의존성 설치까지 마쳤으면 다음 한 명령으로 원하는 확장을 포함할 수 있다.
`extensions/static.json`을 편집할 필요가 없다. 처음 실행할 때 Pi 소스가 준비되어 있지 않으면 자동으로 준비한다.
기존 체크아웃에서 Pi 패치나 오버레이가 바뀌었다면 먼저 `node scripts/stage.mjs`를 다시 실행한다.

```bash
npm run bundle -- word-count protected-paths
out/bundle/pi-native --help
```

이렇게 만든 워커는 두 확장을 기본으로 켠다. 빌드할 때는 Node와 scriptc가 필요하다.
정적 확장 자체는 네이티브 워커에서 Node 없이 실행한다. 다른 머신으로 옮길 때는 `pi-package/`를 포함한
출력 디렉터리 전체를 복사한다.

이미 빌드한 CLI로 파일이나 폴더를 넣을 수도 있다. 아래 예시의 경로는 자신의 확장 경로로 바꾼다.

```bash
out/native/pi-native bundle ./my-extension.ts -e team=./plugins/team --out out/team
```

- `npm run bundle -- --list`로 이름으로 선택할 수 있는 확장을 확인한다.
- `npm run bundle -- ~/.pi/agent/extensions --dry-run`으로 개인 확장 폴더에서 포함할 이름과 경로를 확인한다.
  모두 신뢰하는 확장이고 네이티브 컴파일이 가능하다면 `--dry-run`을 빼고 빌드한다.
- `--node-only`를 붙이면 빠르게 시험할 수 있는 Node 번들 `pi-worker.mjs`를 만든다.
- `bundle -e`는 빌드할 때 확장을 포함한다. 실행할 때 `-e`를 주면 별도 Node 호스트를 쓰는 동적 로딩이다.

빌드한 확장만 켜고 다른 확장 자동 탐색을 막으려면 실행 시 `--no-extensions --static-extensions all`을 지정한다.
[입력 형식, 출력 경로와 제약](docs/plugins.md#build-a-worker-with-your-extensions)을 참고한다.

## 실행

### 모델과 이미지

OpenAI는 `OPENAI_API_KEY`, Anthropic은 `ANTHROPIC_API_KEY`를 환경에 설정한 뒤 실행할 수 있다.
두 제공자의 채팅 모델 목록은 빌드에 포함된다. 제공자 ID를 명시하면 여러 계정이 있을 때도 사용할 모델을 정확히 고를 수 있다.

```bash
out/native/pi-native -p --model openai/gpt-4o "작업 디렉터리의 README를 요약해"
out/native/pi-native --mode json --model anthropic/claude-sonnet-4-6 "변경한 파일을 설명해"
out/native/pi-native -p --model openai/gpt-4o @screenshot.png "표에 있는 수치를 읽어 줘"
```

이미지 입력을 지원하는 모델에 `@파일`을 전달한다. `read` 도구로 읽은 이미지에도 같은 제한을 적용한다.
기본 한도는 가로와 세로 각각 2,000픽셀, Base64로 인코딩한 크기 4.5 MiB 미만이다.
모델별 제한이 있으면 해당 값을 사용한다. 변환이 필요한데 Node를 실행할 수 없으면 이미지가 생략됐다는 안내를 남긴다.

사용자 지정 서버는 에이전트 디렉터리의 `models.json`에 등록한다. `api`에 `openai-completions`,
`openai-responses`, `anthropic-messages` 중 서버가 지원하는 형식을 지정한다. 아래는 로컬 엔드포인트의 예다.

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

### 대화와 세션

입출력이 모두 터미널이면 기본으로 TUI가 열린다. 입력을 파이프로 보내거나 출력을 리다이렉트하면 자동으로 print 모드가 된다.

```bash
out/native/pi-native
out/native/pi-native --resume
out/native/pi-native --resume -p "선택한 대화의 다음 작업을 정리해"
out/native/pi-native --continue -p "방금 설명한 부분을 더 자세히 알려 줘"
out/native/pi-native --fork ./session.jsonl --session-id review-copy -p "이 대화를 검토해"
out/native/pi-native --session review-copy -p "검토 내용을 요약해"
out/native/pi-native --export ./session.jsonl report.html
```

`--resume`에서 Enter로 대화를 고르고 Esc로 취소한다. 파이프에서는 `--session <경로 또는 ID>`나
`--continue`를 쓴다. `--fork`는 파일 경로나 세션 ID 접두사를 받아 현재 디렉터리용 복사본을 만든다.
다른 프로젝트의 세션도 복제할 수 있다. `--export`의 출력 이름을 생략하면 현재 디렉터리에
`pi-session-<이름>.html`을 만든다. HTML에 대화와 도구 결과가 포함되므로 공유 전에 내용을 확인한다.

### OAuth 로그인

터미널에서 원하는 제공자로 로그인한다. 아래 예는 OpenAI Codex 계정을 사용한다.

```bash
out/native/pi-native auth login openai-codex
out/native/pi-native auth check --provider openai-codex --json
out/native/pi-native --list-models openai-codex
out/native/pi-native auth logout openai-codex
```

TUI에서는 `/login`을 사용할 수 있다. 자격 증명은 원본 Pi와 같은 에이전트 디렉터리의 `auth.json`에 저장한다.
별도 디렉터리를 지정하려면 각 명령에 `--agent-dir <경로>`를 붙이거나 `PI_CODING_AGENT_DIR`를 설정한다.
OAuth 계정으로 `-p`를 실행하면 Pi CLI가 토큰을 갱신하고 요청도 처리한다. 저장된 OAuth 계정이 있고 제공자를
명시하지 않으면 원본 Pi가 계정을 선택한다. 예를 들어 다른 계정을 유지하면서 로컬 서버를 네이티브로 쓰려면
`--model local/my-model`을 지정한다.

### 확장과 실행 기록

```bash
out/native/pi-native -p "README 단어 수를 세어 줘" --model local/my-model --static-extensions word-count --run-manifest run.json
```

- `--static-extensions all|none|a,b`로 실행할 정적 확장을 고른다. 일반 빌드의 기본값은 `none`, `bundle`로 만든 워커의 기본값은 `all`이다.
- `--run-manifest <file>`로 빌드·런타임·확장 정보를 JSON으로 기록한다. Pi CLI로 넘긴 실행은 `runtime`이
  `node-cli`다. API 키 인자는 `<redacted>`로 가리며 `auth` 명령은 기록하지 않는다. 명령줄에 넣은 일반 프롬프트는 기록된다.
- 동적 확장(`-e`)은 `PI_SCRIPTC_EXT_HOST`(기본: 실행 파일 옆 `pi-ext-host.mjs`)와 `PI_SCRIPTC_NODE`(기본: `node`)를 쓴다.
  워커는 첫 동적 확장을 불러올 때 Node를 한 번 시작한다. 같은 워커의 다른 동적 확장과 RPC 요청도 이 프로세스를 쓴다.
  확장이 도구를 등록하거나 첫 프롬프트를 변경할 수 있어 등록 코드는 첫 모델 요청 전에 실행한다.
  [호스트](docs/plugins.md#how-the-native-process-uses-it)는 확장이 가져온 패키지만 초기화하고 Node 컴파일 캐시를 켠다.
  `NODE_COMPILE_CACHE`로 디렉터리를 지정하거나 `NODE_DISABLE_COMPILE_CACHE=1`로 캐시를 끌 수 있다.

## 검증

Pi 소스를 준비한 후 번들 입력 처리와 Node 미리 보기를 로컬에서 검증할 수 있다.

```bash
node --test test/bundle-inputs.test.mjs test/bundle.test.mjs
```

```bash
node --test --test-concurrency=1 test/headless-startup.test.mjs test/model-config.test.mjs \
  test/rpc-history.test.mjs test/openai-lite.test.mjs test/semver.test.mjs test/ext-host.test.mjs
```

```bash
node --test test/conformance.test.mjs test/native-compaction.test.mjs
```

다음 검사는 임시 홈과 로컬 모의 서버를 사용한다. Linux에서 터미널과 OAuth 기기 로그인을 검증할 때는
util-linux의 `script`가 필요하다. 실제 계정, 브라우저, 유료 API를 사용하지 않는다.

```bash
PI_SCRIPTC_REQUIRE_NATIVE=1 node --test --test-concurrency=1 \
  test/session-commands.test.mjs test/image-input.test.mjs test/cli-host.test.mjs \
  test/cli-dispatch.test.mjs test/cli-oauth.test.mjs test/native-catalog.test.mjs \
  test/anthropic.test.mjs test/responses.test.mjs
```

```bash
node scripts/run-probes.mjs
```

conformance는 로컬 fixture OpenAI 호환 서버로 같은 시나리오를 Node 번들과 native에 돌리고, 출력 이벤트·요청 본문·세션 파일을
정규화해 비교한다. 결과는 `out/conformance/report.json`. probe C01–C12는 [docs/probes.md](docs/probes.md).

## 벤치마크

벤치마크는 로컬 모의 서버를 사용한다. 외부 모델 호출이나 API 키는 필요 없다.
아래 수치는 TUI와 새 제공자 지원을 추가하기 전에 측정한 헤드리스 워커의 기록이다.
Linux에서는 워커와 자식 프로세스의 메모리 사용량도 측정한다.
플러그인 비교에는 동적 확장 호스트를 개선한 일반 빌드를 사용했다.
그 아래의 Node 없는 실행과 PGO 결과는 `bundle` 명령과 자동 압축 저장 수정을 추가하기 전에 측정했다.

### 플러그인 실행 방식 비교

같은 `word-count` 확장으로 `word_count` 도구를 한 번 호출했다. 2026-12-22 Linux x64에서 캐시를 예열한 뒤
방식별로 새 프로세스를 30회 실행해 최종 답변을 받아 종료할 때까지의 시간과 최대 RSS를 쟀다.
RPC는 별도로 30개 세션에서 후속 요청 150개를 쟀다. 표의 값은 모두 중앙값이다.

| 실행 방식 | 새 프로세스 (ms) | 최대 RSS (MiB) | RPC 후속 요청 (ms) |
| --- | ---: | ---: | ---: |
| 일반 Pi · Node 내부에서 로드 | 1042.48 | 122.32 | 31.85 |
| 동적 · 네이티브 워커와 별도 Node 호스트 | 336.19 | 136.49 | 21.95 |
| 사전 컴파일 · 네이티브 워커 단독 | 98.37 | 61.80 | 17.71 |

동적 로딩은 원본 Pi보다 새 프로세스에서 **3.10배** 빨랐다. 메모리에는 Node 호스트도 포함했다.
별도로 [이전 빌드와 20회씩 교차 측정](docs/benchmark.md#동적-확장-호스트의-시작-비용)한 결과,
동적 도구 실행 시간 중앙값은 1119.83 ms에서 342.55 ms로 줄었다. 사용하는 Pi 패키지와 캐시 상태에 따라 차이가 난다.

```bash
npm run bench:plugins -- --runs 30 --warmup 2
npm run bench:plugins -- --runs 2 --warmup 1 --scenario tool --scenario rpc
```

원본 CLI는 고정한 Pi 소스에서 임시로 빌드한다. 측정에는 Node 22.19 이상, `pi-native`와 `pi-ext-host.mjs`가 필요하다.
[전체 결과](docs/benchmark.md#플러그인-실행-방식-비교)에서 빈 캐시, 플러그인 두 개, p95와 원시 표본도 확인할 수 있다.

### Node 없이 실행

Linux에서 이미 빌드한 `pi-native`와 `pi-package/`를 사용한다. 빌드 시 `icudt*.dat`가 생성되었다면 함께 둔다.
측정 도구는 Bash, Bubblewrap(`bwrap`), Python 3.11 이상을 사용한다. Node는 빌드 단계에서 필요하다.

```bash
scripts/benchmark-no-node.sh --runs 40 --warmup 2
scripts/benchmark-no-node.sh --catalog-size 500 --scenario print --runs 40 --warmup 2
scripts/benchmark-no-node.sh --rpc-turns 500 --runs 6 --warmup 1
```

첫 명령은 동적 확장을 제외한 다섯 작업을 실행한다. 다음 두 명령은 모델 500개를 등록한 뒤 한 번 요청하고
종료하는 경우와 한 세션에 500번 연속 요청하는 경우를 각각 측정한다.

2026-12-21 Linux x64에서 기존·일반·PGO 빌드를 교차 측정했다. 단일 요청의 시간 중앙값은
**149.83 → 85.54 → 83.28 ms**, 최대 RSS 중앙값은 **71.72 → 58.13 → 33.18 MiB**였다.
500턴 세션의 후속 요청 중앙값은 **50.32 → 19.28 → 17.77 ms**였다.
[측정 방법과 원시 표본](docs/benchmark.md)에 실행 순서, p95, CPU 시간과 메모리도 기록했다.

### Node 번들과 비교

두 워커를 함께 빌드한 뒤 실행한다. 동적 확장 시나리오에는 두 워커 모두 별도 Node 프로세스를 사용한다.

```bash
npm run bench
npm run bench -- --runs 3 --warmup 1 --scenario print --scenario rpc-warm
```

기본값은 시나리오별로 예열 2쌍과 측정 20쌍이다. 매번 Node와 native의 실행 순서를 바꾸고, 동작 검증과
결과 비교를 통과하면 중앙값·p95·배속을 출력한다. 원시 측정값은 `out/benchmark/report.json`에,
Node 없이 실행한 결과는 `out/benchmark-no-node/report.json`에 남는다.
새 프로세스의 실행 시간과 이미 실행 중인 RPC 워커의 후속 요청 시간은 따로 읽는다.

같은 소스의 Node 번들과 PGO 워커를 Linux x64에서 40쌍씩 측정했다. 단일 요청의 시간 중앙값은
각각 645.14 ms와 109.34 ms, 최대 RSS 중앙값은 85.00 MiB와 34.39 MiB였다. 동적 확장에서는
별도 Node 프로세스까지 포함해 각각 223.23 MiB와 168.50 MiB였다.
[전체 대조 결과와 원시 표본](docs/benchmark.md#node-번들과-네이티브-워커-대조-결과)을 참고한다.

## 현재 상태

Linux x64 검증 결과는 `out/conformance/report.json`과 `out/probes/report.json`에서 확인할 수 있다.

- 11개 시나리오(E0 4, E1 3, E3 4)를 Node와 네이티브에서 각각 검증했다. 10개는 이벤트·모델 요청·작업 파일·세션을
  정규화해 비교했고 결과가 일치했다. `rpc-abort`는 취소 시점이 달라 각 런타임의 중단 동작만 확인했다.
  전체 43개 검사를 통과했다.
- [컴파일러 검사](docs/probes.md) 15개가 기대값과 맞았다. 알려진 출력 차이와 빌드 실패도 포함한다.
- `test/*.test.mjs` 26개 파일을 두 그룹으로 나눠 실행했다. 어댑터·번들 검사 93개와 릴리스 통합 검사 120개,
  총 213개가 모두 통과했다. 전체를 한 번에 실행하려면 `node --test --test-concurrency=1 test/*.test.mjs`를 쓴다.
  `python3 -B test/benchmark_no_node_test.py -v`로 벤치마크 검사 10개도 통과했다.
- [자동 압축 저장 오류](docs/benchmark.md#한-세션에서-rpc-500턴)를 수정한 뒤 Node와 일반 네이티브 워커가
  압축·재시도 시나리오 11개를 각각 통과했다. [회귀 테스트](test/native-compaction.test.mjs)는 컨텍스트 초과 후
  한 번만 재시도하고 다음 요청에도 요약을 유지하는지 확인한다.
- TUI와 새 제공자를 지원하는 일반 빌드의 `pi-native`는 72.1 MiB다. `pi-package/`와 `pi-ext-host.mjs`는 별도다.
  이전 벤치마크에서 실행 파일은 일반 빌드 68.48 MiB, PGO 빌드 58.85 MiB였고 빌드에 각각 약 16분과 30분 걸렸다.
- 정확성: scriptc가 오류 없이 다르게 만드는 곳(layout 복사, SC6001)을 전수 조사했고, 결과가 달라지는 세 곳 중 둘을
  patch로 고쳤다. 나머지 하나는 문서화했다. [docs/scriptc-findings.md](docs/scriptc-findings.md) 1.6

### 이전 Windows 검증 기록

아래는 최적화 전에 얻은 결과다. 이번 빌드의 성능 및 호환성 검증은 Linux x64에서 진행했다.

- **Windows용 네이티브 워커는 Linux에서 교차 컴파일한다.** 기존 공식 windows-x64 runtime pack에는 Intl(ICU)이 없어
  (SC3002) Pi가 빌드되지 않는다. [scriptc-intl-windows](https://github.com/seo-rii/scriptc-intl-windows)(비공개) overlay로
  pack에 ICU 78.3을 더하고 `SCRIPTC_TARGET=x86_64-windows-gnu`로 빌드하면 `pi-native.exe`(약 79 MiB)가 나온다.
  실행하는 데 필요했던 Pi 수정은 둘이다(patch 0027 실행 파일 위치, 0028 SIGHUP). **Wine에서 conformance를 돌리면
  Node와 native를 비교하는 10개 시나리오 모두 출력이 같다**(`rpc-abort`는 `compare: false`로 비교하지 않는 시나리오). 테스트는 43개 중
  40개 통과다. `static-guards-print`의 시나리오 확인은 Wine에서 bash가 Cygwin 경고를 붙여 Node와 native 모두 실패한다.
  실제 Windows에서는 아직 돌리지 않았다(CI job은 준비됨).
  Windows host에서 직접 빌드하면 여전히 컴파일러가 출력 없이 죽는다(0xC00000FD stack overflow 또는 0xC0000005).
  [docs/scriptc-findings.md](docs/scriptc-findings.md) 7
- Windows에서 확인된 것(`windows-latest` CI): typecheck, 확장 host 5/5, **Node worker conformance 11개 시나리오
  통과(22/22)**, 어댑터 차이 테스트의 Node 부분 전부. native까지 Windows에서 빌드·비교된 것은 ignore-lite,
  proper-lockfile-lite, hosted-git-info-lite다. diff-lite, yaml/minimatch, cross-spawn-lite의 native 부분은 Windows host의
  island 분류(SC8005/SC8010)와 pack의 링크 오류 때문에 건너뛰고 그 이유를 보고한다. 그래서 cross-spawn-lite의 실제
  `cmd.exe` spawn 비교는 Windows에서 돌지 않는다(emulated win32 비교만 한다).

## 문서

- [docs/architecture.md](docs/architecture.md) — stage, patch/overlay, native profile 경계와 치환
- [docs/plugins.md](docs/plugins.md) — 정적·동적 확장과 sidecar 프로토콜
- [docs/probes.md](docs/probes.md) — 최소 probe 세트와 발견한 차이
- [docs/scriptc-findings.md](docs/scriptc-findings.md) — scriptc 0.5.2에서 만난 잘못된 컴파일, 미지원 기능, 런타임 차이

## 라이선스

Pi 소스와 그에 대한 patch·overlay(`upstream/pi`, `patches/pi`, `overlays/pi`)는
[Pi의 MIT 라이선스](third-party/pi.LICENSE)를 따른다. 서브모듈을 받지 않은 경우에도 고지를 확인할 수 있도록
`upstream/pi/LICENSE`를 그대로 포함했다. 다른 패키지에서 가져온 어댑터의 저작권과 라이선스 고지는 해당 소스에 있다.
