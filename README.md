# pi-scriptc

[Pi](https://github.com/earendil-works/pi) 코딩 에이전트의 **원본 TypeScript**를 [scriptc](https://www.npmjs.com/package/scriptc) 0.5.2로
네이티브 실행 파일로 컴파일하는 연구용 harness다. Pi 소스를 다시 쓰지 않고, 고정한 upstream 위에 작은 patch와 overlay만
얹는다. 같은 소스로 Node 번들도 만들어 동작과 성능을 비교할 수 있다.

> 상태: 진행 중. 아래 "현재 상태"를 본다.

## 범위

포함(headless worker):

- print(`-p`), json(`--mode json`), rpc(`--mode rpc`) 모드
- OpenAI 호환 chat completions provider 하나 (`models.json`으로 지정)
- 내장 도구 `read`, `write`, `edit`, `ls`, `grep`, `find`, `bash`
- 세션 저장과 `--continue`
- 확장(플러그인): 정적(컴파일 포함) + 동적(Node sidecar) — [docs/plugins.md](docs/plugins.md)

포함하지 않음: interactive TUI, `--resume` 선택기, `--export`, `--fork`, 다른 provider API(Anthropic, Bedrock,
Responses API 등), 이미지 처리, OAuth 로그인. 요청하면 명시적으로 거부하거나 오류를 낸다.

## 확장 지원 수준

| 수준 | 내용 | native | 방법 |
| --- | --- | --- | --- |
| E0 | 확장 없음 | 예 | |
| E1 | 빌드에 넣은 정적 확장: 도구, event handler | 예 | `npm run bundle -- <경로>` 또는 `extensions/static.json`으로 빌드 |
| E2 | 정적 확장의 command, UI dialog(rpc) | 예 | 같음 |
| E3 | 실행 시 지정하는 동적 확장 (`-e path.ts`, settings, package) | 예, **Node 필요** | Pi 원본 loader + Node sidecar(실제 jiti)가 모듈만 import |

E3에서도 handler 순서, 차단, 결과 수정은 native 쪽 Pi 원본 runner가 결정한다. sidecar는 확장 코드를 실행하는 곳일 뿐이다.

## 빌드

필요한 것: git, Node 22 이상(비교군·테스트), 그리고 `toolchain`이 설치하는 Node 24 + scriptc 0.5.2. native 링크에는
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

결과: `out/node/pi-worker.mjs`(Node 번들), `out/native/pi-native`(native), `out/native/pi-ext-host.mjs`(동적 확장 host).
native 빌드는 10–15분, 메모리 약 4 GB를 쓴다. `--node-only`, `--native-only`로 나눠 빌드할 수 있다.

## 확장을 넣은 네이티브 워커 만들기

[빌드](#빌드)의 의존성 설치까지 마쳤으면 다음 한 명령으로 원하는 확장을 포함할 수 있다.
`extensions/static.json`을 편집할 필요가 없다. 처음 실행할 때 Pi 소스가 준비되어 있지 않으면 자동으로 준비한다.

```bash
npm run bundle -- word-count protected-paths
out/bundle/pi-native --help
```

이렇게 만든 워커는 두 확장을 기본으로 켠다. 빌드할 때는 Node와 scriptc가 필요하다.
정적 확장만 사용하면 실행할 때는 Node가 필요 없다. 다른 머신으로 옮길 때는 `pi-package/`를 포함한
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

```bash
out/native/pi-native -p "README를 요약해" --provider fixture --model fixture-model --static-extensions word-count --run-manifest run.json
```

- `--static-extensions all|none|a,b`로 실행할 정적 확장을 고른다. 일반 빌드의 기본값은 `none`, `bundle`로 만든 워커의 기본값은 `all`이다.
- `--run-manifest <file>` : 빌드·런타임·확장 정보를 JSON으로 기록. API 키 인자는 `<redacted>`로 남고, 세션 내용은 쓰지 않는다.
- 동적 확장(`-e`)은 `PI_SCRIPTC_EXT_HOST`(기본: 실행 파일 옆 `pi-ext-host.mjs`)와 `PI_SCRIPTC_NODE`(기본: `node`)를 쓴다.

## 검증

Pi 소스를 준비한 후 번들 입력 처리와 Node 미리 보기를 로컬에서 검증할 수 있다.

```bash
node --test test/bundle-inputs.test.mjs test/bundle.test.mjs
```

```bash
node --test test/ext-host.test.mjs
```

```bash
node --test test/conformance.test.mjs
```

```bash
node scripts/run-probes.mjs
```

conformance는 로컬 fixture OpenAI 호환 서버로 같은 시나리오를 Node 번들과 native에 돌리고, 출력 이벤트·요청 본문·세션 파일을
정규화해 비교한다. 결과는 `out/conformance/report.json`. probe C01–C12는 [docs/probes.md](docs/probes.md).

## 벤치마크

두 벤치마크 모두 로컬 모의 서버를 사용한다. 외부 모델 호출이나 API 키는 필요 없다.
Linux에서는 워커와 자식 프로세스의 메모리 사용량도 측정한다.

### Node 없이 실행

Linux에서 이미 빌드한 `pi-native`와 `pi-package/`, 빌드 시 생성된 `icudt*.dat`만 사용한다.
측정 도구는 Bash, Bubblewrap(`bwrap`), Python 3.11 이상을 사용한다. Node는 빌드 단계에서 필요하다.

```bash
scripts/benchmark-no-node.sh --runs 40 --warmup 2
```

동적 확장을 제외한 다섯 작업을 실행한다. 2026-12-21 Linux x64에서 작업별로 40회 측정한
최대 RSS의 중앙값은 **72.91~76.79 MiB**였다. [측정 방법과 결과](docs/benchmark.md)에 실행 시간과 p95도 기록했다.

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

Linux x64에서 40쌍씩 측정했을 때 단일 요청의 중앙값은 Node 862 ms, native 180 ms였다.
실행별 최대 RSS 중앙값은 각각 101.75 MiB, 73.97 MiB였다. 동적 확장을 사용하면 별도 Node 프로세스까지
포함해 각각 283.15 MiB, 240.66 MiB였다. [전체 대조 결과와 원시 표본](docs/benchmark.md#node-번들과-네이티브-워커-대조-결과)을 참고한다.

## 현재 상태

2026-12-12, Linux x64에서 측정. 수치는 `out/conformance/report.json`과 `out/probes/report.json`에서 다시 만들 수 있다.

- conformance: 11개 시나리오(E0 4, E1 3, E3 4)가 Node 번들과 native 실행 파일 **모두에서 통과**했다. 두 런타임의
  event stream, provider 요청, 작업 디렉터리 파일, 세션 파일도 정규화한 뒤 같았다(subtest 43/43). 키 순서(D2)와 시각,
  ID, 서버 포트는 정규화 대상이다.
- probe: 15/15가 기대값과 맞는다. 차이를 고정한 probe(`expect: diverges`)도 포함한다. [docs/probes.md](docs/probes.md)
- 확장 host 5/5, 어댑터 차이 테스트(ignore-lite 11, diff-lite 6, cross-spawn-lite 6, proper-lockfile-lite 8,
  hosted-git-info-lite 9, yaml/minimatch 4) 모두 통과.
- native 실행 파일은 98.5 MiB다(디버그 정보 포함 release 빌드). 빌드에 약 9분 걸린다.
- 정확성: scriptc가 오류 없이 다르게 만드는 곳(layout 복사, SC6001)을 전수 조사했고, 결과가 달라지는 세 곳 중 둘을
  patch로 고쳤다. 나머지 하나는 문서화했다. [docs/scriptc-findings.md](docs/scriptc-findings.md) 1.6
- **Windows: native worker는 Linux에서 cross-build해서 만든다.** 공식 windows-x64 runtime pack에는 Intl(ICU)이 없어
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
