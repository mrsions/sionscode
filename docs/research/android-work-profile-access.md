# Android 업무 프로필에서만 OpenCode에 접속하는 방안

보안·네트워크·개발팀 검토안 · 2026-12-12 · **결정 요청: 합성 데이터로 제한한 소규모 시험**

문서 근거: 공급사 문서, Sionscode 소스, 격리된 TLS 실험. 회사의 실제 정책·장비·휴대폰에는 적용하지 않았다.

> **제안 요지** — 직원이 업무용 브라우저에서 본인 작업의 진행 상태를 확인하는 동안 개인 인터넷은 평소 경로로 사용한다. 회사는 등록된 업무 프로필·직원·단말 상태를 대조해 한 앱의 승인된 기능만 열고, 분실 시 그 직원의 접속을 끊는다. 우선 5명·2주간 시험한 뒤 결과로 확대 여부를 정한다.

**판단: 조건부로 가능하다.** 같은 휴대폰에서 같은 주소를 열어도 개인 브라우저에는 회사가 업무 프로필에 묶어 발급한 키가 없어야 한다. 계정 로그인이나 서류가방 아이콘, 복사 차단만으로 웹 서버가 프로필을 확인할 수는 없다. 업무 프로필을 쓴다고 루팅이나 감염이 불가능해지는 것도 아니다. [NIST SP 800-207](https://csrc.nist.gov/pubs/sp/800/207/final)은 위치·소유만으로 신뢰하지 않고 사용자와 기기를 모두 확인하는 접근을 설명한다.

**먼저 합의할 정책 목적.** 현재 Forti VPN 접속 중 개인 인터넷도 제한된다는 점은 사용자 관찰이다. 그 목적이 사내망 접근 통제라면 앱 단위 접근(ZTNA)으로 대체할 여지가 있다. 모든 인터넷 트래픽 검사나 개인망 동시 사용 금지가 의무라면 보호 범위가 달라진다. 보안팀이 대체 통제를 승인하기 전에는 현행 정책을 따른다. 화면에 표시한 정보도 단말로 전송된다. 사외 단말에서의 열람 자체가 금지된 등급은 제외한다.

## 1. 같은 주소를 개인 브라우저에서 열면 어떻게 되는가

```text
개인 브라우저 ── 일반 인터넷 이용                  회사 앱 요청 → 업무 키 없음 → 거부
업무 브라우저 ── HTTPS + 업무 키 보유 증명 ──▶ 회사 소유 앱 게이트웨이
                                              ├─ 회사 계정·다중 인증·그룹
                                              ├─ 발급 기록·등록 상태·최근 단말 판정
                                              └─ 정책 결정·차단·감사 기록
                                                        │ 허용한 기능만
                                              상태 조회 전용 중계 서비스
                                                        │ 사용자별 권한 검사
                                              본인의 격리된 OpenCode 작업 환경
```

예시 주소는 `https://code.corp.example`이다. 주소를 알아도 업무용 키 없이는 앱 데이터를 받지 못하게 한다. 휴대폰에는 사내 대역으로 가는 네트워크 경로를 주지 않는다. 개인 인터넷은 이 게이트웨이로 보내지 않는다. 회사가 별도로 강제하는 상시 VPN·필터 정책이 있다면 이 설계만으로 개인망이 복구되지 않는다.

1. **등록** — 회사 단말 관리 시스템(MDM/EMM)이 승인한 Android Enterprise 업무 프로필에서 등록별 고유 키를 생성한다. 개인 키를 내보낼 수 없도록 하고, 지원 단말에서는 [하드웨어 보호 여부를 별도 서버에서 검증](https://developer.android.com/privacy-and-security/security-key-attestation)한다. 업무용 키는 이 서비스 전용으로 발급하고 승인한 등록만 허용한다. 발급 대장에 인증서 발급자·일련번호, 관리 등록 ID, 소유자, 허용 앱을 묶는다. 공유 인증서·개인 영역 설치·여러 앱의 임의 키 사용이 가능하면 ‘업무 브라우저 전용’ 조건을 충족하지 못한다.
2. **접속** — 게이트웨이가 상호 TLS(mTLS)로 인증서와 해당 개인 키 보유를 확인한다. 그다음 회사 통합 로그인(SSO)과 다중 인증(MFA)을 요구한다. **로그인 사용자 = 현재 등록된 키의 소유자**인지 확인하고, 요청한 작업에 대한 권한도 서버에서 검사한다. 업무 프로필 한정과 특정 브라우저 한정은 서로 다른 조건이다. 특정 앱에만 키 사용을 부여할 수 없다면 관리형 전용 앱 또는 회사 지급 단말을 검토한다.
3. **판정** — 관리 등록 유지 여부, 승인 그룹, 암호·잠금·패치, 루팅·무결성, 허용 앱, 마지막 검사 시각을 확인한다. 미등록·검사 누락·판정 기한 초과·정책 조회 실패 시 새 접근을 거부한다. 게이트웨이에서 등록 기록과 대조할 수 없는 단말 자기신고나 임의 HTTP 헤더는 신뢰하지 않는다. 실제 지원 범위는 아래 Android 부록에서 확인한다.
4. **접속 중** — 요청마다 사용자·키·작업 범위를 확인한다. 장기 연결은 재확인 주기와 최대 수명을 두고 회수 이벤트로 강제 종료한다. 브라우저 쿠키만 복사해도 다른 프로필에서 쓸 수 없도록 세션을 등록에 묶는다. 재접속·TLS 세션 재개 때도 최신 차단 결정을 적용한다. 인증서 폐기만으로 열린 연결이 종료된다고 가정하지 않는다.

## 2. 어떤 도구로 운영할 것인가

| 경로 | 공식 지원과 역할 | 도입 전 확인할 조건 |
|---|---|---|
| **우선: 기존 Fortinet 검토** | [FortiGate HTTPS Access Proxy](https://docs.fortinet.com/document/fortigate/latest/ztna-architecture/19197/ztna-access-proxy)는 IPsec/SSL VPN 터널 없이 웹을 중계한다. 브라우저 인증서와 EMS 등록을 대조하고 SAML 사용자 인증을 결합할 수 있다. | 사용 중인 FortiGate 모델·FortiOS·EMS·FortiClient 버전/라이선스, 인증서 배포 방식, 업무 프로필 바깥에서의 키 사용 가능성, 사용자와 단말의 실제 매칭, 강제 종료 지원을 확인한다. Forti VPN을 쓴다는 사실만으로 이 기능 보유를 알 수 없다. |
| **직접 운영: 공개 소스 기반 게이트웨이** | [Pomerium Core 소스](https://github.com/pomerium/pomerium)와 [회사 OIDC 인증 서비스 또는 Keycloak](https://www.pomerium.com/docs/integrations/user-identity/oidc), 사내 인증기관을 조합할 수 있다. [클라이언트 mTLS 정책](https://www.pomerium.com/docs/reference/downstream-mtls-settings)을 적용한다. | MDM 판정 동기화·사용자와 등록 키 대조·긴 연결 종료는 별도 연동 및 검증 대상이다. 내부 인증 경로의 기본 예외와 문서상 베타인 CRL 지원을 확인한다. 공식 배포 바이너리의 라이선스는 소스와 다르다. |
| **필요한 경우만: 내부 연결기** | 회사 경계망에서 중계 서비스로 직접 연결할 수 없을 때만, 회사 관리 서버에서 바깥으로 연결하는 [frp](https://github.com/fatedier/frp) 등의 역방향 연결기를 검토한다. | [연결기끼리 상호 인증](https://gofrp.org/en/docs/features/common/network/network-tls/)하고 [허용 포트](https://gofrp.org/en/docs/features/common/server-manage/)와 대상 서비스를 제한한다. 원본 포트는 게이트웨이만 접근한다. 포트 제한만으로 내부 목적지는 제한되지 않으므로 방화벽·실행 계정도 제한한다. 직원 PC에서 임의 목적지를 여는 기능은 제공하지 않는다. |

**Fortinet의 Android 지원 범위:** [FortiClient EMS 7.4.8](https://docs.fortinet.com/document/forticlient/7.4.8/ems-administration-guide/19327/deploying-ztna-certificates-to-forticlient-mobile-via-mdm)은 FortiClient 모바일 7.2.2 이상에서 HTTPS ZTNA, Android 인증서 배포에 Intune 또는 ManageEngine을 명시한다. [FortiClient 7.4.9 기능표](https://docs.fortinet.com/document/forticlient/7.4.9/administration-guide/269675/forticlient-feature-comparison)도 모바일에서는 HTTPS 프록시만 명시한다. 범용 TCP 포워딩은 지원 대상이 아니다. [Intune 등록 절차](https://docs.fortinet.com/document/forticlient/7.4.0/intune-deployment-guide/721527/enrolling-forticlient-mobile-endpoints-to-ems-with-intune-integration)는 인증서 설치를 설명하지만, 회사에서 쓰는 업무 프로필의 키 반출 방지와 브라우저별 허용까지 보장하지 않는다.

**루팅 단말은 어떻게 막는가:** 예를 들어 [Intune의 Android Enterprise 규정 준수 설정](https://learn.microsoft.com/en-us/intune/device-security/compliance/ref-android-enterprise-settings)에는 개인 소유 업무 프로필의 루팅 차단, Play Integrity 판정이 있다. 차단 설정으로 **비준수로 표시**한 뒤 [조건부 액세스](https://learn.microsoft.com/en-us/entra/identity/conditional-access/policy-all-users-device-compliance)나 게이트웨이와 연결해야 실제 접근이 거부된다. [Intune 문서](https://learn.microsoft.com/en-us/intune/device-security/compliance/overview)상 정책이 미할당된 기기는 기본적으로 준수 처리될 수 있고 준수 보고 유효기간 기본값은 30일이다. 이 값은 실시간 탐지 주기가 아니다. 정책 미할당을 거부하고 판정 시각과 전파 지연을 따로 검증한다.

## 3. OpenCode를 어디까지 허용할 것인가

**1차 시험은 본인이 시작한 작업의 상태(대기·실행·완료·실패)만** 표시한다. 별도 조회 서비스를 만들어 내부에서 소유자를 확인하고 임의 작업 번호, 상태 코드, 갱신 시각 등 허용 필드만 내보낸다. 작업명·파일 경로·오류 원문·생성한 요약에는 기밀이 섞일 수 있어 제외한다. 원본 웹 UI의 버튼을 숨기거나 모든 GET 요청을 허용하는 방식으로 구현하지 않는다. 이 제한 화면은 **추가 개발할 제안**이다.

| 단계 | 허용 | 다음 단계로 넘어가기 전 |
|---|---|---|
| 1. 상태 확인 | 모의 저장소, 합성 데이터, 내 작업의 상태만 | 아래 차단·회수·개인망 분리 시험 통과. 원본 서버·셸·코드·채팅·파일·승인은 접근 불가 |
| 2. 제한된 질의 | 별도 승인한 저위험 문서와 사내 승인 모델로 질의 | 사용자별 격리, 모델·도구의 외부 통신 차단과 기록, 단말 잔존 데이터 검증 |
| 3. 실행·변경 | 개발용 격리 환경에서 승인한 동작만 | 별도 위협 분석과 재승인. 셸·배포·권한 상승은 원격 개발 단말에 준해 심사 |

**왜 원본 웹 전체를 먼저 열지 않는가?** 아래는 Sionscode 소스 `9b18365063`에서 확인한 사실이다. 설치된 CLI에서는 `scode v0.1.18`과 `pair --help`의 옵션을 확인했다. 운영 바이너리·설정이 이 소스와 동일한지는 도입 전에 대조한다.

- [pair 명령](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/cli/src/commands/handlers/pair.ts#L22-L36)의 `--url`은 주소 지정이다. 업무 프로필·직원별 권한을 검사하지 않는다. [일회용 코드](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/server/src/pairing.ts#L7-L30)는 5분, [교환 결과](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/server/src/handlers/server.ts#L37-L61)는 브라우저 쿠키 또는 API 토큰이며 [세션 유효기간](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/server/src/auth.ts#L16-L61)은 30일이다. 서버 비밀번호 교체는 그 비밀번호로 서명한 모든 세션에 영향을 준다. 이를 직원별 회수 기능으로 간주하지 않는다.
- [페어링 경로](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/protocol/src/groups/server.ts#L35-L77)와 [티켓·업그레이드 경로](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/server/src/middleware/authorization.ts#L107-L149)를 포함해 원본으로 가는 모든 경로를 제한한다. 관리자가 [원격 액세스 거부 정책](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/server/src/remote-access.ts#L14-L47)을 둔 경우 승인된 정책 변경 전에는 진행하지 않는다. OpenTunnel, 개인 중계 서버, 원본 주소 등으로 게이트웨이를 거치지 않고 접속할 수 있으면 시험을 중단한다. 1차에는 모바일에 원본 페어링 토큰을 제공하지 않는다.
- [프로젝트 보안 모델](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/SECURITY.md#L11-L19)은 권한 확인창을 보안 격리 수단으로 보지 않는다. [셸 실행](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/protocol/src/groups/session.ts#L495-L510), [터미널 WebSocket](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/protocol/src/groups/pty.ts#L119-L135), [실시간 이벤트 스트림(SSE)](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/server/src/handlers/event.ts#L29-L34)을 고려한다. 전체 앱을 검토할 때는 프록시 호환성뿐 아니라 접속 중 회수와 서버 작업 중지까지 시험한다. [입력 이력 저장](https://github.com/mrsions/sionscode/blob/9b18365063667c95f79ab51d06263bb88a28e3de/packages/app/src/composer/history/store.ts#L49-L59)도 있으므로 로그아웃만으로 단말에서 모든 내용이 사라진다고 가정하지 않는다.

### 실제로 OpenCode를 조작해야 하는 단계의 선택지

- **관리 브라우저에서 웹 앱 사용:** 게이트웨이 뒤에서 로그인한 직원별로 분리한 개발 환경에만 연결한다. 게이트웨이가 입력·실행·파일별 권한을 알 수 없는 경우 앱도 권한을 검사해야 한다. 전체 응답과 코드가 모바일 브라우저로 넘어가므로, 단말로의 전송 자체가 허용된 자료에 한한다.
- **휴대폰에 원본 파일을 내려보내기 어려운 경우:** 같은 접속 심사를 거쳐 사내 격리 환경의 앱 화면만 전송하는 방식을 검토한다. 예컨대 [Apache Guacamole](https://guacamole.apache.org/)과 [RDP RemoteApp](https://guacamole.apache.org/doc/gug/configuring-guacamole.html#remoteapp)으로 제한된 앱을 제공할 수 있다. [양방향 클립보드](https://guacamole.apache.org/doc/gug/configuring-guacamole.html#disabling-clipboard-access), [가상 드라이브·인쇄·별도 파일 전송](https://guacamole.apache.org/doc/gug/configuring-guacamole.html#rdp)을 끄고 실제 전달 경로를 시험한다. 이 방식도 화면 내용은 전송하며 원격 입력 권한이 남는다. 전용 환경에서 실행 가능한 프로그램과 통신 목적지를 별도로 제한한다. 휴대폰 조작 편의성과 추가 서버 운영비도 평가한다.

## 4. 감염과 실수에 대한 방어

| 걱정하는 상황 | 줄일 수 있는 위험 | 남는 위험·추가 조건 |
|---|---|---|
| 개인 앱 감염, 링크·쿠키 유출 | 업무 프로필의 앱 데이터와 키를 분리하고, 서버가 키와 세션을 대조한다. | 운영체제나 승인 앱까지 장악되면 키를 추출하지 않고도 사용할 수 있다. 하드웨어 키도 이 위험을 없애지 않는다. 탐지 후 격리·회수까지 노출 시간이 있다. |
| 정상 사용자가 실수로 반출 | 업무→개인 복사·공유, 업무 화면 캡처 및 알림 미리보기를 제한한다. 1차 응답에서 파일·코드·오류 본문을 빼고 캐시 저장을 금지한다. | 업무 프로필 안의 개인 웹메일·외부 저장소, 입력기, 동기화, 인쇄, 백업, 접근성 서비스도 검토한다. 프로필 간 복사 금지만으로 막히지 않는다. 다른 카메라 촬영이나 재입력을 완전히 막을 수 없다. |
| 사내 개발 PC 감염 | 직원의 평소 PC를 중계점으로 쓰지 않는다. 회사 관리 구역에서 사용자별로 격리된 환경을 운영하고 접속 원본·목적지·권한을 한정한다. | 원본 서비스가 감염되면 정상 채널로도 잘못된 응답을 보낼 수 있다. 패치·탐지·격리·세션 및 서버 자격증명 회수가 필요하다. |
| 에이전트·도구가 정보를 외부로 전송 | 1차 조회 서비스는 정해진 상태값만 반환한다. 가능하면 내부 작업 쪽에서 검증된 상태만 전달해 조회 서비스가 원본 제어 권한을 갖지 않게 한다. | 향후 모델·플러그인·MCP·웹훅·셸·저장소의 통신은 기본 거부하고 필요한 목적지만 허용한다. 외부 모델로 코드가 전송되는지, 보관 정책은 어떤지 따로 승인한다. [OWASP의 에이전트 권한 최소화 원칙](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/)을 적용한다. |

인증 게이트웨이 자체도 인터넷에서 공격받을 수 있다. 보안 업데이트·인증서 갱신·요청량 제한·관리면 분리·장애 대응 담당자를 정한다. 원본 서비스는 게이트웨이 또는 허용된 중계 서비스만 인증하고, 바깥에서 받은 사용자 식별 헤더를 그대로 신뢰하지 않는다. 단말 수명 주기는 [NIST SP 800-124 Rev. 2](https://csrc.nist.gov/pubs/sp/800/124/r2/final)를 참고한다.

## 5. 운영팀에서 무엇을 보고 어떻게 끊는가

- **게이트웨이:** 직원과 가명화된 등록 ID, 시각, 대상 서비스, 정책 버전·판정 사유, 허용/거부, 송수신량, 접속 종료를 기록한다. [FortiGate 7.6.6 로그 예시](https://docs.fortinet.com/document/fortigate/7.6.6/administration-guide/325639/ztna-https-access-proxy-example)에는 단말 ID·태그·송수신량·거부 사유가 나온다. 직원 식별과 작업별 기록은 인증 서비스·앱의 로그를 연결해 보완한다.
- **앱:** 임의의 요청 추적 ID, 소유권 검사 결과, 기능 종류, 결과 코드, 회수·작업 중단 결과를 남긴다. 운영팀은 이상 대량 전송·반복 거부·미등록 접근을 탐지한다. **1차 허용 필드 외의 값은 응답 전 차단**한다. 중앙 로그에서 한 요청의 접속 판정과 작업 결과가 연결되는지 시험한다.
- **본문 검사와 로그를 구분:** 암호화된 연결을 통과시키기만 하면 내용을 볼 수 없다. 회사 게이트웨이에서 TLS를 종료하고 내부 구간도 다시 암호화하면 해당 지점에서 HTTP 내용을 검사할 수 있다. 콘텐츠 유출 방지(DLP)가 의무라면 WebSocket·이벤트 스트림·첨부·압축 등 필요한 형식을 실제로 지원하고 차단하는지 시험한다. 미지원 기능은 열지 않는다. 접속 기록만으로 본문 유출을 방지할 수는 없다.
- **최소 수집:** [OWASP 로깅 지침](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)에 따라 비밀번호·키·쿠키·토큰·원본 URL 쿼리·코드·프롬프트는 기본 기록 대상에서 뺀다. 운영자 권한, 보관 기간, 열람 기록, 직원 고지 범위를 먼저 정한다. 개인 인터넷 트래픽은 이 서비스의 수집 대상에서 제외한다.
- **분실·퇴사·비준수:** 보안팀이 해당 등록과 사용자 권한을 차단한다. 게이트웨이 세션과 열린 연결을 끊고 앱 토큰을 무효화한다. 실행 기능이 열려 있으면 해당 작업을 중지하거나 격리한다. 인증서 폐기와 업무 영역 삭제를 요청하되, 오프라인 단말의 지연 가능성 때문에 서버 차단을 먼저 한다. 회수 시각과 마지막 성공 응답 시각을 대조한다.

## 6. 동일 주소 접근 실험 — 실제 관찰값

**조건:** Python 3.13.7, OpenSSL 3.0.16, cryptography 46.0.3. 합성 인증기관 두 개와 임시 키를 생성했다. 네트워크 소켓 없이 메모리에서 `code.corp.example`에 대해 서버 검증 및 클라이언트 인증서를 필수로 한 TLS 1.3 연결을 시험했다. A와 B는 서로 다른 소유자를 가정한 시험 인증서다. 세션 재개는 사용하지 않았다. 5번부터 새 연결에 A가 포함된 폐기 목록(CRL)을 적용했다. [TLS 1.3 명세](https://www.rfc-editor.org/rfc/rfc8446.html#section-4.4.2.4) 및 [Python ssl의 폐기 목록 검증](https://docs.python.org/3.13/library/ssl.html#ssl.VERIFY_CRL_CHECK_LEAF) 참고.

| 번호 | 조건 | 실제 결과 | 해석 |
|---|---|---|---|
| 1 | 신뢰한 인증기관의 A | 연결·시험 데이터 수신 | 정상 대조군 |
| 2 | 인증서 없음 | 거부 | 같은 주소만으로는 부족 |
| 3 | 다른 인증기관 | 거부 | 신뢰하지 않은 인증서 배제 |
| 4 | 같은 인증기관의 B | 연결·시험 데이터 수신 | 인증기관 검증만으로는 A 전용 서비스가 되지 않음 |
| 5 | A 폐기 반영 뒤 A 신규 연결 | 거부 | 새 연결에서 폐기 검사 작동 |
| 6 | A 폐기 반영 뒤 B 신규 연결 | 연결·시험 데이터 수신 | B까지 일괄 차단되지는 않음 |
| 7 | 1번에서 열어 둔 A 연결 | 시험 데이터 계속 수신 | 신규 연결의 검증 정책만 교체하면 기존 연결이 남을 수 있음 |

**이 실험으로 확인하지 못한 것:** Android 프로필 격리·루팅 탐지율, 실제 인증서 발급과 사용 권한, SSO·MDM, FortiGate, OpenCode, 회사 측 강제 종료 속도. 4번에 사용자 대조 로직은 없고, 7번에 기존 연결을 닫는 로직은 없다. 특정 제품의 결함이나 회사 환경의 안전성을 입증하는 결과가 아니다.

## 7. 보안팀 승인 요청과 중단 기준

**제안 일정:** 시험 환경을 준비한 뒤 5명·2주간 합성 데이터만 사용한다. 첫 주는 등록과 차단, 둘째 주는 분실·장애·회수와 사용성을 검증한다. 인원·기간·시간 목표는 협의용 제안값이며 제품 보장값이 아니다.

| 담당 | 시험 시나리오 | 통과 조건 |
|---|---|---|
| 단말 관리 | 같은 휴대폰·계정·주소로 업무 브라우저, 개인 브라우저, 미허용 업무 앱에서 각각 접속. 관리 해제·재등록 후 과거 키도 검사 | 승인된 업무 앱에서만 본인 상태가 보임. 키 재설치·다른 영역 재사용 불가 |
| 인증·보안 | 사용자 A와 다른 등록 B 조합, 비인가 그룹, 만료·폐기 인증서, 세션만 보유, 다른 직원의 작업 조회 | 모든 부정 시험에서 업무 데이터 노출 0건. 원인을 감사 기록에서 식별 |
| 단말 관리·보안 | 비준수·루팅 판정, 검사 미할당·결과 만료·상태 조회 실패 | 새 요청은 거부하고 기존 접속은 정한 기한 안에 종료. 실제 탐지 지연은 별도로 기록 |
| 운영 | 분실 신고·퇴사·등록 취소 후 새 요청과 이미 열린 연결을 동시에 확인. 재접속도 확인 | 중앙 차단 명령부터 신규 거부와 기존 연결 종료까지 모두 **60초 이내**를 목표로 실측. 탐지→판정→명령 지연은 따로 보고 |
| 개발 | 다른 API·파일·페어링·실시간 연결·원본 직결, 응답 필드·브라우저 잔존 데이터, 모델과 외부 서비스로의 통신 확인 | 허용한 상태 필드 외 전송 0건. 원본·제어 권한과 불필요한 외부 통신 없음 |
| 보안·개인정보 | 복사·공유·캡처·알림·인쇄·웹 업로드 시험, 로그 수집 항목 점검 | 지정한 반출 경로 차단. 통제 불가능한 경로는 기록하고 재심사. 로그에 비밀·개인 탐색 정보 없음 |
| 네트워크·사용자 | 업무 상태를 조회하면서 개인 인터넷 이용. Wi-Fi와 이동통신에서 전환 시험 | 승인한 개인 인터넷 동시 사용이 가능하고 휴대폰에 사내망 범용 경로가 없음. 접속 소요 시간·실패율은 현행과 비교 |

**중단과 복구:** 개인 프로필에서 한 번이라도 업무 데이터가 보이거나, 소유자 대조·상태 확인·세션 회수·로그 연계가 실패하면 시험 경로를 닫는다. 계정·등록별 권한과 연결을 회수하고 기존 승인 방식으로 복귀한다. 합격해도 코드 열람이나 실행은 별도 승인한다.

**첫 회의의 질문 세 가지**

1. 개인 인터넷 동시 사용 금지나 전체 트래픽 검사가 의무인가? 사외 단말에 표시 가능한 데이터 등급은 무엇인가?
2. FortiOS·EMS·FortiClient와 Android 관리 제품·등록 방식은 무엇인가? 인증서가 개인 프로필·미허용 앱에서 쓰이지 않음을 어떻게 확인할 수 있는가?
3. 유효한 등록·직원·작업을 대조하고 판정이 오래되면 거부할 수 있는가? 분실 시 열린 세션을 누가, 얼마나 빨리 끊을 수 있는가?

## 기술 근거 · Android Enterprise

**개인 기기(BYOD)에서 [기본 브라우저 지정](https://support.google.com/work/android/answer/9563584?hl=en)은 링크를 열 앱만 정한다. 사내 웹 접속을 승인된 기기로 한정하려면 서버에서 접근 정책을 강제해야 한다.** Google 공식 문서 기준이다. 회사에서 사용하는 단말 관리(EMM) 제품·버전과 실제 단말 동작은 확인이 필요하다.

### 업무용 브라우저와 인증서

- **프로필 격리.** Android는 [업무 프로필을 별도 사용자로 관리](https://source.android.com/docs/devices/admin/managed-profiles#implementation-details)한다. 같은 Chrome도 업무용과 개인용의 앱 데이터가 분리된다. 업무 프로필의 키체인(KeyChain)에 [해당 사용자 전용으로 저장한 키](https://developer.android.com/reference/android/security/KeyChainManager#KEYPAIR_SCOPE_USER)는 개인용 Chrome에서 쓸 수 없다.
- **키 발급·보호.** Android 9부터 관리 앱은 각 기기의 업무 프로필에서 [키 쌍을 생성하고 인증서를 연결](https://developer.android.com/work/versions/android-9.0#hardware-secured_keys_and_machine_certificates)할 수 있다. [Android Keystore](https://developer.android.com/privacy-and-security/keystore#ExtractionPrevention)는 개인키 내보내기를 막는다. 하드웨어 보호 여부는 단말·알고리즘에 따라 달라 키 증명으로 확인한다.
- **앱별 권한.** Android 11부터 관리 앱은 [특정 업무 앱에 키 사용 권한을 미리 부여](https://developer.android.com/work/versions/android-11#other)하거나 회수할 수 있다. [키 선택 규칙](https://developers.google.com/android/management/reference/rest/v1/enterprises.policies#ChoosePrivateKeyRule)에서 URL 패턴을 생략하면 모든 URL과 일치한다. 앱에 부여한 키 권한 자체가 특정 사이트로 제한되지는 않는다.
- **Chrome 지원 조건.** [Android용 Chrome 143부터](https://support.google.com/chrome/a/answer/10314655?hl=en#chromeEPA143) Chrome Enterprise Core로 관리 브라우저·프로필에 인증서를 공급할 수 있다. [URL별 자동 선택](https://chromeenterprise.google/policies/auto-select-certificate-for-urls/)은 Chrome이 직접 공급한 인증서에만 적용된다. 운영체제에 설치한 인증서를 Chromium의 [Android 키체인 선택 경로](https://chromium.googlesource.com/chromium/src/+/81385fb2a4c714b5594d13d3bdcc8c7017241643/components/browser_ui/client_certificate/android/java/src/org/chromium/components/browser_ui/client_certificate/SSLClientCertificateRequest.java#233)에서 사용자 개입 없이 쓸 수 있는지는 제품별로 확인해야 한다.

### 관리 정책과 웹 접속 조건

| 통제 항목 | 강제 범위와 한계 |
| --- | --- |
| 자료 반출 | 업무 프로필에서 개인 프로필로의 [텍스트 붙여넣기와 앱 간 공유](https://developers.google.com/android/management/reference/rest/v1/enterprises.policies#CrossProfilePolicies)를 각각 제한하고 [업무 앱 화면 캡처](https://support.google.com/work/android/answer/9563584?hl=en)를 차단할 수 있다. 프로필 간에 연결된 앱과 연락처 검색에는 별도 정책이 필요하다. |
| 루팅·무결성 | [무결성 검사](https://developers.google.com/android/management/understanding-security-posture)에서 하드웨어 검증이 불가능하면 루팅을 놓칠 수 있다. EMM 제품에 따라 [위험 기기의 등록을 거부](https://developers.google.com/android/work/requirements#2.9.-play-integrity-support_1)할 수 있다. Android Device Policy는 [일부 정책 위반 시 업무 프로필 사용을 차단](https://developers.google.com/android/management/compliance#default_compliance_rules)한다. |
| 웹 접속 **(제안)** | [URL 허용·차단](https://support.google.com/chrome/a/answer/7532419?hl=en)은 브라우저 탐색 정책이다. [Play Integrity](https://developer.android.com/google/play/integrity/overview) 판정은 일반 웹 요청에 자동으로 전달되지 않는다. 게이트웨이에서 [상호 TLS(mTLS)](https://support.google.com/chrome/a/answer/15223546?hl=en)로 인증서를 검증한다. EMM의 준수 정보를 [조건부 접근](https://knowledge.workspace.google.com/admin/security/protect-your-business-with-context-aware-access?hl=en) 정책과 연동해 위반 기기와 상태가 확인되지 않은 기기의 접속을 거부한다. |
