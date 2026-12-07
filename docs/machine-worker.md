# 내장 machine 워커

홈 컴퓨터는 대화와 도구 실행을 관리하는 Sions 서버이고, 워커는 실제 명령과 파일 작업을 수행할 컴퓨터입니다. 양쪽에 워커가 포함된 버전의 `sionscode`를 설치합니다. `scode worker --help`로 포함 여부를 확인할 수 있습니다.

## 처음 연결하기

1. 홈 컴퓨터에서 서버를 실행합니다.

   ```sh
   scode service start
   scode machine add pi4
   ```

   Machines가 비활성화되어 있다면 홈 서버 설정의 `experimental.machines: true`를 켭니다. `machine add`가 출력하는 `ocjoin_...` 전체가 한 번 사용할 수 있는 초대 코드입니다. 유효 시간은 5분이며 다시 발급하면 이전 코드는 무효가 됩니다.

2. **pi4 컴퓨터에서** 초대 코드를 사용합니다.

   ```sh
   scode worker join 'ocjoin_...'
   scode worker run
   ```

   `join`은 등록 정보를 저장하고 홈 서버와 인증한 뒤 종료합니다. `run`이 실행 중이어야 홈에서 이 컴퓨터를 사용할 수 있습니다. `Connected as pi4`가 보이면 연결된 것입니다. `Ctrl+C`로 종료합니다. pi5와 mac은 홈에서 각각 `machine add pi5`, `machine add mac`으로 만든 별도의 코드를 사용합니다.

3. 홈 컴퓨터에서 확인합니다.

   ```sh
   scode machine list
   ```

   상태가 `online`이어야 합니다. 에이전트에게 pi4에서 명령을 실행하도록 요청하거나, 파일 도구에서 `pi4:~/project`처럼 컴퓨터 이름이 붙은 경로를 사용합니다.

## 자동 시작

포그라운드의 `worker run`을 종료한 뒤 **각 워커 컴퓨터에서** 실행합니다.

```sh
scode worker service install
scode worker service status
```

설치하면서 서비스를 시작합니다. 한 사용자당 하나의 워커 서비스가 등록됩니다. 사용하는 셸의 `PATH`를 저장하므로 워커가 사용할 개발 도구가 PATH에 잡힌 상태에서 설치합니다. PATH를 바꿨다면 서비스를 다시 설치합니다.

### Raspberry Pi / Linux

- 64비트 Linux(`uname -m` 결과 `aarch64`)를 사용합니다. 32비트 Raspberry Pi OS용 바이너리는 없습니다.
- systemd 사용자 서비스 `sions-worker.service`를 만듭니다. `systemctl --user`가 동작하는 사용자 세션이 필요합니다.
- 로그아웃 후에도 계속 실행하고 부팅 시 시작하려면 다음을 한 번 실행합니다.

  ```sh
  sudo loginctl enable-linger "$USER"
  ```

- 로그: `journalctl --user -u sions-worker -f`
- 설정: `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/sions-worker.service`

### macOS

- Apple Silicon과 Intel Mac용 CLI를 사용합니다.
- `~/Library/LaunchAgents/com.sions.worker.plist`를 만듭니다. macOS GUI에 로그인한 사용자로 설치해야 합니다. 로그인할 때 자동 실행되며 로그인 전에는 실행되지 않습니다.
- 로그: 워커 상태 디렉터리의 `worker.log` (설치 결과에 경로 표시).
- 잠자기 중에는 연결이 끊기며 깨어난 후 재접속합니다.

### 관리 및 업데이트

```sh
scode worker service stop
scode worker service start
scode worker service status
scode worker service uninstall
```

`uninstall`은 서비스만 제거하고 등록 정보는 남깁니다. `scode upgrade` 후 서비스를 중지하고 다시 시작하면 내장 워커도 업데이트됩니다. 별도의 `opencode-worker`/`sionscode-worker` 바이너리는 필요하지 않습니다.

## 연결 문제와 재등록

- **숫자/문자 코드만 출력됨**: 출력이 터미널이 아니면 자동화를 위해 초대 코드만 출력합니다. 그 코드를 워커 컴퓨터의 `scode worker join '코드'`에 전달합니다.
- **이미 등록됨**: 평소에는 `worker run`으로 재접속합니다. 새 초대로 교체하려면 서비스를 먼저 중지하고 `scode worker join --replace 'ocjoin_...'`를 실행합니다. 홈도 이미 paired 상태라면 `scode machine add pi4 --replace`로 새 초대를 발급합니다.
- **초대 연결 실패**: 등록은 디스크에 저장되므로 같은 초대로 다시 `join`하기보다 `worker run`으로 재시도할 수 있습니다. 인증이 끝나기 전에 초대가 만료됐다면 새 코드로 `join --replace`합니다.
- **다른 네트워크**: 기본 초대에 Iroh가 포함되어 있으면 직접 연결 또는 중계를 시도합니다. 연결 불가 시 초대에 담긴 다른 주소도 시도합니다.
- **Intel Mac / Iroh 사용 불가 / 내부 LAN 연결**: 홈 서버가 워커에서 접근 가능한 주소로 열려 있어야 합니다. 홈에서 `scode machine add mac --url http://홈컴퓨터의-LAN-IP:포트`로 초대를 만듭니다. `localhost`/`127.0.0.1`은 워커 자신을 가리키므로 사용할 수 없습니다. `--url`은 초대의 주소만 지정하며 서버의 수신 주소·방화벽을 변경하지 않습니다. 기존 paired 등록을 바꿀 때는 `--replace`를 함께 사용합니다.

## 상태와 지원 범위

- 등록 키는 Sions 상태 디렉터리 아래 `worker/worker.json`에 저장됩니다. `--directory /절대/경로`로 변경할 수 있으며 `join`, `run`, `service install`에 같은 경로를 사용합니다. 상태 파일은 비밀 키를 포함하며 Unix 권한은 `0600`입니다. 서비스 파일에는 초대 코드를 저장하지 않습니다.
- 기존 machine 프로토콜의 Noise 인증과 홈 공개키 고정을 사용합니다. 워커는 이를 실행한 OS 사용자의 권한으로 명령과 파일 작업을 수행합니다.
- 원격 프로세스 실행, stdin/stdout/stderr, 종료 신호, 파일 읽기·쓰기·추가·목록·이동·삭제, WebSocket/Iroh 연결을 지원합니다. 큰 파일은 최대 100 MiB 단위의 ranged read를 사용합니다.
- 연결만 끊겼을 때 자식 프로세스는 계속 실행되고 출력은 디스크에 보관됩니다. 재접속 후 이어받고 홈이 결과를 회수하면 삭제합니다. 워커 자체를 종료하거나 재시작하면 자식 프로세스도 종료됩니다.
- 직접 worker-to-worker peer 복사·포트 전달, `output-file` 확장, 독립 워커 바이너리 자동 업데이트는 아직 지원하지 않습니다. 해당 요청은 지원하지 않는다는 오류를 돌려줍니다.
- Windows에서는 `worker run`을 사용할 수 있으며 서비스 자동 설치는 Linux/macOS용입니다.

## 개발 체크아웃에서 실행

배포 전에는 Linux/macOS의 저장소 루트에서 `SIONS_PROFILE=1 bun packages/cli/src/index.ts worker ...`로 같은 명령을 실행할 수 있습니다. 이 방식으로 서비스를 설치하면 Bun과 체크아웃 경로를 서비스가 참조하므로 해당 경로를 유지해야 합니다. 배포 바이너리를 설치한 후 `worker service install`을 다시 실행하면 실행 경로도 갱신됩니다.
