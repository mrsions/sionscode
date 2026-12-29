<img src="packages/ui/src/assets/favicon/favicon.svg" alt="" width="80" height="80">

# sionscode

sionscode(약칭 `scode`)는 [OpenCode](https://github.com/anomalyco/opencode)의 `dev`에서 출발한 독립 포크입니다. 터미널(TUI)과 웹에서 사용하는 오픈 소스 AI 코딩 에이전트를 개발합니다.

## 설치와 실행

```sh
npm install -g sionscode
scode --version
scode
```

`scode`와 `sions`는 같은 CLI를 실행하며 세션과 설정을 공유합니다.

브라우저에서 사용하려면 `scode serve --port 4096`을 실행하고 터미널에 출력된 로컬 주소를 엽니다. 백그라운드 서비스에서 진행 중인 세션을 브라우저에서 열려면 `scode pair`를 실행합니다.

Linux·macOS·Windows의 Git Bash에서 셸 설치 스크립트도 사용할 수 있습니다.

```sh
curl -fsSL https://raw.githubusercontent.com/mrsions/sionscode/main/install | bash
```

설치한 CLI는 `scode upgrade`로 업데이트할 수 있습니다. npm 설치를 제거하려면 `npm uninstall -g sionscode`를 실행합니다. 기존 플러그인 API를 지원합니다.

- 새 Git 워크트리는 프로젝트 기본 체크아웃의 `.worktrees/<이름>`에 생성합니다. 다른 위치를 쓰려면 `worktree.directory`를 지정하세요. 기존 워크트리는 원래 위치에서 계속 사용할 수 있습니다.
- 전역 설정 파일은 `~/.config/sionscode/globalconfig.json`입니다. `XDG_CONFIG_HOME`을 지정하면 그 아래의 `sionscode` 폴더를 사용합니다.
- 데이터는 `~/.local/share/sionscode`, 상태는 `~/.local/state/sionscode`, 캐시는 `~/.cache/sionscode`에 저장합니다. XDG 환경 변수를 지정하면 해당 경로 아래에 `sionscode`를 사용합니다. 실제 경로는 `scode debug paths`로 확인합니다.
- 시스템 설정 폴더는 Windows에서 시스템 드라이브의 `\ProgramData\sionscode`, macOS에서 `/Library/Application Support/sionscode`, Linux에서 `/etc/sionscode`입니다.
- 워크스페이스 설정 폴더는 `.sionscode/`만 사용합니다. 프로젝트의 `opencode.json`과 `opencode.jsonc`도 읽으며, 같은 항목은 `.sionscode/` 안의 설정을 우선합니다.
- 전역 설정 폴더와 프로젝트의 각 디렉터리에서 `AGENTS.md`와 `SIONSCODE.md`를 함께 읽습니다. 두 파일이 모두 없으면 기존 `CLAUDE.md` 대체 규칙을 적용합니다.

### Codex 입력을 scode로 보내기

같은 Codex 대화의 입력을 같은 scode 세션에서 이어서 처리할 수 있습니다. `codex queue`와 훅을 지원하는 Codex CLI(0.160.0에서 확인)와 공유 scode 서비스가 필요합니다.

1. `scode service start`를 실행하고 scode의 **설정 → 실험실 → Codex → scode**를 켭니다.
2. `scode codex2scode install`을 실행합니다. Codex를 다시 열고 `/hooks`에서 `scode codex2scode hook`을 신뢰합니다.
3. 평소처럼 Codex에 입력합니다. Codex는 처리 중인 scode 세션 번호를 표시하고 5분마다 진행 상황을 전합니다. 완료되면 결과를 바로 전달합니다. Codex에서 대기를 중단하면 해당 scode 작업도 중단됩니다.

기본값은 Codex에서 선택한 모델입니다. `Astra: 코드 검토해 줘`나 `Max 코드 검토해 줘`처럼 시작하면 접두어를 뺀 본문만 scode에 보냅니다. 별칭을 특정 모델에 연결하려면 Codex를 실행하는 환경에서 `CODEX2SCODE_ASTRA_MODEL` 또는 `CODEX2SCODE_MAX_MODEL`에 `scode models`에 나오는 `provider/model`을 지정하세요. 일치하는 모델이 없으면 다른 모델로 임의 실행하지 않고 오류를 표시합니다. 본문에서 다른 모델로 작업하라고 요청하면 scode 에이전트가 모델을 전환할 수 있습니다.

전달을 끄려면 실험실 스위치를 끕니다. Codex에서 훅도 제거하려면 `scode codex2scode uninstall`을 실행하세요.

### 기존 설정과 세션을 한 번에 이전하기

업데이트 전에 열려 있는 클라이언트를 닫고 구버전에서 `scode service stop`을 실행하세요. OpenCode도 사용 중이면 해당 서비스도 종료합니다. 이미 업데이트했다면 새 서비스도 종료하세요. 새 버전에서 다음을 실행합니다.

```sh
scode migration --dry-run   # 이전할 폴더와 세션 DB 확인
scode migration             # 병합 후 구버전 폴더 제거
scode session list          # 현재 프로젝트의 대화 확인
```

- `~/.config`, `~/.local/share`, `~/.local/state`, `~/.cache` 각각의 `sions`와 `opencode` 폴더를 같은 위치의 `sionscode`로 옮깁니다. `XDG_*_HOME`을 지정했다면 해당 위치를 사용합니다. 실행 중인 서비스가 감지되면 이전을 중단합니다.
- `config.json`, `opencode.json(c)`, `globalconfig.json`의 설정을 `globalconfig.json`에 합칩니다. 같은 설정이나 파일은 `sionscode`, `sions`, `opencode` 순으로 우선합니다.
- `opencode.db`와 `opencode-*.db`의 대화를 `scode debug paths`에 표시되는 DB로 합칩니다. 같은 ID의 대화는 새 버전의 기록을 유지합니다. 구버전 사본끼리 겹치면 Sions 정식판을 우선합니다. 원본 DB와 설정, 이름이 겹친 파일은 각 `sionscode` 아래의 `.migration-*` 폴더에 보관합니다.
- 설정의 경로와 세션의 작업 디렉터리를 새 위치로 바꿉니다. 연결된 Git 작업 트리는 `git worktree move`로 옮겨 저장소와의 연결을 유지합니다.
- 이전이 끝난 폴더는 삭제합니다. 중단되면 오류를 해결한 후 같은 명령을 다시 실행할 수 있습니다. 설정 → 기능 환경 설정의 **프로필 및 대화 가져오기**에서 이 명령을 켜거나 끌 수 있습니다(기본값: 켜짐).

프로필 가져오기는 원본 경로를 직접 지정합니다. `scode import opencode --from <원본 홈> --dry-run`은 원본 홈의 `.config/sionscode`, `.local/share/sionscode`, `.local/state/sionscode`를 확인합니다. 기존 설정 폴더만 가져오려면 `scode import sions --from <설정 폴더> --dry-run`을 사용합니다. 미리보기 결과를 확인한 뒤 `--dry-run`을 빼고 실행합니다.

배포판의 백그라운드 서비스는 시작할 때와 이후 1분마다 업데이트를 확인합니다. 기본값은 **모든 세션 작업·백그라운드 작업·자동화 실행이 끝나고 1분간 새 작업이 없으면 설치**입니다. 새 버전이 있으면 15초마다 설치 조건을 확인합니다.

웹 앱에서 새 버전 알림의 **작업 종료 후 설치**를 누르면 해당 버전만 예약 시간이나 유휴 대기 시간을 건너뜁니다. 실행 중인 작업은 끝날 때까지 기다립니다. 알림을 닫으면 기존 일정과 정책을 따릅니다. **설정 → 실험 기능 → 웹에서 서비스 업데이트 알림**에서 알림을 끌 수 있습니다.

자동 설치 일정은 다음 두 방식 중 하나를 선택할 수 있습니다.

```sh
scode service set updateSchedule 30m          # 연속 30분 유휴 후
scode service set updateSchedule 23:00-05:00  # 서비스 현지 시각, 자정을 넘는 구간도 가능
scode service get updateSchedule             # 현재 설정 확인
scode service unset updateSchedule           # 기본값 1m로 복귀
```

시간대를 선택해도 실행 중인 작업이 있으면 기다립니다. 종료 시각까지 계속 바쁘면 다음 시간대로 미룹니다. 자동 설치가 끝나면 작업 상태와 일정을 다시 확인한 뒤 서비스를 다시 시작합니다. 설치 중 새 작업이 시작되면 다시 유휴 조건을 충족할 때까지 기다립니다. **설정 → 기능 환경 설정 → 자동 업데이트 후 서비스 다시 시작**을 끄면 다음에 서비스를 시작할 때 새 버전이 적용됩니다. 전역 설정의 `"update": "notify"`는 알림만 보내고, `"update": "disable"`은 자동 확인을 끕니다.

### 확장 마켓플레이스

**설정 → 실험 기능 → 확장 마켓플레이스**를 켜고 **설정 → 확장 → 마켓플레이스**에서 추천 항목을 검색하고 설치합니다. 개발판에서는 기본으로 켜져 있습니다. 설치한 항목은 선택한 서버의 모든 프로젝트에서 사용할 수 있습니다.

추천 목록은 서버의 전역 설정 폴더에 있는 `marketplace.json`에서 관리합니다. 다음은 세 가지 유형의 예시입니다. 실제 경로와 패키지, 서버 주소로 바꾼 뒤 마켓플레이스 탭을 다시 열면 파일에 적은 순서로 표시됩니다.

```json
[
  {
    "type": "skill",
    "id": "writing-guide",
    "title": "기술 문서 작성",
    "description": "설치 안내서를 검토합니다.",
    "path": "catalog/writing-guide"
  },
  {
    "type": "plugin",
    "id": "team-review",
    "title": "코드 검토",
    "description": "팀의 코드 검토 도구를 추가합니다.",
    "package": "@example/review@1.0.0"
  },
  {
    "type": "mcp",
    "id": "docs",
    "title": "문서 검색",
    "description": "팀 문서를 검색합니다.",
    "config": { "type": "remote", "url": "https://example.org/mcp" }
  }
]
```

- `id`는 영문자나 숫자로 시작하며 영문자, 숫자, `-`, `_`를 사용합니다. 대소문자를 구분하지 않고 목록 전체에서 고유해야 합니다.
- 스킬의 `path`는 `SKILL.md`가 들어 있는 서버 폴더입니다. 절대 경로나 전역 설정 폴더 기준 상대 경로를 사용합니다. `name`은 `id`와 맞춥니다. 설치하면 참조 파일과 함께 `skills/<id>`로 복사합니다.
- 플러그인은 `globalconfig.json`의 `plugins`에 추가하고, MCP 서버는 `mcp.servers`에 `id`로 등록합니다. `config`에는 원격 또는 로컬 MCP 서버 설정을 지정합니다. 등록 후 연결 상태와 로그인 여부는 **확장 → MCP**에서 확인합니다.

### 세션 임시 파일

설정 → 기능 환경 설정 → 대화 및 타임라인에서 **워크스페이스에 임시 파일 저장**을 켜면(기본값) 로컬 프로젝트 루트의 `.sionscode/TEMP/`를 사용합니다. 끄거나 해당 위치에 쓸 수 없으면 `scode debug paths`의 전역 `tmp`를 사용합니다.

로컬 셸의 `TEMP`, `TMP`, `TMPDIR`와 에이전트에 안내하는 경로는 선택한 폴더의 `sessions/<세션 ID>`입니다. 이미지·영상의 기본 출력은 각각 `images/<세션 ID>`, `videos/<세션 ID>`에 저장합니다. 위치를 바꿔도 기존 파일은 이동하지 않으며, 보관·삭제 시에는 두 위치의 세션 전용 폴더 모두 정리 대상입니다. 계속 쓸 결과물은 임시 폴더 밖에 저장하세요.

**설정 → 기능 환경 설정 → 대화 및 타임라인**에서 다음 옵션을 변경할 수 있습니다.

- **세션 임시 파일 정리**(기본 켜짐): 세션을 삭제하면 전용 임시 폴더도 삭제합니다. 보관한 지 7일이 지나면 마지막 수정 후 7일 이상 지난 파일과 빈 폴더를 지웁니다. 서비스 시작 시와 매시간 확인합니다. 보관을 해제하면 정리가 중단되며 이미 지운 파일은 복구되지 않습니다.
- **보관 시 임시 폴더 축소**(기본 꺼짐): 위 옵션이 켜진 경우, 보관 즉시 `node_modules`, Unity 프로젝트의 `Library`·`Temp`, Git의 현재 커밋과 내용이 같은 파일을 지웁니다. Git 메타데이터와 일반 작업 파일의 변경분은 만료 시까지 남깁니다.

### 서비스 자동 복구

`scode service start`를 실행하면 백그라운드 감시 프로세스가 서비스 종료를 감지해 다시 시작합니다. 이미 실행 중인 서비스에도 적용되며, 여러 번 실행해도 감시 프로세스는 하나만 유지됩니다. `scode service stop`은 감시 프로세스가 종료된 뒤 서비스를 중지합니다.

**설정 → 실험 기능 → 서비스 종료 시 자동 재시작**은 기본으로 켜져 있습니다. 설정을 바꾼 후 `scode service start`를 다시 실행하면 적용됩니다.

### 로그인 전 서비스 시작

**설정 → 서버 → 부팅 시 서비스 자동 실행**에서 서버별로 등록 상태를 확인하고 변경합니다. 기본값은 꺼짐입니다. Windows에서는 서버 화면에서 관리자 승인을 요청합니다. 승인 창을 열 수 없으면 아래 명령을 사용하세요. 서비스를 사용할 계정에서 등록하면 다음 부팅부터 데스크톱 로그인 없이 그 계정의 설정과 세션으로 시작합니다.

```sh
scode service set startOnBoot true    # 다음 부팅부터 자동 시작
scode service get startOnBoot         # 운영체제 등록 상태 확인
scode service unset startOnBoot       # 등록 해제 (false로 설정해도 동일)
```

Windows에서 명령을 실행할 때는 같은 계정의 **관리자 권한 터미널**을 사용합니다. 작업 스케줄러의 시작 트리거와 S4U를 사용하므로 계정 암호를 저장하지 않으며, 해당 계정의 네트워크 공유나 EFS 암호화 파일에 접근할 수 없습니다. macOS는 시스템 LaunchDaemon, Linux는 시스템 단위 systemd 서비스를 사용합니다. 두 플랫폼에서는 일반 계정으로 명령을 실행하면 등록·해제 시 필요한 권한만 `sudo`로 요청합니다.

부팅할 때 실행 파일과 사용자 홈을 읽을 수 있어야 합니다. FileVault 등 디스크 잠금 해제가 필요한 시스템에서는 잠금 해제 이후에 시작합니다. 등록·해제는 현재 실행 중인 서비스에 영향을 주지 않습니다. 서비스를 비활성화한 상태(`disabled=true`)에서는 부팅해도 시작하지 않습니다. CLI를 제거하거나 설치 위치를 바꾸기 전에는 등록을 해제하세요.

## 작업 경험 기억하기

웹의 **설정 → 기능 환경 설정 → 기억 및 검색**에서 **행동 단위 기억**을 켭니다. **할 일 목록 도구**와 **할 일별로 행동 기록 묶기**(`todo_memory`)는 기본으로 켜져 있습니다. 작업 목록이 있으면 각 항목에 실제 시도와 결과를 연결합니다. 목록이 없는 짧은 요청은 별도 도구 호출 없이 요청 자체를 작업으로 사용합니다.

**설정 → 실험 기능 → 기억 및 검색**의 **행동 기억을 계층별로 요약**(`hierarchical_action_memory`)은 기본적으로 꺼져 있습니다. 행동 단위 기억과 할 일 목록 도구, 할 일별 묶기, 목표별 묶기를 모두 켜야 작동합니다. 같은 세션에서 변경 목적과 실제 대상이 겹치는 완료 항목만 묶습니다. 할 일 요약(L1) → 기능(L2) → 주제(L3) 순서로, 이미 적용된 하위 요약보다 충분히 짧을 때 다음 단계로 넘어갑니다. 할 일을 다시 열면 해당 원문을 복원합니다. 사용량 창에서 단계별 대체 텍스트와 원문을 대조할 수 있습니다. 절감 토큰은 추정치입니다.

`compaction.action_memory.max_depth`는 기본값이 3이며 1로 설정하면 할 일 요약까지만 사용합니다. `levels`의 각 단계는 `model`, `instruction`, `min_saved_tokens`를 상속합니다. 아래는 2단계 설정을 바꾸는 예입니다. `precompute`를 켜면 캐시가 유효한 유휴 시간에 모델로 초안을 생성하므로 적용 전에도 비용이 발생할 수 있습니다. 끄면 기록된 관찰 결과를 짧게 묶으며 추가 모델을 호출하지 않습니다.

```jsonc
{
  "compaction": {
    "action_memory": {
      "max_depth": 3,
      "levels": { "2": { "min_saved_tokens": 100, "instruction": "실패 근거와 재검증 결과를 구분하세요." } }
    }
  }
}
```

`search_actions` 결과의 `path`에는 상위 주제부터 기능까지의 경로가 표시됩니다. `recall_action`에 `sessionID`와 `nodeID`를 전달하면 바로 아래 단계가, `sessionID`와 `messageID`를 전달하면 원문이 열립니다.

예를 들어 이동 속도 수정 항목을 완료로 표시했더라도 테스트가 실패했다면 그 실패가 기록에 남습니다. 작업을 다시 열면 접었던 작업 원문을 다시 사용할 수 있습니다. 새 세션에서 “전에 이동 속도를 고칠 때 어떤 방법이 실패했어?”라고 물으면 에이전트는 같은 프로젝트에서 `search_actions`로 경험을 찾고 `recall_action`으로 원문을 확인할 수 있습니다.

요청별로만 기억하려면 **할 일별로 행동 기록 묶기**를 끕니다. 완료하거나 취소한 작업을 실제로 접는 시점은 대화 압축 설정과 캐시 비용에 따라 달라집니다.

## 다른 컴퓨터를 워커로 연결

같은 CLI에 `worker`가 포함되어 있어 Raspberry Pi나 Mac에 별도의 워커 프로그램을 설치할 필요가 없습니다. 관리할 컴퓨터에서 실행한 워커가 홈 컴퓨터의 서버에 연결합니다.

```sh
# 홈 컴퓨터에서: 컴퓨터마다 새 초대 코드를 발급
scode machine add pi4

# pi4에서: 위에서 나온 ocjoin_... 전체를 붙여넣기
scode worker join 'ocjoin_...'
scode worker service install

# 홈 컴퓨터에서 online 확인
scode machine list
```

Pi/Linux는 systemd 사용자 서비스, macOS는 로그인 시 실행되는 LaunchAgent로 등록합니다. 터미널에서만 실행하려면 `scode worker run`을 사용합니다. pi5와 mac도 이름을 바꿔 같은 과정을 반복합니다. Pi는 64비트 OS가 필요합니다.

[초대 코드·자동 시작·연결 문제·지원 범위 안내](docs/machine-worker.md)

## 개발 범위

- **TUI** — 터미널 인터페이스는 `packages/tui`에서, 실행 진입점은 `packages/cli`에서 관리합니다.
- **웹** — `packages/app`과 `packages/gui-plugins`를 중심으로 다양한 화면 구성, 작업 방식, 애드온을 구현하는 것이 목표입니다.
- **데스크톱** — Electron 앱은 scode 서비스 및 배포 대상에서 제외합니다. 원본에서 가져온 데스크톱 소스는 웹 기능을 이식할 때 참고할 수 있습니다.

## 로컬 실행

저장소 루트에서 [package.json](package.json)의 `packageManager`에 지정된 Bun 버전으로 의존성을 설치합니다.

```sh
bun install --frozen-lockfile
```

TUI를 시작하려면 다음 명령을 실행합니다. 설치한 scode의 세션을 개발 중인 TUI에서 열려면 `scode service start`로 서비스를 시작하고 `bun run dev:live`를 실행합니다.

```sh
bun run dev
```

Windows에서 어느 디렉터리에서든 현재 체크아웃의 개발용 CLI를 `scode`로 실행하려면 한 번 연결합니다. `~/.cmdbin`이 PATH에 있어야 하며, 이 명령은 해당 디렉터리의 `scode.cmd`와 `sions.cmd`를 개발용으로 바꿉니다. 이후 소스 수정은 재빌드 없이 다음 실행에 반영됩니다. 작업 디렉터리는 `scode`를 실행한 위치로 유지됩니다. 다른 체크아웃으로 바꾸려면 그 체크아웃에서 다시 실행합니다.

```sh
bun run setup-dev
scode --version
scode
```

설치된 백그라운드 서비스의 세션을 개발 TUI에서 확인할 때는 위 직결 명령 대신 `bun run dev:live`를 사용합니다.

웹 개발 시에는 두 터미널을 엽니다. 첫 번째 터미널에서 서버를 시작합니다.

```sh
bun run dev serve --port 4096
```

두 번째 터미널에서 웹 앱을 시작하고, 출력된 로컬 주소를 브라우저에서 엽니다.

```sh
bun run dev:web
```

## 에이전트

TUI에서 `Tab` 키로 기본 에이전트를 전환할 수 있습니다. **build**는 코드 작성과 수정에, **plan**은 읽기 전용 분석과 코드 탐색에 사용합니다. 복잡한 검색에는 `@general` 서브 에이전트를 호출할 수 있습니다. [OpenCode 에이전트 문서](https://opencode.ai/docs/agents)

## 브랜치와 변경 기록

**모든 변경은 `dev`에 먼저 올립니다.** 기능 개발, 긴급 수정, 문서, CI 변경 모두 `origin/dev`에서 시작하고 일반 PR은 `dev`로 보냅니다.

`main`은 npm 릴리스 전용입니다. 승인된 배포는 PR 없이 검증한 `dev` 전체를 한 커밋으로 반영합니다.

1. `git fetch origin main dev` 후 `git merge-base --is-ancestor origin/main origin/dev`로 최신 `main`이 포함됐는지 확인합니다. 빠진 변경이나 충돌은 `dev`에서 해결합니다.
2. 검증한 `dev`의 전체 SHA를 기록합니다. `origin/main`에서 분리한 작업트리에서 `git merge --squash <dev-SHA>`를 실행하고 `git diff --cached --exit-code <dev-SHA> --`로 파일 일치를 확인한 뒤 배포 커밋을 만듭니다.
3. `git push origin HEAD:refs/heads/sions-release-<dev-SHA>`로 후보를 올립니다. [필수 검사 `sions/dev-to-main`](.github/workflows/sions-promotion.yml)는 후보의 부모가 현재 `main` 하나이고 파일이 최신 `dev`와 같은지 확인합니다.
4. 검사가 통과하고 세 브랜치가 그대로면 후보 작업트리에서 `git push origin HEAD:refs/heads/main`을 실행합니다. 원격 `main`이 후보 커밋과 일치하는지 확인한 후 `dev`에 역병합하고 임시 후보 브랜치를 정리합니다. `main` 빌드와 npm 공개 결과를 확인합니다.

업스트림 변경은 `anomalyco/opencode:dev` → `base` → `dev` 순서로 반영합니다. `.github/workflows/`는 각 브랜치의 파일을 유지하고, 나머지 변경이 있을 때만 `base`에 원본 SHA를 `Upstream-Commit`으로 기록합니다. [동기화 워크플로](.github/workflows/sync-fork.yml)

| 파일 | 기록 대상 |
| --- | --- |
| [CHANGELOG.md](CHANGELOG.md) | 원본 OpenCode 릴리스 |
| [changes.md](changes.md) | `dev`에 모아 `main`으로 배포하는 scode 변경 사항 |

## npm 자동 배포

GitHub Actions는 10분마다 `main`을 확인해 마지막 갱신 후 10분이 지난 미처리 커밋을 npm 배포 대상으로 선별합니다. `dev`에서는 npm을 발행하지 않습니다. 빌드 전에 커밋 상태 `sions/npm`을 기록하므로 같은 커밋을 두 번 발행하지 않습니다. 실패하면 `dev`에서 원인을 수정한 뒤 새 배포 커밋을 만듭니다.

버전은 `0.1.<워크플로 실행 번호>`입니다. Linux·macOS·Windows용 `sions-*` 바이너리 12개를 먼저 발행하고, 모든 버전이 레지스트리에 보이면 `sionscode`를 `latest`로 발행합니다.

첫 발행에는 저장소의 Actions secret `NPM_TOKEN`에 해당 이름들을 발행할 수 있는 npm 자격 증명을 설정합니다. 각 패키지에 npm Trusted Publisher를 구성한 후에는 GitHub 저장소 `mrsions/sionscode`, 워크플로 파일명 `sions-npm.yml`, 저장소 Actions 변수 `NPM_TRUSTED_PUBLISHING=true`로 토큰 없이 운영할 수 있습니다. Actions에서 수동 실행 시 기본값인 `dry_run`은 빌드·패키징·설치 검증만 수행합니다. [배포 워크플로](.github/workflows/sions-npm.yml)

[MIT 라이선스](LICENSE)
