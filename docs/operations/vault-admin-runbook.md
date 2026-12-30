# vault 관리 앱 운영 런북

vault 관리 앱(`python -m wm_runtime_vault.admin` + `admin-ui/`)으로 시크릿을 회전·롤백하고,
접근을 리뷰하고, 사고에 1차 대응하는 절차다. 수용한 위험과 감사 기록을 읽는 규칙도 여기에 둔다.

| 무엇을 | 어디서 |
|---|---|
| env 계약 전체(필수·기본값·의미) | `README.md` 「Admin app」 표 — 이 문서는 절차에 필요한 값만 옮긴다 |
| 설치(conda env 이름·설치 절차)·서비스 계정·시크릿 seed | wmah-infra#342 가 만드는 `docs/operations/` 배포 문서 (유닛·manifest 와 함께) |
| 감사 sink 배포·진단 | `wmah-infra/docs/operations/data-deploy.md` §9 (vault-audit) |
| 이 문서 | 접속·운영자 자격·회전·롤백·접근 리뷰·사고 대응·감사 해석·수용 위험 |

근거 표기: 코드는 `파일` + 심볼이다. 결정은 kv#2 Phase 3 인터뷰 결정 번호(`i21` 등, 2026-10-01 확정 — PR #70·#72
본문이 같은 번호로 인용한다)나 PR 번호이고, 결정 내용은 인용한 자리에 함께 적었다.
「실측」은 2026-10-05 일회용 스택(docker Redis 7 + `postgres:17` 에 wmah-data Flyway 전체 체인 V042,
dev-key, wmah-data `vault_audit_sink` 실행)에서 이 문서의 명령을 돌려 본 결과다. 「kv#80 실측」은
2026-10-10 에 실제 앱 프로세스를 두고 잰 결과다(Playwright 1.63 공식 이미지의 Chromium·Firefox·WebKit,
`nginx:1.27-alpine` TLS 프록시). 이 문서가 다루지 못한 값은 끝의 「미결 항목」에 소유자와 함께 적었다.

## 0. 배포 이름과 운영 수치

이 문서는 wmah-infra#342 와 같은 이름을 쓴다. 이름은 그쪽과 함께 바뀌어야 한다.

| 이름 | 값 | 출처 |
|---|---|---|
| systemd user unit | `wmah-vault-admin.service` | wmah-infra#342 (`systemd/user/`) |
| manifest | `manifests/vault-admin.manifest.yaml` (wmah-infra) | wmah-infra#342 |
| 자기 시크릿 서비스 세그먼트 | `wmah-vault-admin` — 경로 `*/wmah-vault-admin/*` | `admin/config.py` `ADMIN_SERVICE_SEGMENT` |
| 자기 시크릿 env 세그먼트 | `prod` — 자기 시크릿은 `prod/wmah-vault-admin/<NAME>` 에 있다 | wmah-infra#342 |
| 감사 provenance | `admin_ui` | `admin/config.py` `ADMIN_PROVENANCE` |
| URL 경로 | `/vault-admin/` (API `/vault-admin/api/`, 로그인 `/vault-admin/auth/`) | `admin/config.py` `BASE_PATH` |
| 루프백 포트 (`WMAH_VAULT_ADMIN_PORT`) | `18443` | wmah-infra#342 |
| 공개 주소 | `https://<TLS_DOMAIN>:28007/vault-admin/` — wmah-infra ingress nginx 가 TLS 를 종단한다. `<TLS_DOMAIN>` 자리에는 그 ingress 가 서빙하는 TLS 이름을 넣는다. 호스트에 렌더된 wmah-infra `nginx/wmah-ingress.conf` 의 `server_name` 이다(wmah-infra `docs/operations/ingress-deploy.md` Step 3). 이 문서는 그 이름을 적지 않는다 | kv#80 (2026-10-10 결정), server 블록·인증서는 wmah-infra |

앱이 읽는 시크릿은 넷이다. 셋은 새로 만든 자기 시크릿이고, 하나는 기존 시크릿을 같이 쓴다(wmah-infra#342).

| 앱이 읽는 env | vault 경로 | 비고 |
|---|---|---|
| `WM_RUNTIME_VAULT_REDIS_URL` | `prod/wmah-vault-admin/WM_RUNTIME_VAULT_REDIS_URL` | 신규. Redis 후보를 **공백**으로 잇는다. `prod/wmah-data/VAULT_SINK_REDIS_CANDIDATES` 는 쉼표로 이어서 재사용할 수 없다. `wmah-secret-run` 이 자식 env 에서 이 변수를 지우므로(README 「What the child inherits」) manifest 가 다시 주입한다 |
| `WMAH_VAULT_ADMIN_OPERATORS` | `prod/wmah-vault-admin/WMAH_VAULT_ADMIN_OPERATORS` | 신규. 운영자 목록(2절) |
| `WMAH_VAULT_ADMIN_SESSION_KEY` | `prod/wmah-vault-admin/WMAH_VAULT_ADMIN_SESSION_KEY` | 신규. 세션·CSRF 서명 키(6절) |
| `WMAH_VAULT_ADMIN_DATABASE_URL` | `prod/wmah-data/DATABASE_URL` | 재사용. ops-console 과 감사 sink 가 쓰는 그 시크릿이다. 자기 시크릿이 아니다(3절) |

앱 전용 env(conda env 이름과 설치 절차), 서비스 계정, 마스터 키 opt-in 방식은 wmah-infra 의
`docs/operations/` 배포 문서(#342)가 정한다. 여기서는 앱 env 의 경로를 `<admin-env>` 로 쓴다.

재기동과 기동 확인은 서비스 계정으로 dev 서버에서 한다(user unit, #342):

```bash
systemctl --user restart wmah-vault-admin.service
journalctl _SYSTEMD_USER_UNIT=wmah-vault-admin.service -n 50 --no-pager
# dev 서버에는 user 저널 파일이 없어 `--user` 로 읽으면 오류 없이 0줄이다. 단위 필드로 거른다(kv#83)
# 기동 거부면 "wmah-vault-admin: refusing to start: <변수 이름>: <이유>" 한 줄과 exit 2
```

기동 거부 메시지는 변수 이름만 말하고 값은 말하지 않는다(`admin/__main__.py`, `admin/config.py`
`AdminConfigError`). 실측: 형식이 깨진 운영자 항목은
`refusing to start: WMAH_VAULT_ADMIN_OPERATORS: operator entry #3 has an unreadable credential`, 짧은 세션 키는
`refusing to start: WMAH_VAULT_ADMIN_SESSION_KEY is required and must be at least 32 characters …`, 둘 다 rc 2.

운영 수치 (전부 `admin/config.py` · `store.py` 기준):

| 항목 | 값 |
|---|---|
| 세션 수명 기본값 (`WMAH_VAULT_ADMIN_SESSION_TTL_SECONDS`) | 3600초 |
| 세션 키 최소 길이 (`WMAH_VAULT_ADMIN_SESSION_KEY`) | 32자 |
| 운영자 비밀번호 최소 길이 | 12자 |
| 로그인 실패 한도 | 없음 — 전체 한도는 kv#80, 계정별 한도와 그 창은 kv#86 에서 없앴다. `WMAH_VAULT_ADMIN_LOGIN_MAX_FAILURES_GLOBAL` · `WMAH_VAULT_ADMIN_LOGIN_MAX_FAILURES_PER_ACCOUNT` · `WMAH_VAULT_ADMIN_LOGIN_WINDOW_SECONDS` 중 하나라도 남아 있으면 기동을 거부한다(rc 2) |
| 세션 쿠키 `Secure` 기본값 (`WMAH_VAULT_ADMIN_COOKIE_SECURE`) | 꺼짐 (`0`) — 공개 포트 배포는 `1` 로 켠다 |
| 평문 보기 사유 최대 길이 | 500자 |
| 시크릿 값 최대 크기 | 65536바이트 |
| 감사 검색 한 페이지 최대 | 200행 |
| 개요 「최근 24시간」 창 | 24시간 |
| 감사 분포 막대 최대 | 200개 |
| 감사 분포 최소 구간 | 60초 |
| 감사 쿼리 시간 제한 (`WMAH_VAULT_ADMIN_AUDIT_STATEMENT_TIMEOUT_MS`) | 15000ms — 감사 SQL 문장 하나마다 건다(2026-12-08 결정, dev 에서 재지 않은 값). 요청 하나의 최악은 개요 약 50초(문장 3개 × 15초 + 연결 5초), 분포 약 35초, 검색 약 20초다. ingress nginx 의 기본 60초(wmah-infra 는 따로 정하지 않음) 안이다. 올릴 때는 그 시간 제한을 함께 본다. 넘으면 `503 audit_query_timeout`(5절) |

## 1. 접속

### 공개 포트와 터널

앱은 `127.0.0.1` 에만 바인드한다. 바꾸는 설정은 없다(`admin/config.py` `BIND_HOST`). 들어오는 길은 둘이고,
둘 다 루프백으로 도착한다(kv#80).

| 길 | 주소 | 비고 |
|---|---|---|
| 공개 포트 (주) | `https://<TLS_DOMAIN>:28007/vault-admin/` | wmah-infra ingress nginx 가 TLS 를 종단하고 `127.0.0.1:18443` 으로 넘긴다. `Host` 는 그 루프백 값으로 재작성한다(ops-console 과 같은 모양). 이 배포는 `WMAH_VAULT_ADMIN_COOKIE_SECURE=1` 이어야 한다 |
| SSH 터널 (대체) | `http://localhost:18443/vault-admin/` | nginx·인증서·방화벽 쪽이 막혀도 쓸 수 있다. 명령은 아래 |

```bash
ssh -L 18443:127.0.0.1:18443 <dev-server>
# 브라우저: http://localhost:18443/vault-admin/
```

- 공개 포트를 `:28001` 하위 경로로 두지 않은 이유: origin 은 scheme·host·**port** 다. `:28001` 아래에 두면
  ops-console(`/`)·Grafana(`/grafana/`)와 같은 origin 이 된다. 그러면 그쪽의 XSS 가
  `GET /vault-admin/auth/session` 응답에서 `csrf` 를 읽고 평문 보기·쓰기까지 갈 수 있다. 쿠키의 `Path` 로는
  막지 못한다. 경로 스코핑은 보안 경계가 아니다(RFC 6265 §4.1.2.4).
- IP 허용목록도 로그인 실패 한도도 없다(kv#86). 방어선은 비밀번호(scrypt)와 CSRF 다(8절).
- **공개 포트에서는 ingress nginx 가 로그인을 초당 1건만 넘긴다**(burst 5, wmah-infra#352). 모두를 합친
  속도 제한이다. 실패를 세지 않으니 아무도 잠그지 않는다. 누가 로그인을 쉬지 않고 보내면 공개 포트로는 사실상
  들어가지 못한다. 그때는 nginx 가 앱과 같은 모양(`503` · `{"error":"busy", …}` · `Retry-After: 1`)으로 거부하고,
  UI 는 「로그인 확인이 몰려 있습니다」를 띄운다. **그러면 터널로 들어간다.** 터널은 nginx 를 거치지 않고 앱에 바로 닿는다(위 표). 홍수 중 두 길의 실측은 8절에 있다.
- **`Secure` 를 켠 배포에 터널로 들어갈 때는 Chrome 이나 Firefox 를 쓴다.** 터널도 같은 프로세스라 쿠키에
  `Secure` 가 붙는다. 평문 `http://localhost`·`http://127.0.0.1` 에서 Chromium 153·Firefox 155 는 그 쿠키를
  간직하고, WebKit 26.6(Safari 엔진)은 버린다(kv#80 실측). WebKit 에서는 로그인이 200 으로 끝나지만 다음
  요청이 `401 unauthenticated` 다. 기본값이 꺼짐인 이유가 이것이다.
- 앞의 `18443`(내 PC 쪽 포트)은 이미 쓰고 있으면 다른 값으로 바꿔도 된다. 앱은 `Host` 의 hostname 만 보고
  포트는 보지 않는다(`admin/app.py` `_HostAllowlist`). 뒤의 `18443` 은 서버의 앱 포트다.
- 주소창의 hostname 은 `localhost`, `127.0.0.1`, `[::1]` 중 하나여야 한다. hosts 파일 별칭 같은 다른 이름은
  `400 host_not_allowed` 로 거부된다(DNS rebinding 방어, `admin/config.py` `ALLOWED_HOSTNAMES`, 실측).
  공개 포트는 nginx 가 `Host` 를 루프백 값으로 바꿔 보내므로 이 규칙을 통과한다.
- 앱의 리다이렉트(예: `/vault-admin` → `/vault-admin/`)는 `Location` 에 경로만 담는다(`admin/app.py`
  `_RelativeLocation`). 그래서 브라우저는 자기가 쓴 주소로 돌아간다. 공개 포트면 공개 주소, 터널이면 터널
  주소다. kv#80 실측: 전에는 `http://127.0.0.1:<포트>/vault-admin/` 였다. nginx 의 `proxy_redirect` 기본값이
  이를 고쳐 주는 것은 `proxy_pass` 가 보낸 `Host` 와 같은 주소를 가리킬 때뿐이었다.
- 개요 화면의 경고 「마스터 키 없음」은 이 배포가 키 없이 떠 있다는 뜻이다. 조회는 되지만 쓰기·활성
  전환·끄기·평문 보기는 `503 master_key_disabled` 다. opt-in 은 했는데 키를 못 읽으면 `503 master_key_unavailable`
  이고, 키 소스(#342 배포 문서)를 점검한다(`admin/app.py` `_request_master_key`).
- 오류 알림의 「저장소」는 vault 의 Redis 다. 오류 코드는 Redis 이름 그대로라, 「저장소에 연결할 수 없습니다」는
  `503 redis_unavailable`, 「저장소 권한 거부」는 `403 redis_permission_denied` 다(`admin-ui/src/lib/api.ts`
  `describeApiError`).

### 로그인과 세션

- 운영자 이름과 비밀번호로 로그인한다. 로그인은 `Content-Type: application/json` 만 받는다. 다른 형식은
  비밀번호를 보기도 전에 `415 unsupported_media_type` 다. 그래서 다른 사이트의 페이지가 운영자의 브라우저로
  비밀번호를 대신 시도하지 못한다. UI 가 알아서 맞춘다(실측).
- **로그인 실패를 잠그지 않는다**(kv#86, 2026-10-10 사용자 결정). 틀린 비밀번호를 몇 번 보냈든 맞는
  비밀번호는 `200` 이고 `429` 는 나오지 않는다. 앱에는 모든 요청이 `127.0.0.1` 에서 오고, 앞단 호스트는 모든
  클라이언트를 한 주소(`10.0.0.1`)로 SNAT 한다. 그래서 계정별이든 전체든 IP 기준이든, 어떤 실패 한도도
  인터넷의 누구나 채워 운영자를 잠글 수 있는 버킷이 된다.
- **운영자 ID 를 아는 누구나 그 비밀번호를 추측할 수 있다**(8절). 공개 포트로는 nginx 가 로그인을 초당
  1건만 넘기므로 초당 약 1회다(wmah-infra#352). 앱에 직접 닿는 쪽(터널, 이 호스트의 로컬 계정)에서는 속도의
  상한이 scrypt 비용이다. 앱은 발급값(N=16384, r=8, p=1)보다 약한 매개변수의 목록으로는 기동을 거부한다(kv#85). 그래서 동시 검증
  4(`MAX_INFLIGHT_VERIFY`)에서 조용한 4-CPU 호스트 기준 초당 약 80회가 상한이다(kv#86 실측: 부하 6 에서
  HTTP 로 초당 60회). 그러니 **비밀번호의 강도가 유일한 방어다** — 무작위로, 최소 길이보다 길게 만든다(2절).
- 없는 ID 도 있는 ID 와 똑같이 답한다. 상태·본문이 같고, scrypt 검증도 운영자 목록과 같은 매개변수의 더미
  자격으로 돈다(`admin/auth.py` `verify_password`·`dummy_operator`). 그래서 추측으로 ID 가 있는지 알아낼 수 없다.
- 실패는 저널의 `vault_admin_login_failure` 로 남는다. 탐지에 쓴다. 보낸 쪽의 주소는 이 호스트의 어느 로그에도
  없다(6절 「저널에서 볼 이벤트」).
- 세션 수명은 `WMAH_VAULT_ADMIN_SESSION_TTL_SECONDS` 다(기본값은 0절 표). 만료되면 API 가 `401 unauthenticated` 를
  내고 UI 는 「세션이 만료되었거나 거부되었습니다. 다시 로그인하세요.」를 띄운다.
- **로그아웃은 세션을 회수하지 않는다.** 세션은 서버 상태가 아니라 서명된 토큰이다. 로그아웃은 브라우저
  쿠키만 지우고, 복사해 둔 토큰은 만료까지 계속 통한다(실측: 로그아웃 후 같은 토큰으로
  `GET /vault-admin/auth/session` → 200).
- **앱 재시작도 세션을 끊지 않는다.** 세션 키와 운영자 목록이 그대로면 재시작 전 토큰이 그대로 통한다(실측).
- 세션을 일찍 끝내는 방법은 둘뿐이고, 둘 다 재시작해야 적용된다(`admin/app.py` `_SessionGate`).

| 끝낼 범위 | 방법 | 실측 |
|---|---|---|
| 한 운영자 | `WMAH_VAULT_ADMIN_OPERATORS` 에서 그 운영자를 빼고(2절) 재시작 | 뺀 운영자의 토큰 401, 남은 운영자 200, 저널 `vault_admin_session_operator_removed` |
| 전원 | `WMAH_VAULT_ADMIN_SESSION_KEY` 를 바꾸고(6절) 재시작 | 이전 토큰 전부 401 |

- 작업이 끝나면 로그아웃한다. 세션은 회수되지 않지만 브라우저에서 쿠키가 지워진다. 이 쿠키는 포트로
  격리되지 않아서 같은 PC 의 다른 `localhost` 앱이 `/vault-admin/` 경로를 서빙하면 그 앱에도 전송된다
  (8절 수용 위험).

## 2. 운영자 자격

관리 앱의 운영자 목록은 ops-console 과 따로 둔다(i24). 형식은 ops-console 과 같은
`user:scrypt$N$r$p$salt$hash` 다(`admin/auth.py`). 목록은 vault 시크릿이고, 앱이 기동할 때
`WMAH_VAULT_ADMIN_OPERATORS` 로 주입된다. 그래서 **목록 변경은 재시작 후에 적용된다.** 경로는
`prod/wmah-vault-admin/WMAH_VAULT_ADMIN_OPERATORS` 다(0절 표).

목록이나 세션 키를 바꾸는 절차는 하나다. **새 버전 쓰기 → 활성화 → 유닛 재시작.** 재시작하면 목록에서 뺀
운영자가(목록 변경), 또는 전원이(세션 키 변경) 로그아웃된다.

### 잠금이 없는 버전(kv#86)으로 올리기 전

**이 버전으로 올리기 전에, 무작위로 만들지 않은 기존 운영자 비밀번호는 다시 발급한다.** 그 비밀번호는 한
계정에 15분에 5번(하루 480번)만 추측할 수 있던 때 정했다. 이 버전부터는 실패를 잠그지 않아서, 이름을 아는
사람의 추측을 하루 수백만 번(초당 수십 번, 1절) 받는다. 앱은 비밀번호의 강도를 볼 수 없다(최소 길이만 본다).
그래서 이 확인은 배포하는 사람이 한다. 다시 발급하는 절차는 아래 「발급」과 「목록 바꾸기」다.

### 발급

**관리 앱 env 의 python 으로** 실행한다. 이 도구는 `admin` extra 의 psycopg 를 import 한다. 러너 env(`wmah-kv`)
에서는 `ModuleNotFoundError: No module named 'psycopg'` 로 끝난다(실측).

```bash
{ wmah_read_secret PW 'operator password: ' &&     # 비밀번호 입력 — 화면에 나오지 않는다
  printf '%s' "$PW" | <admin-env>/bin/python -m wm_runtime_vault.admin.credential <operator>
  unset PW
  # 출력 한 줄: <operator>:scrypt$16384$8$1$<salt>$<hash>
}
```

- 비밀번호는 stdin 으로만 받는다. 인자로 넘기면 셸 히스토리와 `/proc/<pid>/cmdline` 에 남기 때문이다
  (`admin/credential.py`). `wmah_read_secret`(안에서 `read -rsp`)과 `printf` 는 bash 함수·내장이라 argv 에
  비밀번호가 실리지 않는다.
- **비밀번호는 `wmah_read_secret` 으로 읽는다.** 정의와 이유는 `wmah-infra/docs/operations/secret-loading.md`
  §0-1 이다 — 셸마다 한 번 그 정의를 붙여넣는다(정의가 없으면 `command not found` 로 끝나고 아무것도 하지
  않는다). 서버의 bash 4.4 셸(`enable-bracketed-paste off`)에 `read -rs` 블록을 통째로 붙여넣으면 `read` 가
  키보드 대신 **블록의 나머지 줄**을 비밀번호로 읽는다(wmah-infra#351 실측). 이 함수는 그때 값을 받지 않고
  멈춘다. 위 블록은 통째로 한 명령이라 블록 하나를 통째로 붙여넣으면 된다.
- 운영자 이름은 `[A-Za-z0-9._-]+` 만 된다. 아니면 rc 2. 비밀번호가 최소 길이(0절 표)보다 짧으면 rc 1 이다(실측).
- **비밀번호는 무작위로, 최소 길이보다 길게 만든다.** 로그인 실패 한도가 없어서, 이름을 아는 사람은 비밀번호를
  앱에 직접 닿으면 초당 약 80회, 공개 포트로도 초당 약 1회 추측할 수 있다(1절, 8절, kv#86, wmah-infra#352). 예를 들어 `python3 -c 'import secrets; print(secrets.token_urlsafe(24))'`
  는 32자를 만든다.
- 목록의 모든 항목은 같은 scrypt 매개변수(N·r·p·해시 길이)여야 한다. 이 도구로 발급하면 언제나 같다. 섞이면
  앱이 기동을 거부한다. 없는 ID 는 1번 항목의 매개변수로 만든 더미로 검증하므로, 다른 매개변수의 항목은 응답
  시간으로 구별되기 때문이다(`admin/auth.py` `parse_operators`, kv#80 1R). 발급값(N=16384, r=8, p=1)보다
  약한 항목도 기동을 거부한다. 실패 한도가 없으니(kv#86) scrypt 비용이 추측 속도의 상한이기 때문이다(kv#85).
- 출력은 해시다. 비밀번호 자체는 어디에도 저장되지 않는다. 비밀번호를 잊으면 새 항목을 발급해 바꾼다.

### 목록 바꾸기 (추가·삭제·비밀번호 교체)

1. 시크릿 화면에서 운영자 목록 시크릿의 **평문 보기**로 현재 값을 읽는다. 버전 표의 활성 버전 행에서 「평문 보기」를
   누르면 그 행 아래가 펼쳐지고, 거기서 사유를 넣는다. 사유는 예를 들어 `운영자 추가 <티켓>` 으로 쓴다. 값은
   `REVEAL_AUTO_HIDE_SECONDS`(`admin-ui/src/lib/constants.ts`)가 지나거나 행을 닫으면(Esc·「닫기」) 화면에서
   사라진다. 이 보기도 감사 1건이고 무기한 남는다(5절).
2. 목록을 고친다. 항목은 `;` 나 줄바꿈으로 잇는다. 항목을 빼면 그 운영자가, 항목을 바꾸면 그 비밀번호가 바뀐다.
3. **재시작 전 확인** (아래)을 먼저 하고, 「새 버전 쓰기」로 저장한다. 「바로 활성화」는 끈다. 경로가
   `*/wmah-vault-admin/*` 라서 저장하면 화면이 「재시작 후 적용」과 「관리 앱을 재시작해야 반영됩니다.」를 띄우고,
   응답에는 `restart_required: true` 가 실린다(실측).
4. 버전 표에서 새 버전 행의 「활성화」를 누른다. 확인 창에서 「<버전> 활성화」를 누르기 전에, 거기 나온
   **현재 버전 이름을 적어 둔다.** 복구할 때 이 버전으로 되돌린다.
5. 재시작하고, 저널에 `refusing to start` 가 없는지 본다. 남은 운영자로 로그인해 본다.

### 재시작 전 확인

자기 시크릿 세 개(0절 표)를 UI 로 바꿀 수 있게 한 것은 수용한 결정이다(i40). 그 대가로 잘못된 값 하나가
재시작 한 번에 앱을 막거나 엉뚱한 곳에 붙인다. 앱이 막히면 UI 가 사라지고, 복구는 호스트의 CLI 로만 할 수 있다.
**운영자 목록과 Redis URL 은 재시작 전에 반드시 확인한다.**

운영자 목록 (`prod/wmah-vault-admin/WMAH_VAULT_ADMIN_OPERATORS`):

- [ ] 목록에 **내가 다시 로그인할 항목**이 있다.
- [ ] (kv#86 이전 버전에서 올릴 때) 무작위로 만들지 않은 비밀번호가 목록에 남아 있지 않다(위 「잠금이 없는 버전(kv#86)으로
  올리기 전」).
- [ ] 목록이 읽힌다. 항목 하나라도 못 읽으면 앱은 기동을 거부한다. 일부만 건너뛰고 뜨지 않는다
  (`admin/auth.py` `parse_operators`). 아래 명령은 기동 시 검사(`admin/config.py` `_operators`)와 같은 두
  함수를 부른다. `auth.py` 는 표준 라이브러리만 쓰므로 러너 env 에서도 돈다(실측).

  ```bash
  <admin-env>/bin/python -c '
  import sys
  from wm_runtime_vault.admin.auth import parse_operators, probe_operator
  ops = parse_operators(sys.stdin.read())
  for n, op in enumerate(ops, 1):
      probe_operator(op, position=n)
  print(len(ops), "entries:", " ".join(op.user for op in ops))
  '
  # 고친 목록을 붙여 넣고 Ctrl-D. 실측: 정상 → "2 entries: alice bob";
  # 깨진 항목 → "operator entry #3 has an unreadable credential";
  # 잘린 해시·짧은 솔트 → "operator entry #3 has a hash shorter than 32 bytes" (솔트는 16 bytes);
  # 같은 이름 두 번 → "operator entry #3 repeats an earlier name …"
  # 매개변수가 다른 항목 → "operator entry #3 uses scrypt parameters (N, r, p or hash length) other than entry #1's …"
  # 발급값보다 약한 항목 → "operator entry #2 uses scrypt parameters below the issued N=16384, r=8, p=1 …"
  ```
Redis URL (`prod/wmah-vault-admin/WM_RUNTIME_VAULT_REDIS_URL`):

- [ ] 후보는 **공백**으로 이었다. 쉼표로 이은 값은 앱이 기동을 거부한다(rc 2, kv#76). 메시지는
  `refusing to start: WM_RUNTIME_VAULT_REDIS_URL candidate #1 is not a well-formed redis:// URL …` 이고 값은
  찍지 않는다. kv#76 이전에는 기동도 master 확인도 통과한 뒤 첫 호스트의 DB 0 에 붙었다. 감사 이벤트는 sink 가
  안 읽는 DB 0 스트림에 쌓였다. 쉼표 형식인 `prod/wmah-data/VAULT_SINK_REDIS_CANDIDATES` 를 그대로 복사해 쓰면
  안 되는 이유다. 비밀번호 속 쉼표는 그대로 통과한다.
- [ ] 그 계정이 `ROLE` 을 쓸 수 있다. 못 쓰면 Redis 를 거치는 경로가 전부 503 이다(8절).
- [ ] 아래 명령은 앱과 같은 파서(redis-py `from_url`)와 같은 master 확인(`admin/redis_access.py`
  `VaultRedis`)을 쓴다. 후보마다 호스트·포트·DB 를 찍고, `ROLE` 로 master 를 확인한다. 감사 이벤트는 남기지
  않는다. 후보 수나 DB 번호가 기대(README 「What the Redis ACLs do and do not constrain」 의 할당 DB)와 다르거나
  rc 가 0 이 아니면 활성화하지 않는다.

  ```bash
  {   # 블록 전체가 한 명령 — 숨김 입력 뒤에 붙여넣은 줄이 대기열에 남지 않는다(wmah_read_secret 은 위 「발급」)
  wmah_read_secret WM_RUNTIME_VAULT_REDIS_URL 'new Redis URL: ' && export WM_RUNTIME_VAULT_REDIS_URL &&   # 새 값 — 비밀번호 포함, 화면·argv 에 안 남김
  <admin-env>/bin/python -c '
  import asyncio, redis
  from wm_runtime_vault.redis_client import redis_urls_from_env
  from wm_runtime_vault.admin.redis_access import VaultRedis
  urls = redis_urls_from_env() or []
  for n, url in enumerate(urls, 1):
      kw = redis.from_url(url).connection_pool.connection_kwargs
      print(n, kw.get("host") or kw.get("path"), kw.get("port"), "db", kw.get("db"))
  async def confirm():
      vault = VaultRedis(tuple(urls))
      try:
          await vault.master_client()
      finally:
          await vault.aclose()
  asyncio.run(confirm())
  print("master confirmed")
  '
  unset WM_RUNTIME_VAULT_REDIS_URL
  # 실측: 공백으로 이은 두 후보 → "1 <host> <port> db 13", "2 … db 13", "master confirmed", rc 0
  #       쉼표로 이은 값   → RuntimeVaultRedisUrlError "… candidate #1 is not a well-formed redis:// URL …", rc 1
  #                          (kv#76 이전: 후보 1개, "db None", "master confirmed", rc 0)
  #       DB 번호 없는 후보 → 거부되지 않고 "db None" 으로 찍힌다. 공용 파서는 db 를 요구하지 않으니 여기서 본다
  #       ROLE 없는 계정   → RuntimeVaultRedisMasterError, rc 1
  }
  ```

세션 키 (`prod/wmah-vault-admin/WMAH_VAULT_ADMIN_SESSION_KEY`):

- [ ] 최소 길이(0절 표) 이상이다. 짧으면 앱은 기동을 거부한다.

공통:

- [ ] 개요의 「자기 시크릿 쓰기」에 **내가 하지 않은** 쓰기·활성 전환이 없다. 재시작은 그때까지 활성화된
  자기 시크릿을 전부 적용한다. 거기에는 탈취된 세션이 넣어 둔 값도 포함된다(6절).

### 앱이 기동을 거부할 때 (UI 없이 복구)

러너 env 의 `wmah-secret` 으로 문제의 자기 시크릿을 직전 버전으로 다시 활성화한 뒤
재시작한다. Redis URL 이 엉뚱한 곳을 가리켜도 같은 방법으로 되돌린다. Redis 후보는
`WM_RUNTIME_VAULT_REDIS_URL` 로 넘긴다. 키 소스 플래그는 그 호스트의 관례를 따른다. 현재 wmah-infra 유닛
템플릿은 `--dev-key` 다.

```bash
# <own-secret-path> 예: prod/wmah-vault-admin/WMAH_VAULT_ADMIN_OPERATORS
wmah-secret --redis-key-prefix wmah inspect <own-secret-path>      # 키 없이 버전·활성 상태 확인
wmah-secret --dev-key --redis-key-prefix wmah --actor <operator> \
  activate <own-secret-path> --version <적어 둔 이전 버전>
systemctl --user restart wmah-vault-admin.service
```

실측: CLI 활성 전환도 `secret_activate` 와 `prior_active_version` 을 남긴다. CLI 이벤트에는 provenance 가 없다.
쓰기·전환·끄기·삭제의 actor 는 `--actor` 값이고, 주지 않으면 Redis `ACL WHOAMI` 사용자다(`cli_admin.py`
`_resolve_actor`, 실측 `actor default`). 운영자 이름을 남기려면 `--actor` 를 준다.

## 3. 회전

회전은 **새 버전 쓰기 → 활성 전환 → 소비자 재기동·검증 → 이전 버전 유지** 순서다(i27). UI 에는 삭제가 없다(i23).

1. **새 버전 쓰기.** 메뉴의 「새 시크릿」 또는 시크릿 화면의 「새 버전 쓰기」. 버전 이름은 앱이
   `rv_<UTC 시각>` 으로 붙인다(`store.py` `canonical_runtime_vault_version`). 「바로 활성화」를 끄면 버전만
   저장되고 활성 버전은 그대로다. 감사에는 `secret_write` 가 남는다. 값은 비어 있으면 안 되고 UTF-8 텍스트로
   최대 크기(0절 표)까지다(`400 value_required`, `413 value_too_large`).
   - **그래도 두 단계로 하라.** 「바로 활성화」로 한 번에 해도 그때 남는 `secret_activate` 에
     `prior_active_version`(이 쓰기가 대체한 버전)이 남는다. 쓰기 Lua 가 활성 포인터를 읽고 바꾸는 일을 한 번에
     하므로 동시 전환이 있어도 그렇다(`store.py` `WRITE_VERSION_LUA`, kv#77,
     `tests/integration/test_real_redis_write_activate.py`). 두 단계를 권하는 까닭은 이제 확인 창이다. 「바로
     활성화」에는 2단계의 확인 창(현재 → 대상)이 없어서, 바꾸기 전에 현재 버전(롤백 대상)을 보고 적어 둘 수 없다
     (`admin-ui/src/views/write.tsx`). kv#77 이전 코드가 남긴 행에는 이 필드가 여전히 없다(4절 2단계).
2. **활성 전환.** 버전 표에서 새 버전 행의 「활성화」 → 확인 창(현재 → 대상, 그리고 3단계의 적용 시점)
   → 「<버전> 활성화」. 확인 창은 「취소」에 포커스를 두고 열린다. 감사의
   `secret_activate` 에 `prior_active_version`(이 전환이 대체한 버전)이
   남는다. 확인 창의 현재 버전을 적어 둔다. 그 버전이 롤백 대상이다.
3. **소비자 재기동·검증.** 소비자는 기동할 때만 `wmah-secret-run` 이 manifest 를 풀어 **활성 버전**을 주입받는다
   (README 「Manifest format」). 그래서 전환만으로는 아무것도 바뀌지 않는다.
   - 상주 서비스는 각자의 wmah-infra 배포 문서대로 재기동한다.
   - Prefect 배치는 매 실행이 `wmah-secret-run` 을 거친다(`wmah-infra/prefect/prefect.yaml.template` 의
     `secret_run_bin`·`manifest_path`). 다음 실행부터 새 버전을 쓴다.
   - manifest 에서 `version:` 또는 `selector:` 로 고정한 바인딩은 활성 전환을 따르지 않는다.
     그 manifest 를 고쳐야 한다.
   - 검증: `wmah-secret --dev-key --redis-key-prefix wmah env check <manifest> --env <env>` 로 필수 바인딩이
     풀리는지 보고(README), 소비자의 정상 동작을 확인한다. 감사에서 `path=<경로>`, `action=read_access` 로
     거르면 러너의 읽기(`operation=read`, provenance `gateway_bootstrap`/`batch_bootstrap`)의 버전 열에 새
     버전이 보여야 한다(`store.py` `read_version`).
4. **이전 버전 유지.** 소비자 검증이 끝나고, 공급자 쪽에서 이전 자격을 폐기할 때까지 이전 버전을 그대로
   둔다. 그 버전이 롤백 대상이다. CLI `delete` 는 버전 하나가 아니라 **경로 전체(모든 버전)** 를 지운다
   (`store.py` `DELETE_SECRET_LUA`). 회전 절차에는 넣지 않는다.

자기 시크릿(`*/wmah-vault-admin/*`)의 회전은 2절 절차를 따른다. 소비자가 관리 앱 자신이라서 「재기동」이
2절의 재시작이다.

`prod/wmah-data/DATABASE_URL` 은 관리 앱도 쓰지만 자기 시크릿이 아니다(0절 표). 이 시크릿을 회전하면
ops-console·감사 sink 와 함께 관리 앱도 소비자다. 관리 앱은 DSN 을 기동할 때만 읽으므로(`admin/config.py`
`load_config`) 유닛을 재시작해야 한다. UI 는 이 경로에 「재시작 후 적용」을 띄우지 않는다. `restart_required` 는
서비스 세그먼트가 `wmah-vault-admin` 일 때만 참이기 때문이다(`admin/app.py` `write_secret`·`activate`).

## 4. 롤백

롤백은 이전 버전을 다시 활성화하는 것이다(i27). 새 것을 쓰지 않는다.

1. **대상 찾기.** 잘못된 버전을 들인 `secret_activate` 행의 `prior_active_version` 이 대상이다
   (`store.py` `activate_secret`, 활성 Lua 안에서 읽으므로 동시 전환에서도 그 호출이 대체한 버전이다).
   UI 감사 표에는 이 열이 없다. 같은 브라우저 주소창에 API 를 직접 연다. GET 이라 CSRF 토큰이 필요 없고
   세션 쿠키가 그대로 실린다(실측).

   ```
   http://localhost:18443/vault-admin/api/audit?path=<env>/<service>/<NAME>&action=secret_activate&limit=5
   ```

   공개 포트로 들어왔으면 주소 앞부분만 `https://<TLS_DOMAIN>:28007` 로 바꾼다. 5절의 주소도 같다.

   최신 순이다. 첫 행이 마지막 전환이고, 그 행의 `prior_active_version` 이 바로 앞의 활성 버전이다.
2. **`prior_active_version` 이 없을 때.** 원인은 둘이다. 전에 활성 버전이 없었거나, 그 행을 kv#77 이전 코드가
   「바로 활성화」 쓰기로 남겼다(`store.py` `activate_secret` / `write_secret`). 뒤의 경우에는 **바로 다음 행**(그 앞의
   `secret_activate`)의 `version` 이 이전 활성 버전이다. lifecycle 감사는 best-effort 라 행이 빠질 수 있다
   (7절). 그래서 버전 표의 「활성화 시각」으로 교차 확인한다. 활성 전환은 대상 버전에 활성화 시각을 찍고
   지우지 않는다. 따라서 현재 버전을 뺀 나머지 중 활성화 시각이 가장 늦은 버전이 직전 활성 버전이다
   (`store.py` `ACTIVATE_VERSION_LUA`). 버전 표의 상태 열이 그 버전을 「직전 활성」으로 표시한다
   (`admin-ui/src/lib/format.ts` `versionState`).
3. **실행.** 시크릿 화면 → 버전 표 → 대상 행. 활성 버전보다 먼저 만든 버전에는 「롤백」, 나중에 만든 버전에는
   「활성화」 버튼이 나온다(`admin-ui/src/lib/format.ts` `isRollback`). 동작은 같다. 확인 창(현재 → 대상)을 보고
   대상 버전 이름이 붙은 버튼(「<버전>로 롤백」 또는 「<버전> 활성화」)을 누른다.
4. **소비자 재기동·검증**은 3절 3단계와 같다.

롤백도 활성 전환이다. 그래서 그 감사 행의 `prior_active_version` 에 방금 되돌린 버전이 남고, 다시 앞으로 갈
때도 같은 절차를 쓴다(실측: v1 → v2 → v1 전환에서 마지막 행의 `prior_active_version` = v2). 자기 시크릿을
롤백하면 응답이 `restart_required: true` 다. 앱이 이미 기동을 거부한다면 2절 「UI 없이 복구」로 간다.

### 끄기와 다시 켜기

끄기는 경로의 **활성 포인터만 지운다**(kv#90). 버전·암호문·메타는 그대로 남는다. 그래서 경로는 활성화 없이
쓴 경로와 같은 상태가 된다. `env check` 는 `no_active_version` 을 보고하고, 러너는
`runtime vault secret has no active version` 으로 멈춘다(`store.py` `deactivate_secret`·`resolution_status`·
`read_latest`, `tests/integration/test_real_redis_deactivate.py`).

1. **효과가 나는 때.** 소비자는 기동할 때만 활성 버전을 받는다(3절 3단계). 그래서 이 경로를 읽는 잡은 **다음
   실행부터** 실패한다. 이미 돌고 있는 프로세스는 값을 그대로 갖고 있다. 상주 서비스는 다음 재기동에서 실패한다.
2. **끄기.** 시크릿 화면의 「끄기」 → 확인 창 → 「경로 끄기」. env 가 `prod` 인 경로는 확인 창의 입력란에 경로를
   그대로 입력해야 「경로 끄기」가 눌린다(앞뒤 공백은 무시하고 대소문자는 구분한다. `admin-ui/src/lib/constants.ts`
   `PROD_ENV`). CLI 로는 아래처럼 한다. 출력은 `path` 와 `prior_active_version` 이다.

   ```bash
   wmah-secret --dev-key --redis-key-prefix wmah --actor <operator> deactivate <env>/<service>/<NAME>
   ```

   감사에는 `secret_deactivate` 1건이 남는다. 그 행의 `prior_active_version` 이 꺼진 버전이다. 끄기 Lua 가
   포인터를 읽고 지우는 일을 한 번에 하므로, 동시에 활성 전환이 일어나도 이 호출이 실제로 지운 버전이 적힌다
   (`store.py` `DEACTIVATE_SECRET_LUA`). 접근 리뷰에서 끈 기록은 `action=secret_deactivate` 로 거른다. sink 는 이
   행을 lifecycle 로 분류해 무기한 보존한다. access 목록(`_ACCESS_EVENT_TYPES`)에 없는 타입이기 때문이다(wmah-data
   `src/vault_audit_sink.py` `parse_stream_entry`). ops-console 에는 이것을 확인할 화면이 없다. `#vault` 는
   관리 앱 안내만 그리고(wmah-ops-console#122), 현관 타일은 개수만 보이고 경로별 활성 상태는 보이지 않는다.
   꺼졌는지는 관리 앱의 「활성 버전 없음」 배지, `wmah-secret inspect`, `env check` 로 확인한다.
3. **거부.** 이미 꺼진 경로는 `409 no_active_version`, 없는 경로는 `404 not_found` 다. 둘 다 Redis 에 아무것도
   쓰지 않고 감사도 남기지 않는다. CLI 도 같은 두 경우에 실패한다. 키 없이 띄운 배포에서는 쓰기·전환과 같이
   `503 master_key_disabled` 다.
4. **관리 앱 자신의 시크릿(`*/wmah-vault-admin/*`)은 UI 로 끌 수 없다**(`403 own_secret_refused`). 그 값은 앱이
   기동할 때 읽으므로, 끄면 다음 재시작에서 앱이 기동을 거부한다. 그 뒤에는 UI 로 다시 켤 수 없다. CLI 로 끄는
   것은 막지 않는다. CLI 로 끈 뒤 앱이 기동을 거부하면 2절 「UI 없이 복구」처럼 CLI `activate` 로 다시 켠다.
   **공유 경로는 거부하지 않는다.** 거부는 서비스 세그먼트만 보고, 앱은 주입받은 DSN 이 어느 경로에서 왔는지
   모른다. 그래서 앱이 기동할 때 함께 읽는 `prod/wmah-data/DATABASE_URL`(wmah-infra
   `manifests/vault-admin.manifest.yaml` 의 `WMAH_VAULT_ADMIN_DATABASE_URL`)은 UI 로 끌 수 있다. 끄면 관리 앱과
   이 경로를 읽는 모든 소비자가 다음 기동에서 실패한다. 소비자 목록은 wmah-infra 에서
   `git grep -lF 'prod/wmah-data/DATABASE_URL' -- manifests` 로 본다(2026-10-12 기준 10개, LAG 관리 앱 포함).
   관리 앱이 멈추면 UI 로 되돌릴 수 없다. 이때도 2절 「UI 없이 복구」처럼 CLI `activate` 로 다시 켠다.
5. **다시 켜기.** 버전 표에서 켤 버전 행의 「활성화」를 누른다. 확인 창은 4절 3단계와 같고 현재 버전은
   「(없음)」이다. 끄기 전 버전으로 되돌리려면 `secret_deactivate`
   행의 `prior_active_version` 을 고른다. 4절처럼 주소창에서 본다.

   ```
   http://localhost:18443/vault-admin/api/audit?path=<env>/<service>/<NAME>&action=secret_deactivate&limit=5
   ```

   다시 켠 `secret_activate` 에는 `prior_active_version` 이 없다. 켜기 전에 활성 버전이 없었기 때문이다.
   소비자 재기동·검증은 3절 3단계와 같다.

**끄기는 원천 폐기가 아니다.** 값은 vault 에 그대로 있고 다시 켤 수 있다. 이미 그 값을 받은 프로세스나 사람이
가진 사본도 그대로 유효하다. 유출이 의심되면 원천(DB 계정, API 제공자)에서 그 자격을 폐기해야 봉쇄다(6절
「시크릿 유출이 의심될 때」). 경로를 통째로 지우는 것은 CLI `delete` 뿐이고 되돌릴 수 없다(3절 4단계). 끄기는
되돌릴 수 있는 쪽이다.

## 5. 접근 리뷰

### 어디서 보나

「감사」 화면은 PostgreSQL `vault_audit.audit_events` 투영을 최신 순으로 한 페이지씩 보여 주고, 「더 보기」로 다음
페이지를 연다(keyset 페이지, `admin/audit_pg.py`). 필터는 env, service, path, actor, action(`event_type`),
operation, result(`outcome`), since, until 이고, 러너의 정기 읽기를 빼는 스위치 「자동 읽기 숨김」(API 의
`hide_runner_reads`, 아래 문단)이 따로 있다. UI 의 「직접 지정」은 「시작 (KST)」·「끝 (KST, 미포함)」 칸에
**KST** 로 넣는다(운영자 PC 의 시간대와 무관). 시작은 포함, 끝은 제외다(`admin-ui/src/lib/api.ts`,
`admin/audit_pg.py`). 주소와 API 의 파라미터 이름은 그대로 `since`·`until` 이다.

API 로 직접 볼 때(4절처럼 주소창): `since`·`until` 에는 오프셋이 있어야 한다. `Z` 를 쓰거나 `+` 를
`%2B` 로 적는다. 그냥 `+` 를 쓰면 공백으로 풀려 422, 오프셋이 없으면 `400 invalid_time` 이다(실측).

```
http://localhost:18443/vault-admin/api/audit?action=read_access&operation=reveal&since=2026-10-01T00:00:00Z&until=2026-11-01T00:00:00Z
http://localhost:18443/vault-admin/api/audit?actor=<operator>&operation=reveal&since=2026-10-01T00:00:00%2B09:00
http://localhost:18443/vault-admin/api/audit?path=<env>/<service>/<NAME>&operation=reveal
http://localhost:18443/vault-admin/api/audit?service=wmah-vault-admin
```

러너의 정기 읽기를 빼고 보려면 `/audit` 와 `/audit/buckets` 에 `hide_runner_reads=1` 을 붙인다(#135). 기본은
`0` 이고, 그 밖의 값은 요청 검증에서 422 로 거절된다(오류 이름 `invalid_request`, 보낸 값은 돌려주지 않는다).
빠지는 행은 `event_type=read_access`·`operation=read` 이면서 provenance 가 러너(`gateway_bootstrap`/
`batch_bootstrap`, `bootstrap.py` `RUNNER_PROVENANCE_TO_PRINCIPAL_ENV`)인 것뿐이다. 거부된 러너 읽기
(`permission_denied`), CLI `get`(provenance NULL), operation 이 없는 행은 남는다. 켜면 `/audit/buckets` 응답에
창 전체에서 뺀 건수 `hidden_runner_reads` 가 붙는다(다른 조건은 같다). 값을 읽은 러너가 정상인지 비정상인지는 이
조건으로 가를 수 없다. provenance 와 그것을 확인하는 principal 값은 모두 실행하는 프로세스의 env 에서 온다. 그래서
마스터 키와 Redis 자격을 가진 호스트의 프로세스라면 어느 것이든 러너로 기록될 수 있고, 켠 동안에는 그런 값 읽기가
모두 안 보인다. 침해를 살필 때는 끄고 본다.

```
http://localhost:18443/vault-admin/api/audit?hide_runner_reads=1&since=2026-12-01T00:00:00Z
```

### 무엇을 보나

감사 화면은 처음 열 때 **최근 24시간**을 적용한다. 기간은 「1시간」·「24시간」·「7일」·「직접 지정」 중에서 고른다.
프리셋은 시작을 단위의 KST 경계(7일은 0·6·12·18시)로 내리고 끝을 올려 맞추므로 보이는 창이 프리셋보다 최대 한 단위
길다. 24시간은 정시 단위라 최대 25시간이고, 그래서 감사 화면의 24시간 건수가 개요 「최근 24시간」보다 클 수 있다.
「직접 지정」에서 「시작」을 비우면 처음부터(결과 위에 「처음」으로 표시), 「끝」을 비우면 「기간 적용」이나
*새로고침*을 누른 분(分)이 끝날 때까지다(「적용 시각 기준」으로 표시). 조건은 「필터 추가」로 넣고 칩으로 보인다.
칩을 지우면 그 조건 없이 다시 검색하고, 「초기화」는 조건을 모두 지우고 스위치를 끄고 24시간으로 돌아간다. 결과
위 적용 표시줄에 기간·시간대·조건(없으면 「조건 없음」, 아래 스위치만 켰으면 그 표시)이 늘 보이고, 결과는 그것을
모두 만족하는 이벤트다. 행의 「원본 보기」는 이벤트의 모든 필드를 펼치고, 활성 전환·끄기 행은 「이전 버전 → 새
버전」을 함께 보인다.

필터 줄의 「자동 읽기 숨김」 스위치는 열 때마다 꺼져 있다. 기간 단추처럼 누르는 즉시 다시 찾는다(「검색」을 누르지
않는다). 켜면 표와 분포가 함께 러너의 정기 값 읽기를 뺀다. 빠지는 행은 위 `hide_runner_reads` 문단과 같고, 거부된
러너 읽기와 CLI 읽기는 남는다. 적용 표시줄과 분포의 합계 줄 끝에는 「자동 읽기 N건 숨김」이 붙는다(N 은
창 전체에서 뺀 건수). 다른 조건이 없으면 적용 표시줄에는 「조건 없음」 대신 이것만 보인다. 건수를 읽는 중이거나
읽지 못했으면 「자동 읽기 숨김 켬」만 보인다. 분포를 읽지 않는 기간(「시작」이 비었거나 1분보다 짧을 때)에는
건수가 없으므로 「자동 읽기 숨김 켬 · 건수 없음 (분포를 읽지 않음)」이 보인다. 켠 동안에는 러너로 기록된 값 읽기가
정상이든 아니든 모두 안 보이니, 침해를 살필 때는 끄고 본다.

개요 점검 원장의 「권한 거부」·「복호화 실패」·「읽기 접근」 행은 「최근 24시간」 숫자가 링크다. 누르면 감사가
그 칸이 센 창(집계 시각 기준 24시간, 개요의 `audit_window` 를 그대로)을 「직접 지정」으로, 그 행의 `action`
조건과 함께 연다(`#/audit?since=…&until=…&action=…`). 주소는 감사를 어떻게 열었는지만 기록한다. 거기서
기간·조건·「자동 읽기 숨김」을 바꾸면 주소는 그대로 두고 그 자리에서 다시 찾으므로, 브라우저 새로고침이나 뒤로
가기는 링크의 창으로 돌아가고 메뉴의 「감사」는 기본 24시간으로 연다. 어느 쪽으로 열든 스위치는 꺼져 있다. 그 뒤
sink 가 복제한 행은 검색에만 더해질 수 있다. 다른 원장 행은 감사 검색에 같은 조건이 없어 링크가 없다.

| 질문 | 필터 |
|---|---|
| 기간 중 평문 보기 전부 | `action=read_access` + `operation=reveal` + 기간 |
| 한 운영자가 한 일 | `actor=<operator>` (+ `operation=reveal`) |
| 한 시크릿을 누가 봤나 | `path=<경로>` + `operation=reveal` |
| 바뀐 것 | `action=secret_write` / `action=secret_activate` |
| 관리 앱 자기 시크릿 변경 | `service=wmah-vault-admin` 또는 개요 「자기 시크릿 쓰기」 |
| 이상 신호 | `action=permission_denied`, `action=decrypt_failure`, 개요 점검 원장 「권한 거부」·「복호화 실패」 행 |

결과 위 「시간대별 분포」는 표와 **같은 기간·조건**의 건수를 막대로 센다(PostgreSQL 만 읽는다:
`GET /vault-admin/api/audit/buckets`, `admin/audit_pg.py` `_AUDIT_BUCKETS_SQL`). 막대 합계는 표가 「더 보기」로
끝까지 보이는 행 수와 같다. 실패(`permission_denied`·`decrypt_failure`)는 빨강에 빗금으로 따로 쌓는다. 막대 아래에는
띠가 둘 있다. 위 띠는 변경이 있는 구간마다 개요 「읽기와 변경」과 같은 변경 표시를, 아래 띠는 실패가 있는 구간마다
빨간 빗금 표시를 하나씩 그린다. 이 표시는 막대 높이와 상관없이 보인다. 범례는 「성공」·「실패 (빗금)」·「변경」이다.
막대를 누르면 그 구간이 「직접 지정」으로 적용돼 표와 막대가 그 구간만 다시 읽는다. 「표로 보기」는 같은 숫자를 표로
연다. 변경 건수는 이 표의 「변경」 열과 막대의 접근성 이름에도 나온다. 「시작」이 비어 있거나 기간이 1분보다 짧으면
막대를 그리지 않고 「분포 없음 (시작 없음 또는 60초 미만)」을 보인다(요청도 보내지 않는다). API 로 직접 부를
때는 since·until·`bucket_seconds` 가 모두 필요하고, until 이 since 보다 늦지 않거나 `bucket_seconds` 가 기간보다
길면 `400 invalid_range`, 막대가 0절의 최대보다 많아지면 `400 too_many_buckets` 다. 기간이나 조건을 바꾸면 새
결과가 올 때까지 이전 결과가 표와 막대에 흐리게(글자는 회색, 막대와 그 아래 띠는 옅게) 남고 「새 조건으로 읽는
중」이 보인다. 그동안 건수와 「더 보기」는 숨고 막대를 눌러도 좁혀지지 않으며, 펼쳐 둔 「원본 보기」는 새 결과가
오면 접힌다.

검색·분포·개요의 감사 SQL 문장 하나가 0절의 「감사 쿼리 시간 제한」을 넘으면 PostgreSQL 이 그 문장을 취소하고
`503 audit_query_timeout` 으로 답한다. 화면에는 「감사 검색 시간 초과」와 「감사 화면에서 기간을 줄이거나 조건을
더하세요.」가 뜬다. DB 에 닿지 못한 `503 audit_database_unavailable` 과는 다르다. 같은 쿼리는 다시 보내도 같은
제한에 걸리니, 감사 화면에서 기간을 줄이거나 조건을 더해 찾는다(개요는 좁힐 수 없다). 저널에는
`vault_admin_request_refused` (`code=audit_query_timeout`)가 남는다.

평문 보기 행마다 사유를 본다. 사유가 티켓이나 사고를 가리키는지, 사고가 없던 시기에 본 것은 아닌지, 자기
시크릿을 본 행은 없는지 확인한다. 더 이상 필요 없는 운영자는 목록에서 뺀다(2절).

### 보존 — 얼마나 거슬러 볼 수 있나

| 행 | PG 보존 | 근거 |
|---|---|---|
| 평문 보기(사유가 있는 access 행) | **무기한** | i39, wmah-data#506 (V042 `reason`, prune 의 `reason IS NULL` 조건) |
| 그 밖의 access 행(list·inspect·read·거부·복호화 실패) | 90일 (`VAULT_SINK_ACCESS_RETENTION_DAYS`) | wmah-data `src/vault_audit_sink.py` |
| lifecycle 행(write·activate·deactivate·delete) | 무기한 | 같은 파일 |
| Redis 감사 스트림 | 약 30일 버퍼 (`VAULT_SINK_STREAM_RETENTION_DAYS`) | 같은 파일 |

90일보다 오래된 기간을 리뷰하면 평문 보기와 lifecycle 행만 남아 있다. 감사 화면의 기간이 그보다 앞에서
시작하면 분포 막대에 점선이 그어지고 「점선 <시각> (KST) 이전: 평문 보기·변경만 (접근 90일 보존)」이 붙는다.
점선 앞의 막대가 낮거나 비어 있는 것은 조용해서가 아니라 access 행이 지워졌기 때문이다. 90일은 wmah-data
sink 의 기본값을 UI 가 옮겨 적은 것이다(`admin-ui/src/lib/constants.ts` `ACCESS_RETENTION_DAYS`). 배포가
`VAULT_SINK_ACCESS_RETENTION_DAYS` 를 바꾸면 이 표시는 따라가지 않는다.

### 신선도 — 화면이 최신인가

감사 화면은 sink 가 1분 주기로 복제한 PG 를 읽는다(data-deploy.md §9). 화면에는 sink 의 마지막 성공 시각이
없다. sink 가 멈추면 **마지막으로 복제된 데이터가 정상처럼 보인다**(wmah-data#509). 리뷰 전에 확인한다.
감사 화면의 분포 아래, 개요 「읽기와 변경」 그래프 아래, 인벤토리 표 위(「7일 활동」 범례 옆)에 「마지막 이벤트」가
있다. 조건과 상관없이 PG 에 있는 가장 새 행의 시각이다. 이것을 **내 로그인 시각**과 견준다. 개요를 여는 것 자체가 내
actor 로 `operation=list`·`operation=inspect` 행을 만든다. 1~2분 뒤 *새로고침*을 눌러도 「마지막 이벤트」가 내
로그인보다 앞이면 sink 가 복제하지 않고 있다. 그 뒤의 빈 막대는 조용한 기간이 아니라 아직 복제되지 않은 기간이다.
진단은 data-deploy.md §9 로 간다.

### 회전 경과일 — 얼마나 오래 같은 버전을 쓰나

인벤토리의 「활성 후 경과일」은 **지금 활성 버전이 활성화된 뒤** 지난 날 수다(인벤토리를 읽은 시각 기준, 날
단위 내림). 롤백도 활성화라서 롤백하면 0일부터 다시 센다. 활성 버전이 없으면 「—」다. 머리글을 누르면 묶음마다
그 안의 경로가 오래된 것부터 → 최근 것부터 → 원래 순서로 바뀌고, 묶음은 저마다 맨 앞 경로를 따라 놓인다(활성
버전 없는 경로는 묶음 안에서 늘 맨 뒤, 그런 경로뿐인 묶음은 맨 뒤). 90일을 **넘으면**(91일부터) 막대가
경고색으로 바뀌고 「90일 넘음」 경고가 붙는다. 90일은 AWS Config `secretsmanager-secret-periodic-rotation` 규칙과
Security Hub SecretsManager.4 의 기본값이다. 표시일 뿐이다: 회전을 강제하거나 알리지 않는다. 회전 절차는 3절이다.

### 개요 「읽기와 변경」과 「최근 감사 이벤트」

「읽기와 변경」은 모든 경로를 합해 언제 값을 읽고 언제 바꿨는지 그린다(PostgreSQL 만 읽는다:
`GET /vault-admin/api/audit/buckets` 의 `reads`·`changes`). 무엇을 읽기와 변경으로 세는지는 인벤토리의 「7일
활동」과 같다(아래 절). 그래서 목록·조회·평문 보기까지 세는 점검 원장의 「읽기 접근」보다 작다. 읽기는 선과 그 아래
옅은 면(불투명도 10%)이고, 기간에 상관없이 같은 모양이다. 변경은 기준선 아래 눈금이다(몇 번이 아니라 있었는지만).
구간마다의 수는 마우스를 올리거나, 그래프에 포커스를 두고 ← → 를 누르거나, 「표로 보기」로 읽는다. 읽는 구간에는
세로선과 선 위의 점이 그려지고 「읽기 N · 변경 M」과 그 구간의 시각이 뜬다. 마지막 구간의 점은 늘 보인다.

기간은 「24시간」·「7일」·「직접 지정」 중에서 고르고 처음에는 「7일」이다. 창을 맞추는 규칙은 감사 화면과 같다.
기간은 **이 그래프에만** 쓴다. 점검 원장의 판정은 언제나 최근 24시간으로 내린다. 기간을 바꾸면 PostgreSQL 만
읽으므로 감사 이벤트가 생기지 않고, 한 번 본 기간으로 돌아가면 *새로고침*을 누르거나 여기서 쓰기·전환·끄기를 하기
전까지 다시 읽지 않는다. 90일보다 앞에서 시작하는 기간이면 그래프 아래에 「90일 이전 읽기 없음 · 변경은 있음」이
보인다(「보존」).

「최근 감사 이벤트」는 가장 새 이벤트 6건이다(`GET /vault-admin/api/overview` 의 `recent_events`,
`admin/audit_pg.py` `_EVENT_LISTS_SQL`). 관리 앱이 화면을 그리려고 남긴 `operation=list`·`operation=inspect` 는
뺀다(카드 설명에 「관리 앱 목록·조회 제외」). 넣으면 개요를 열 때마다 그 행들이 목록을 채운다. 관리 앱에서 한 평문
보기·쓰기·전환과 거부된 요청, CLI 의 목록·조회는 그대로 나온다. 뺀 행까지 보려면 감사 화면에서 찾는다.
`occurred_at` 이 같은 행끼리는 `stream_entry_id` 문자열의 역순으로 놓여 기록된 순서라는 보장이 없고(wmah-data
`R__comments.sql` 의 `stream_entry_id` 주석), 감사 화면도 같은 순서다.

### 인벤토리 「7일 활동」 — 어느 경로가 실제로 읽히나

인벤토리는 경로를 env/service 묶음으로 모으고, 「상태」 다음 칸 「7일 활동」에 지난 7일 동안 경로마다 몇 번
읽히고 바뀌었는지 그린다(PostgreSQL 만 읽는다: `GET /vault-admin/api/audit/path-series`, `admin/audit_pg.py`
`_AUDIT_PATH_SERIES_SQL`). 읽기는 서비스가 값을 가져간 행, 곧 `action=read_access` 이면서 `operation=read` 인
행만 센다. `operation=inspect`·`operation=list`(메타데이터 조회 — 관리 앱의 인벤토리 읽기와 `wmah-secret`
`list`·`inspect`)와 `operation=reveal`(평문 보기)은 세지 않는다. 평문 보기는 감사 화면에서 본다. 변경은
lifecycle 행 `action=secret_write`·`action=secret_activate`·`action=secret_deactivate`·`action=secret_delete` 다.

창은 개요 점검 원장의 막대와 같은 「7일」 프리셋이다. 6시간 단위로, 시작을 KST 경계(0·6·12·18시)로 내리고 끝을
올려 맞추므로 막대는 28개나 29개다. 칸은 29개 폭으로 고정이라 모든 줄에서 같은 자리가 같은 시각이다. 읽기는
기준선 위 막대, 변경은 기준선 아래 눈금이다(몇 번이 아니라 있었는지만). 막대 높이는 **수준마다 한 눈금**이다:
묶음 행은 묶음 행끼리, 경로 행은 경로 행끼리 표 전체에서 가장 많이 읽힌 칸이 꽉 찬 높이다. 한 번 읽힌 칸도
보이도록 최소 높이가 있다. 정확한 수는 막대 옆 「읽기 N · 변경 M」이고, 묶음 행의 수는 그 경로들의 합이다.

창 안에서 한 번도 읽히지 않은 경로에는 「7일 읽힘 없음」이 붙는다. 이것을 믿기 전에 표 위 「마지막 이벤트」를
본다(「신선도」). sink 가 멈췄으면 그 뒤의 읽기가 PG 에 없어서, 쓰이는 경로도 읽힘 없음으로 보인다.
읽힘 없음은 정리 후보를 찾는 단서일 뿐이다. 기동할 때만 읽는 서비스의 시크릿은 7일 넘게 읽히지 않을 수 있다.

묶음은 처음에 모두 접혀 있다. 키를 누르면 그 묶음만 열리고 닫히며, 「모두 펼치기」·「모두 접기」는 표 위에 있다.
열어 둔 묶음은 경로를 열었다가 뒤로 와도 그대로지만 이 세션의 메모리에만 있다. 로그아웃하거나 브라우저를
새로고침하면 모두 접힌 채로 돌아간다(브라우저 저장소나 주소에 남기지 않는다). 묶음의 경로 행은 그 묶음을 처음
열 때 그린다. 닫아도 그린 행은 남아 있다가, 「모두 접기」를 누르면 모두 지운다. 처음 열어도 칸 너비는 바뀌지
않는다. 보이지 않는 행 하나가 칸마다 경로 행이 가질 수 있는 가장 넓은 내용의 자리를 잡아 두기 때문이다.

7일 활동은 인벤토리와 함께 읽는다. 세션에서 처음 열 때 한 번, 그 뒤로는 *새로고침*을 누를 때와 관리 앱에서
쓰기·전환·끄기를 한 뒤 다시 열 때만 읽는다. 읽기가 실패하면 표는 그대로 두고 칸마다 「—」, 범례 위에 그 오류를
보인다. 실패한 읽기는 화면을 다시 열어도 되풀이하지 않고 ***새로고침*으로만** 다시 읽는다. API 를 직접 부를
때는 분포와 같은 규칙이다. since·until(오프셋 필수)·`bucket_seconds` 가 모두 필요하고, until 이 since 보다 늦지
않거나 `bucket_seconds` 가 기간보다 길면 `400 invalid_range`, 막대가 0절의 최대보다 많아지면
`400 too_many_buckets`, 문장이 0절의 「감사 쿼리 시간 제한」을 넘으면 `503 audit_query_timeout` 이다. 문장이
하나라 요청의 최악은 약 20초다. 응답에는 창 안에 센 이벤트가 있는 경로만 나온다.

폭: 개요·인벤토리·감사는 본문을 넓은 폭(96rem)으로, 시크릿 화면과 쓰기 화면은 기본 폭(72rem)으로 쓴다 (kv#135).
인벤토리가 넓은 폭을 쓰는 것은 이 칸 때문이다. 인벤토리 목록의 「상태」는 활성 버전의 ID 없이 「활성」만 보인다
(kv#126). 25자인 ID 가 이 칸을 넓혀 표가 1440px 창에 다 들어가지 않았기 때문이다. ID 는 경로를 눌러 여는 시크릿
화면에서 본다. 실제 데이터에서 표 전체는 창 폭 약 1440px 부터 한눈에 보인다(90일 넘은 활성 버전이 있으면 1440px
에서 조금 스크롤되고 1600px 부터 다 보인다). 1280px 에서는 표가 자기 영역 안에서 가로로 스크롤되고 페이지는 넘치지
않는다. 이때 가려진 칸이 있는 쪽 가장자리에 그늘이 져서 칸이 더 있다는 것을 알린다. 처음에는 오른쪽, 끝까지
스크롤하면 왼쪽, 그 사이에서는 양쪽이다. 키보드로는 *Tab* 으로 표 영역에 간 뒤 *←*·*→* 로 움직인다. 「7일 활동」은
「상태」 바로 뒤라 좁은 창에서도 먼저 보인다.

움직임: 묶음 하나를 열고 닫으면 그 경로 행이 150ms 동안 자라고 줄어든다. 「모두 펼치기」·「모두 접기」는 경로가
많으면 한 프레임 안에 끝낼 수 없어 움직임 없이 바로 바뀐다. 화면 전환은 짧은 교차 페이드다(나가는 화면 110ms,
들어오는 화면 150ms). 운영체제의 「동작 줄이기」(`prefers-reduced-motion`)를 켜면 이 앱의 모든 애니메이션과
전환이 꺼진다.

규모: 인벤토리에 들어갈 때는 열려 있는 묶음의 경로 행만 그리므로, 접힌 묶음의 행은 들어가는 비용에 들지
않는다(kv#116). 2026-12-23 측정 레인에서 #115 이전(e9fc5fc)과 번갈아 잰 값(글꼴이 캐시된 상태, 트리마다 10회의
중앙값)이다. 경로 300개·묶음 100개에서 개요 → 인벤토리는 #115 이전보다 57ms 빨랐고(뒤로 가기로 들어올 때도
빨랐다), 인벤토리 → 시크릿·인벤토리 → 감사·감사 → 개요는 60ms 안에서 늘었다. 지금 dev 규모(경로 25개·묶음
10개)에서는 모든 이동이 60ms 안에서 늘었다(가장 많이 늘어난 것은 감사에서 뒤로 인벤토리, +59ms). 바뀐 화면이
일을 더 하므로 컴퓨터가 바쁘면 더 늘어난다. #115 때 4코어 측정 호스트의 부하가 높을 때는 100ms 를 넘은 적이
있다. 「모두 펼치기」는 모든 묶음의 행을 한 번에 그리므로 경로가 많을수록 오래 걸린다(경로 300개에서 약 0.7초).

첫 방문: 글꼴 캐시가 빈 브라우저로 느린 회선에서 처음 들어오면 화면 전환이 글꼴을 최대 0.5초까지 기다릴 수
있다. Fast 4G·경로 25개에서 개요에서 인벤토리로 들어가는 데 #115 이전보다 약 0.3초 더 걸렸다. 회선 제한이 없는
빈 캐시에서는 약 0.1초, 글꼴이 캐시된 뒤에는 위의 100ms 안이다. 이 기다림은 예전에 글꼴이 바뀌며 화면이
깜빡이던 것을 대신한다. 이 수치는 2026-12-13 에 IBM Plex Sans KR 로 잰 것이고, 그날 받아들였다. #135 부터 앱은
Pretendard(가변 글꼴, 동적 서브셋)로 그리고, 경로·버전·키 prefix·값은 IBM Plex Mono 그대로다. 2026-12-28 에 재 보니
로그인 화면에서 개요까지 처음 열 때 받는 woff2 는 10개 237,784바이트(로그인 4개 109,152바이트 + 개요 6개
128,632바이트)로, Plex 때의 23개 327,852바이트보다 적다. 동적 서브셋이라 화면에 나온 글자에 따라 받는 파일이
달라진다. 기다림은 다시 재지 않았다.

### 「키 없는 접근」 KPI 읽기

개요 점검 원장의 「키 없는 접근 (관리 앱 제외)」 행은 `can_decrypt` 가 false 인 이벤트 중 provenance 가
`admin_ui` 가 **아닌** 것만 센다. 조건은 `IS DISTINCT FROM` 이라 provenance 가 NULL 인 CLI 이벤트가 들어간다
(`admin/audit_pg.py` `_OVERVIEW_COUNTS_SQL`). 원장의 행마다 「최근 24시간」 칸과 「전체 (접근 90일)」 칸이 있다.
판정은 최근 24시간 칸으로만 내린다: 키 없는 접근·권한 거부·복호화 실패는 0 보다 크면 「확인 필요」, 0 이면
「최근 24시간 없음」이다. 「전체」 칸은 PG 에 남은 모든 행이라 access 행은 90일까지만 들어간다(「보존」).

「최근 24시간」 칸은 모두 한 창 `[집계 시각 − 24시간, 집계 시각)` 을 센다. 집계 시각은 개요를 읽은 순간 PG 의
`now()` 를 초 단위로 내린 값이다(`GET /vault-admin/api/overview` 의 `audit_counted_at`, 창은 `audit_window`).
감사 검색의 since(포함)·until(제외)에 그 두 값을 그대로 넣으면 그 칸이 센 행만 나온다. 그 뒤 sink 가 복제한
행은 검색에만 더해진다. ops-console 의 같은 수치는 끝이 열린 `now() - interval '24 hours'` 이후 전부를
센다. 두 창은 양 끝이 1초 안쪽에서 어긋나므로, 집계한 그 초와 그 뒤에 찍힌 행만큼 더 크거나 창 시작 쪽
1초 안에 찍힌 행만큼 더 작을 수 있다(wmah-ops-console `vite.config.ts`).

| 원장 행 | 뜻 |
|---|---|
| 키 없는 접근 (관리 앱 제외) | 마스터 키 없이 누가 vault 를 읽었다 — 대개 키 없이 실행한 `wmah-secret list`/`inspect`. 0 이 아니면 누가 왜 했는지 본다 |
| 관리 앱 키 없는 조회 (별도) | 관리 앱 자신의 키 없는 인벤토리 읽기. 개요나 인벤토리를 한 번 읽으면 `list` 1건 + 경로별 `inspect` 묶음(경로 N개면 N+1건)이 생긴다. 이 묶음은 화면마다 세션에서 처음 열 때 한 번, 그 뒤로는 *새로고침*을 누를 때와 관리 앱에서 쓰기·전환·끄기를 한 뒤 그 화면을 다시 열 때만 생긴다. 시크릿 상세는 열 때마다 `inspect` 1건이다(`admin/app.py` `_inventory`·`secret_detail`, kv#73). 정상 소음이다(판정 「정상 소음」). 그 사이 다른 운영자나 CLI 가 바꾼 것은 목록에 새로고침 전까지 보이지 않는다 |
| 키 여부 미기록 | `can_decrypt` 가 기록되지 않은(NULL) 이벤트. 키 없는 접근으로 세지 않는다 |

실측: 관리 앱 화면만 열었을 때 `keyless_24h=0`·`keyless_admin_ui_24h=3`, 키 없이 `wmah-secret list` 를 한 번
돌린 뒤 `keyless_24h=1`. ops-console 의 키 없는 접근 타일도 `admin_ui` 를 뺀다. wmah-ops-console `bf25bb6`(#122)
의 `vite.config.ts` 가 `provenance is distinct from 'admin_ui'` 로 세고, 2026-10-10 부터 dev 서버에서 돈다.
라이브 타일이 관리 앱 사용에 WARN 을 내지 않는지는 아직 관찰하지 않았다(미결 항목).

## 6. 사고 대응 기초

순서가 중요하다. **증거 보존 → 봉쇄 → 이력 검토 → 보존 확인.**

### 0단계 — 감사 증거부터 보존한다

`vault_audit` 의 실제 복원 지점은 **별도 `pg_dump -n vault_audit`** 이다. 스키마 컷오버 게이트의 덤프는 `dev`
스키마만 담는다(V042 dev 적용 창, 2026-10-05 실측). 관리 앱이나 호스트가 의심되면 다른 조치보다 먼저 덤프를
뜬다. 공유 `wm_user` 가 `vault_audit` 소유자라, 탈취된 앱은 감사 행을 지울 수 있다(i38, 8절).
접속 정보는 argv 가 아니라 env 나 서비스 파일로 넘긴다.

```bash
pg_dump -Fc -n vault_audit -f vault_audit-<UTC시각>.dump
```

### 시크릿 유출이 의심될 때

1. 그 시크릿을 회전한다(3절). 공급자 쪽 이전 자격 폐기까지 끝내야 봉쇄다.
2. 그 시크릿을 누가 봤는지 본다. `path=<경로>` + `operation=reveal` 은 관리 앱 평문 보기다(누가·언제·사유).
   `path=<경로>` + `action=read_access` 에는 러너 읽기(provenance `gateway_bootstrap`/`batch_bootstrap`)와 CLI
   `get`(provenance 도 actor 도 없음)이 함께 나온다. CLI `get` 행은 누가 했는지 말하지 않는다. 시각으로
   호스트 접근 기록과 맞춰 본다.
3. 같은 기간의 `permission_denied`·`decrypt_failure` 를 본다.

### 운영자 계정이나 그 PC 가 의심될 때

1. 그 운영자의 행적을 본다: `actor=<operator>` + 의심 시점 이후. 평문 보기, 쓰기, 활성 전환을 보고, 특히
   `service=wmah-vault-admin` 을 본다. 탈취된 세션은 운영자 목록에 항목을 넣어 둘 수 있다(i40). 그 값은
   **다음 재시작에** 적용되므로, 재시작하기 전에 자기 시크릿의 활성 버전이 의도한 값인지 먼저 확인한다
   (2절 「재시작 전 확인」).
2. 그 운영자를 목록에서 빼고 재시작한다(2절). 그 운영자의 세션은 그때부터 401 이다.
3. 누구의 세션이 새었는지 모르면 세션 키를 바꾸고 재시작한다. 전원이 다시 로그인한다. 새 키는 최소
   길이(0절 표) 이상이어야 한다. 예를 들어 아래 명령은 64자를 만든다(실측). 그 값을 `prod/wmah-vault-admin/WMAH_VAULT_ADMIN_SESSION_KEY` 의 새 버전으로 쓰고,
   활성화하고, 유닛을 재시작한다.

   ```bash
   python3 -c 'import secrets; print(secrets.token_urlsafe(48))'
   ```

### 관리 앱이나 호스트가 의심될 때

1. 0단계 덤프를 뜬다.
2. 앱을 멈춘다: `systemctl --user stop wmah-vault-admin.service`.
3. 마스터 키 파일은 같은 uid 의 어떤 프로세스든 읽을 수 있다(i21, 8절). 서비스 계정이 탈취됐다면 vault 의 모든
   시크릿을 노출된 것으로 보고 전부 회전 대상으로 잡는다. 마스터 키 자체를 바꾸고 재암호화하는 절차는 이
   레포에 없다(미결 항목).

### 감사 보존 확인

- 평문 보기 행이 PG 에 있고 사유가 채워져 있다(`reason` 열).
- sink 가 따라오고 있다(5절 「신선도」). 독성 항목 하나로 sink 가 멈춰도(wmah-data#509) 그 뒤의 이벤트는
  Redis 스트림에 그대로 남는다. sink 의 XTRIM 은 checkpoint 를 넘어 지우지 않고, 멈춘 동안에는 `xlen` 만
  늘어난다(wmah-data `src/vault_audit_sink.py` 모듈 설명, #509). 정지를 푸는 방법은 wmah-data#509 몫이다.
- 0단계 덤프가 있다.

### 저널에서 볼 이벤트

앱 로그는 한 줄에 JSON 하나이고(`admin/_log.py`), 비밀번호·값·사유는 싣지 않는다. 로그인 실패의 운영자
이름은 64자에서 자른다.

앱 로그(uvicorn 접근 로그 포함)의 클라이언트 주소는 전부 `127.0.0.1` 이다. 앱은 전달 헤더를 믿지 않는다
(`admin/__main__.py` `proxy_headers=False`, kv#80 실측: `X-Forwarded-For` 를 실은 요청도 `127.0.0.1:<포트>` 로
남는다). nginx 접근 로그도 도움이 안 된다. 앞단 호스트가 모든 클라이언트를 한 주소(`10.0.0.1`)로 SNAT 하므로
(kv#80) 거기에도 모두 같은 주소가 남는다. 로그인 실패는 세고 시각을 볼 수 있을 뿐, 누가 보냈는지는 이 호스트의
어느 로그에도 없다.

| 이벤트 | 뜻 |
|---|---|
| `vault_admin_login_failure` | 로그인 실패 — `reason` 은 `invalid_credentials`. 한도가 없으므로(kv#86) 갑자기 늘면 추측 시도로 본다. 공개 포트로 오는 홍수는 nginx 가 초당 1건만 넘기므로 여기에는 초당 약 1건으로 보인다. 나머지는 앱에 닿지 않고 nginx 접근 로그(`vault-admin.access.log`)에 `503` 으로 남는다(wmah-infra#352) |
| `vault_admin_login_success` / `vault_admin_logout` | 로그인 / 로그아웃 (로그아웃은 세션 회수가 아니다) |
| `vault_admin_session_operator_removed` | 목록에서 빠진 운영자의 세션이 거부됨 |
| `vault_admin_csrf_rejected` | CSRF 토큰 없는 상태 변경 요청 |
| `vault_admin_host_rejected` | 루프백이 아닌 `Host` |
| `vault_admin_reveal_withheld` | 평문 보기의 감사 기록 실패 — 값은 공개되지 않았다 |
| `vault_admin_redis_unavailable` | 확인된 Redis master 없음 |
| `vault_admin_master_key_unavailable` | opt-in 된 마스터 키를 읽지 못함 |

## 7. 감사 해석 규칙

| 관측 | 뜻 | 근거 |
|---|---|---|
| `read_access` · `operation=reveal` · `outcome=authorized` + `reason` + `actor` | 평문 보기 **결정** 1건. 복호화 **전에** 엄격하게 기록된다. 보기 1회 = 감사 1건이고, 뒤따르는 `outcome=ok` 행은 없다 | `store.py` `reveal_version`, i22, 실측 |
| `authorized` 다음 같은 경로·버전·actor 의 `decrypt_failure`(`operation=reveal`, `outcome=decrypt_failed`) | **공개되지 않았다.** 허가는 기록됐고 복호화가 실패했다. UI 는 `500 vault_record_unreadable` 을 받았다 | `store.py` `reveal_version` |
| `decrypt_failure`(`operation=reveal`)만 있고 앞에 `authorized` 가 없음 | 레코드가 읽는 단계에서 무결성 검사에 걸렸다. 공개되지 않았다 | `store.py` `reveal_version` 주석 |
| 평문 보기 행 없음 + UI `503 audit_unavailable` | 감사 기록이 실패해서 **아무것도 공개하지 않았다** | `admin/app.py` `reveal`, kv#68 (감사 선기록, fail-closed) |
| 평문 보기 행 없음 + `404 not_found` | 그 경로나 버전이 없다. 감사도 평문도 없다 | `store.py` `reveal_version` 1단계 |
| `read_access` · `operation=list`(prefix 없음) + 경로별 `operation=inspect`, provenance `admin_ui`, `can_decrypt=false` | 관리 앱 화면을 연 것 — 값에 대한 접근이 아니다 | `admin/app.py` `_inventory` |
| `secret_write` | 새 버전 저장. `active_version` 은 쓰기 **후**의 활성 버전이다(활성화 안 했으면 기존 것) | `store.py` `write_secret`, 실측 |
| `secret_write` 직후 같은 `version` 의 `secret_activate` | 「바로 활성화」 쓰기. `prior_active_version` 은 이 쓰기가 대체한 버전이고, 전에 활성 버전이 없었으면 비어 있다. kv#77 이전 코드가 남긴 행에는 늘 없다 | 같은 함수, kv#77 |
| `secret_activate` + `prior_active_version` | 활성 전환·롤백. 값은 이 호출이 대체한 버전이고, 전에 활성 버전이 없었으면 비어 있다 | `store.py` `activate_secret` |
| `secret_deactivate` + `prior_active_version` | 경로 끄기(4절 「끄기와 다시 켜기」). 활성 포인터만 지웠다. 값은 이 호출이 지운 버전이다. 끄기 Lua 안에서 읽으므로 동시 전환이 있어도 그렇다. `active_version` 은 없다(끈 뒤에는 활성 버전이 없다). 그 경로를 읽는 잡은 다음 실행부터 실패한다 | `store.py` `deactivate_secret`, kv#90 |
| actor | 관리 앱 이벤트는 로그인한 운영자다. CLI 쓰기·전환·끄기·삭제는 `--actor` 값이고, 없으면 Redis `ACL WHOAMI` 사용자다. CLI `list`·`inspect`·`get` 과 러너 읽기에는 actor 가 없다. provenance 는 관리 앱 `admin_ui`, 러너 `gateway_bootstrap`/`batch_bootstrap`, CLI 없음(NULL) | `admin/app.py`, `cli_admin.py` `_resolve_actor`, README 「Bootstrap runner prerequisites」, 실측 |

**reveal 만 엄격하다.** 나머지 이벤트(쓰기·전환·끄기·list·inspect·runner 읽기)는 best-effort 다. 스트림 기록이
실패해도 작업은 성공하고 `runtime_vault_audit_emit_failure` 가 로그에 남을 뿐이다(`store.py`
`_emit_audit_stream`). lifecycle 행이 없다고 그 일이 없었던 것은 아니다. 무엇이 저장되고 활성인지의 기준은
Redis(버전 표, `wmah-secret inspect`)다. 관리 앱은 요청마다 `ROLE` 로 master 를 다시 확인한다. 그래서
failover 뒤 replica 에서 읽으면서 감사가 조용히 버려지는 일은 막는다(`admin/redis_access.py`).

**NUL 은 거부한다.** 관리 앱은 경로·버전·사유·감사 필터에 U+0000 이 있으면 400 으로 막는다(`invalid_path`,
`invalid_version`, `reason_invalid`, `invalid_filter`). store 도 같은 값을 다시 막는다(`store.py` `_reject_nul`).
PostgreSQL text 는 NUL 을 담지 못한다. 그리고 sink 는 배치와 checkpoint 를 한 트랜잭션으로 묶는다. 그래서
NUL 이 든 항목 하나가 **그 뒤의 모든 복제를 멈춘다.** 다른 생산자나 NUL 이 아닌 거부 사유로도 같은 정지가
날 수 있고, 그 후속은 wmah-data#509 다(열림).

**sink 롤백 규칙 (wmah-data#506).**

- 되돌리는 것은 `src/vault_audit_sink.py` **하나**다. V042 와 매니페스트 `contracts/expected_migrations.json` 은
  남긴다. 커밋 전체를 revert 하면 V042 가 적용된 DB 에서 연결 시점 스키마 가드가 `database ahead of repo` 로
  거부하고, 그 체크아웃의 모든 `db.postgres` 잡이 멈춘다. V042 는 되돌릴 수 없다(forward-fix).
- **롤백하는 동안 prune 을 멈추거나 늦춘다.** `--no-trim`(스트림 trim 도 함께 끈다)이나 더 큰
  `VAULT_SINK_ACCESS_RETENTION_DAYS` 를 쓴다. 되돌린 sink 는 `reason` 을 버리고 prune 의 사유 예외도 없다.
  그래서 롤백 트리의 첫 실행이 90일 지난 평문 보기 행을 소리 없이 지운다.
- 두 레버는 **배포에 배선돼 있지 않다.** `wmah-infra/prefect/prefect.yaml.template` 의 `vault-audit` 블록에는
  둘 다 없고, 유닛 템플릿에는 보존 env 가 주석으로만 있다. 쓰려면 다시 렌더하고 배포해야 한다
  (data-deploy.md).
- 롤백 중에 한 평문 보기는 PG 에 사유 없이 적재되어 90일 prune 대상이 된다. 롤백 중에는 평문 보기를 피하고,
  했다면 따로 기록한다.

시각: API 와 PG 의 `occurred_at` 은 UTC 다. UI 는 PC 의 시간대와 무관하게 모든 시각을 KST 로 보여 주고 「(KST)」로
표기한다(`admin-ui/src/lib/constants.ts` `DISPLAY_TIME_ZONE`, `admin-ui/src/lib/format.ts`).

## 8. 수용 위험 기록

해결하지 않고 받아들인 위험이다. 각 항목에 결정 출처를 적는다. README 「Risks accepted, not solved」와 같은
목록에 운영 쪽 대응을 덧붙였다.

| 위험 | 왜 남는가 | 좁히는 것 | 결정 출처 |
|---|---|---|---|
| **같은 uid 의 키 접근** | 앱이 요청마다 마스터 키 파일을 읽는다. 같은 사용자로 도는 어떤 프로세스든 그 파일을 읽을 수 있다 | 요청 시에만 로드, `127.0.0.1` 바인드, 로그인·CSRF. 파일 자체는 보호하지 못한다 | i21 (curation 권고 A), 계획 v3 §10 |
| **메모리 와이프 불가** | 키와 평문은 요청이 끝나면 참조를 버리지만 Python 은 메모리를 덮어쓰지 못한다 ([cryptography.io, limitations](https://cryptography.io/en/latest/limitations/)) | 참조 수명을 요청 하나로 묶음(`admin/app.py` `run_keyed`) | i21, 계획 v3 §2 |
| **`wm_user` 가 `vault_audit` 소유자 — 읽기 전용은 버그 방지일 뿐** | 감사 검색은 공유 `wm_user` DSN 을 쓰고, 모든 트랜잭션을 `BEGIN READ ONLY` 로 연다. 그러나 소유자라서 탈취된 앱은 읽기·쓰기 트랜잭션을 열어 감사 행을 지울 수 있다 | `127.0.0.1` 바인드(공개 포트도 nginx 를 거친다), 로그인·CSRF, 사고 때 `pg_dump -n vault_audit` 선보존(6절) | i38 (`wm_user` `CREATEROLE=false`, DBA 요청 안 함), 계획 v3 §2·§10 |
| **자기 시크릿 UI 쓰기 허용** | 운영자 목록·세션 키 등 `*/wmah-vault-admin/*` 를 UI 로 바꿀 수 있다. 탈취된 세션은 자기 지속성을 심을 수 있다 | 감사 대상, 재시작 시점에만 적용, 화면 경고와 개요 「자기 시크릿 쓰기」, 2절 「재시작 전 확인」 | i40 (권고와 다른 사용자 결정), 계획 v3 §2 N8 |
| **쿠키 포트 비격리** | 쿠키는 포트로 격리되지 않는다(RFC 6265 §8.5). 운영자 PC 의 다른 `localhost` 앱이 `/vault-admin/` 을 서빙하면 쿠키를 받는다. `Secure` 가 없으면 공개 host 이름의 어느 포트로 가는 평문 `http` 요청에도 실린다. `Secure` 는 기본값이 꺼짐이다. WebKit 이 평문 `http://localhost` 에서 버리기 때문이다(1절, kv#80 실측). `__Host-` 는 `Secure` 를 요구하고, Chrome 은 `http://localhost` 에서 이를 거부한다 | `HttpOnly`, `SameSite=Strict`, `Path=/vault-admin`, Host 허용목록, 작업 후 로그아웃(1절), 공개 포트 배포의 `WMAH_VAULT_ADMIN_COOKIE_SECURE=1` | 계획 v3 §2 N4·N5 (httpwg/http-extensions#2605), kv#70, kv#80 |
| **Redis 계정에 `ROLE` 필요** | 앱은 요청마다 `ROLE` 로 master 를 확인한다. `ROLE` 을 못 쓰는 계정이면 Redis 를 거치는 모든 `/api` 경로(인벤토리·상세·개요·쓰기·전환·끄기·평문 보기)가 `503 redis_unavailable` 이다. PG 만 읽는 감사 검색은 응답한다 | 배포 계정에 `ROLE` 허용(#342), 저널 `vault_admin_redis_role_probe_failure` | kv#70 리뷰(계획 v3 §3 C② N9), 실측(ACL `-role` 계정: 인벤토리·개요 503, 감사 검색 200) |
| **로그아웃 ≠ 세션 회수** | 세션은 서명 토큰이라 서버에 회수할 상태가 없다 | 세션 수명(0절 표), 운영자 제거나 세션 키 교체 + 재시작(1절) | kv#70 (README 「Risks accepted」), 실측 |
| **운영자 ID 를 아는 누구나 그 비밀번호를 추측할 수 있다** | 로그인 실패 한도가 없다. 앞단 SNAT 과 루프백 도착 때문에 어떤 한도든 버킷 하나가 되어, 누구나 운영자를 잠글 수 있게 하므로 없앴다. 앱에 직접 닿는 쪽(터널, 로컬 계정)의 추측 속도는 scrypt 비용만큼이다(발급값보다 약한 목록은 기동 거부 — kv#85. 동시 4, 조용한 4-CPU 호스트 기준 초당 약 80회가 상한) | 비밀번호의 강도 — 무작위·충분한 길이(2절, 최소 12자), 없는 ID 도 똑같이 답함(ID 존재가 드러나지 않음), JSON 이 아닌 로그인은 비밀번호를 보기 전에 거부(415), 공개 포트는 ingress nginx 가 로그인을 초당 1건만 넘김(그쪽 추측은 초당 약 1회), 저널 `vault_admin_login_failure` 로 탐지 | 계획 v3 §3 C① N6, kv#70, kv#80, kv#86 (잠금 제거 — 2026-10-10 사용자 결정), wmah-infra#352 (ingress 속도 제한) |
| **master key 를 든 프로세스의 로그인 화면이 인터넷에 열린다** | 공개 포트는 요청마다 마스터 키를 읽는 프로세스의 로그인을 누구에게나 노출한다. 앞에 IP 허용목록이 없다 | 비밀번호(scrypt)·CSRF, TLS 는 nginx 가 종단, 앱은 여전히 `127.0.0.1` 바인드 | kv#80 (2026-10-10 사용자 결정) |
| **누구나 로그인을 바쁘게 만들 수 있다** | 비밀번호 검증은 한 번에 4개까지다(`admin/config.py` `MAX_INFLIGHT_VERIFY`). 넘치면 `503 busy` 와 `retry-after: 1` 이다. 아무 이름으로나 계속 시도하는 익명 연결이 그 슬롯을 채울 수 있다. 1R 리뷰 실측: 루프백 익명 8연결 중 운영자 로그인 48회에 200 은 5회. wmah-infra#352 부터 ingress nginx 가 공개 포트의 로그인을 초당 1건 · burst 5 로만 넘기고 나머지는 같은 모양(`503` · `{"error":"busy", …}` · `Retry-After: 1`)으로 직접 거부한다. 그래서 공개 포트의 홍수는 슬롯을 채우지 못한다. 대신 SNAT 뒤라 그 제한이 모두에게 버킷 하나여서, 홍수가 공개 포트 자체를 막는다 | 홍수 중에는 터널로 들어간다(1절). wmah-infra 실측(8연결 홍수, 운영자 로그인 런마다 40회): 제한 아래 공개 포트 200회 중 2회 · 터널 200회 중 200회, 제한 없이 공개 포트 120회 중 41회 · 터널 120회 중 26회(wmah-infra `docs/operations/vault-admin-deploy.md` §6-1). 잠기는 것은 없고 시도가 멈추면 1초에 1건씩 풀린다 | kv#80 1R 리뷰 정보 ②, wmah-infra#352 (2026-11-03 사용자 결정, 11-04 배포) |
| **클라이언트 주소는 이 호스트의 어느 로그에도 없다** | 앱은 전달 헤더를 믿지 않으므로(`proxy_headers=False`) 앱 로그의 모든 요청이 `127.0.0.1` 이다. 앞단 호스트가 모든 클라이언트를 한 주소로 SNAT 하므로 nginx 접근 로그도 모두 같은 주소다. 로그인 실패를 보낸 쪽을 가려낼 수 없다 | 없음 — 세고 시각을 볼 수만 있다(6절 「저널에서 볼 이벤트」) | kv#80 (프록시 헤더 신뢰 제외, 앞단 SNAT — 2026-10-10 사용자 결정) |

## 9. 미결 항목

닫힌 항목과 그 기록:

- 배포 문서 — wmah-infra#342 (2026-10-06 닫힘)
- ops-console 의 `admin_ui` 분리(F) — wmah-ops-console#122 (`bf25bb6`)
- dev 서버 기동(E′), `:28007` 공개 포트와 `WMAH_VAULT_ADMIN_COOKIE_SECURE=1`(kv#80), 방화벽 — kv#2 의 2026-10-10
  배포 기록. 같은 기록에서 인벤토리가 200 으로 답했으므로 배포 계정에 `ROLE` 이 허용돼 있다(없으면 503, 8절)
- 완료 조건 대조 — kv#2 의 2026-10-12 기록
- ops-console 이 끈 경로를 활성으로 재구성하는 것 — wmah-ops-console#124 (2026-10-13 닫힘). 그 값을 그리는
  화면이 #122 이후 없다
- 익명 로그인 홍수가 검증 슬롯을 채우는 것 — wmah-infra#352 (2026-11-04 닫힘). ingress nginx 의 공개 포트
  로그인 속도 제한(wmah-infra#433)으로 슬롯은 지켰고, 홍수 중 공개 포트가 막히는 대가는 8절에 남겼다

| 항목 | 소유 |
|---|---|
| E′ 에서 재지 않은 것: 실브라우저의 비밀번호 관리자 동작, PG 에 `provenance='admin_ui'`·`reason` 실적재(`reason` 행은 평문 보기가 있어야 생긴다), 앱 연결의 INSERT 거부, ops-console 키 없는 접근 타일의 짝 관찰(관리 앱만 쓰면 WARN 없음, 키 없이 `wmah-secret list` 를 한 번 돌리면 WARN — 5절) | 리드 — 다음 운영 사용 때 |
| `:28007` 인증서(ZeroSSL, `:28001`·LAG 와 공유)가 2026-11-12 에 만료된다. 갱신 담당이 정해지지 않았다 | 소유 이슈 없음 — 2026-10-29 이후 결정 |
| sink 독성 항목 하나가 감사 복제 전체를 멈춤 | wmah-data#509 |
| 마스터 키 교체·재암호화 절차 없음 | 소유 이슈 없음 — 리드 판단 |
| 접근 리뷰 주기와 담당 | 정하지 않음 — 리드 판단 |
