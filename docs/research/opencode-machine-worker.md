# OpenCode 공식 machine worker 배포 조사

조사일: 2026-12-06. 읽기 조사 및 이 문서 작성만 수행했다. 설치, machine 등록, join, 서비스 변경은 수행하지 않았다.

## 결론

**공식 machine worker의 공개 설치 파일·다운로드 URL·완성된 실행 프로그램 저장소는 확인하지 못했다.** 공식 소스가 사용하는 실행 파일 이름은 `opencode-worker`다. 별도 `anomalyco/opencode-worker` 저장소는 현재 접근 가능한 GitHub API에서 404이며, 비공개인지 존재하지 않는지는 구분할 수 없다.

다만 **같은 `anomalyco/opencode` 저장소의 `machine-worker` 브랜치에 Rust 프로토콜 라이브러리가 공개되어 있다.** 이것은 설치 가능한 worker CLI가 아니다. 또 `machines-before-ga-notes` 브랜치에는 **“machines are unreleased”**라는 직접적인 개발자 주석이 있다. 따라서 현재 공개 자료는 완성된 공개 배포보다 출시 전 통합 상태에 가깝다는 해석을 뒷받침한다. 브랜치 주석을 모든 배포 채널의 부재를 입증하는 사실로 확대하지 않는다.

## 확인된 사실과 일차 출처

### 1. 공식 이름과 서버 측 구현

공식 `dev`를 GitHub API와 로컬 upstream ref에서 대조했으며 둘 다 `70d9ee5f7a5d24dce63e8126c127a82f396f268a`였다.

- [`wire.ts` L24–25](https://github.com/anomalyco/opencode/blob/70d9ee5f7a5d24dce63e8126c127a82f396f268a/packages/core/src/machine/wire.ts#L24-L25): `WORKER_VERSION = "0.2.0"`. 서버가 권장하는 버전이며, 해당 버전 바이너리의 공개 출시를 증명하지 않는다.
- [`link.ts` L36](https://github.com/anomalyco/opencode/blob/70d9ee5f7a5d24dce63e8126c127a82f396f268a/packages/core/src/machine/link.ts#L36): Rust `opencode-worker`의 machine-name 검사와 일치시킨다는 주석이 있다.
- [`worker-client.ts` L285–316](https://github.com/anomalyco/opencode/blob/70d9ee5f7a5d24dce63e8126c127a82f396f268a/packages/core/src/machine/worker-client.ts#L285-L316): `opencode-worker serve`, `ssh host opencode-worker stdio`를 명시한다.
- [`promise-types.ts`](https://github.com/anomalyco/opencode/blob/70d9ee5f7a5d24dce63e8126c127a82f396f268a/packages/sdk/src/internal/environment/promise-types.ts): `opencode-worker serve --allow-home` 참조가 있다.
- [`machine/add.ts`](https://github.com/anomalyco/opencode/blob/70d9ee5f7a5d24dce63e8126c127a82f396f268a/packages/cli/src/commands/handlers/machine/add.ts): 서버 API에 이름과 접속 경로를 보내 invitation을 출력한다. 원격 worker를 내려받아 설치하는 코드가 아니다.

`opencode-worker serve`, `stdio`, `--allow-home`는 **소스 주석에서 확인한 인터페이스**다. 실제 배포 실행 파일의 CLI 파서 및 실행으로 검증한 설치 절차는 아니다. `join`과 서비스 등록의 정확한 worker 명령은 확인하지 못했으므로 제시하지 않는다.

### 2. 업데이트 코드는 다운로드 위치를 알려주지 않는다

[`driver.ts` L972–1021](https://github.com/anomalyco/opencode/blob/70d9ee5f7a5d24dce63e8126c127a82f396f268a/packages/core/src/machine/driver.ts#L972-L1021)는 이미 연결된 worker에 `{ type: "update", req, version, mode }`를 전송한다. [`machines.ts`의 update 설명](https://github.com/anomalyco/opencode/blob/70d9ee5f7a5d24dce63e8126c127a82f396f268a/packages/core/src/machine/machines.ts#L149-L156)은 worker가 **자신의 update source**에서 받는다고 명시한다. 서버 측 코드에서 worker 다운로드 URL을 복원할 수 없었다. 연결되지 않은 machine을 이 명령으로 최초 설치할 수도 없다.

### 3. 공개 개발 브랜치에서 발견한 소스

[`machine-worker` 브랜치](https://github.com/anomalyco/opencode/tree/eaa5b624f648cd96578cb980f755f61359b48733/packages/machine-worker)의 확인 SHA는 `eaa5b624f648cd96578cb980f755f61359b48733`다.

- [`README.md`](https://github.com/anomalyco/opencode/blob/eaa5b624f648cd96578cb980f755f61359b48733/packages/machine-worker/README.md): “Sans-I/O protocol library”; `ocjoin_` 디코딩, `opencode-link-v1` Noise XX handshake, 프레이밍·rekeying을 제공한다. 이후 transport/binary 구현이 지켜야 할 조건을 `Next`로 기록한다.
- [`Cargo.toml`](https://github.com/anomalyco/opencode/blob/eaa5b624f648cd96578cb980f755f61359b48733/packages/machine-worker/Cargo.toml): crate 이름 `opencode-machine-worker`, 버전 `0.1.0`, Rust `1.90`, edition `2024`. 트리는 `src/lib.rs`, frames/join/link 등 라이브러리 파일이고 `main.rs` 및 `[[bin]]` 선언은 없다.
- 이 crate의 `cargo test --locked`는 프로토콜 라이브러리 검사 명령이지 worker 설치 방법이 아니다. 서버 권장 버전 `0.2.0`과도 구분해야 한다.
- [`machines-before-ga-notes`의 `wire.ts`](https://github.com/anomalyco/opencode/blob/414df13d74bd865648830e8b970e60db945d4d5a/packages/core/src/machine/wire.ts), [`driver.ts`](https://github.com/anomalyco/opencode/blob/414df13d74bd865648830e8b970e60db945d4d5a/packages/core/src/machine/driver.ts): 호환성 fallback 제거 관련 “machines are unreleased, so there are none to support” 주석. [비교 API](https://api.github.com/repos/anomalyco/opencode/compare/dev...machines-before-ga-notes)로 실제 변경도 확인했다.
- `worker-update` 브랜치 `c782517b21fb5b39e0c533def5f047a4eebb5056`의 [전체 트리](https://api.github.com/repos/anomalyco/opencode/git/trees/c782517b21fb5b39e0c533def5f047a4eebb5056?recursive=1)에도 위 이름의 worker 실행 패키지는 찾지 못했다.

### 4. 저장소·릴리스·레지스트리 점검

| 점검 대상 | 관측 결과 |
|---|---|
| [anomalyco/opencode-worker API](https://api.github.com/repos/anomalyco/opencode-worker) | HTTP 404. 미존재/비공개 판별 불가 |
| [anomalyco 공개 조직 레포 목록](https://api.github.com/orgs/anomalyco/repos?per_page=100) | 페이지네이션을 사용해 98개 이름을 조회. 이름에 worker/machine/remote가 들어간 별도 레포는 없었음. 다른 이름의 레포 내부까지 전수 분석한 것은 아님 |
| [최신 공식 릴리스 v2.4.5](https://github.com/anomalyco/opencode/releases/tag/v2.4.5) | CLI·desktop 아카이브와 체크섬. worker 이름의 별도 자산 없음 |
| [최근 30개 릴리스 API](https://api.github.com/repos/anomalyco/opencode/releases?per_page=30) | worker 이름의 자산 없음. 전체 과거 릴리스나 각 아카이브 내부 전수 검사는 아님 |
| [공식 CLI 문서](https://opencode.ai/docs/cli), [문서 색인](https://opencode.ai/docs/llms.txt) | `opencode-worker`, `machine worker`, `worker join`, `machine add` 문자열 검색에서 안내 발견 못함 |
| [npm opencode-worker/latest](https://registry.npmjs.org/opencode-worker/latest) | **존재하지만 다른 프로젝트**. `0.1.11`, repository `goofy1goober4/opencode-worker`, Node CLI/MCP wrapper 설명 |
| [npm @opencode-ai/worker](https://registry.npmjs.org/@opencode-ai%2fworker) | HTTP 404 |
| [crates.io opencode-machine-worker](https://crates.io/api/v1/crates/opencode-machine-worker) | HTTP 404 |

동명의 npm 패키지는 공식 Rust machine protocol worker의 배포물로 사용할 근거가 없다. 패키지 설명의 “official OpenCode CLI”는 wrapper가 호출하는 CLI를 뜻하며, 해당 wrapper 자체의 공식 소유권을 뜻하지 않는다.

### 5. 포크의 이름 변경

현재 로컬 작업 트리 diff에서 `packages/cli/src/commands/handlers/machine/common.ts`와 `packages/core/src/machine/driver.ts`의 오류 안내가 `opencode-worker` → `sionscode-worker`로 바뀐 것을 직접 확인했다. 변경 전 원문은 위 고정 upstream 소스에서도 확인된다. **이 문구 변경은 `sionscode-worker` 실행 파일을 빌드하거나 배포했다는 증거가 아니다.** 기존 사용자 수정은 보존했다.

## Raspberry Pi ARM64 / macOS

- 공식 v2.4.5에는 `opencode-linux-arm64.tar.gz`, `opencode-linux-arm64-musl.tar.gz`, `opencode-darwin-arm64.zip`, `opencode-darwin-x64.zip` 등 **일반 OpenCode CLI** 자산이 있다. 출처는 위 릴리스 자산 목록이다.
- 별도 machine worker의 Linux ARM64, macOS arm64/x64 빌드·배포 지원은 확인하지 못했다. 일반 CLI 자산의 플랫폼 지원을 worker 지원으로 대체할 수 없다.
- 공개 Sans-I/O Rust 라이브러리의 존재만으로 pi4/pi5/mac에서 완전한 파일·프로세스·서비스 worker가 동작한다고 보장할 수 없다.

## 해석과 남은 미확인 사항

**추론:** 공식 코드가 별도 Rust worker와 버전/업데이트를 이미 전제로 하지만 공개 개발 브랜치에서 출시 전이라고 표현하므로, worker 구현·배포가 비공개 또는 아직 공개 출시 전일 가능성이 있다.

**미확인:** 완성된 worker 소스의 위치, 실제 다운로드 도메인/릴리스 태그, 서명·체크섬, 업데이트 소스, 정확한 install/join/service CLI, 운영체제별 지원, 현재 포크와의 실제 호환성. 공식 배포 링크가 확인되기 전에는 추정한 URL이나 npm 동명 패키지를 설치 안내로 제시할 수 없다.

따라서 사용자에게 제시할 수 있는 정확한 공개 소스 링크는 위 **`anomalyco/opencode`의 `machine-worker` 브랜치 프로토콜 라이브러리**이며, 즉시 설치 가능한 공식 worker 링크는 이번 조사에서 확보하지 못했다.
