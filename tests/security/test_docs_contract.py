from __future__ import annotations

import ast
import importlib.metadata
import re
import unicodedata
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from wm_runtime_vault.admin import auth as admin_auth
from wm_runtime_vault.admin.redis_access import VaultRedis
from wm_runtime_vault.cli_admin import build_parser as build_admin_parser
from wm_runtime_vault.cli_run import build_parser as build_run_parser
from wm_runtime_vault.cli_vault import build_parser as build_vault_parser
from wm_runtime_vault.manifest import load_runtime_vault_manifest
from wm_runtime_vault.redis_client import redis_urls_from_env
from wm_runtime_vault.store import (
    _AUDIT_STREAM_ALLOWED_FIELDS,
    REVEAL_REASON_MAX_LENGTH,
)

ROOT = Path(__file__).resolve().parents[2]

EXAMPLE_MANIFEST = ROOT / "examples" / "minimal.manifest.yaml"
ADMIN_SRC = ROOT / "src" / "wm_runtime_vault" / "admin"
STORE_SRC = ROOT / "src" / "wm_runtime_vault" / "store.py"
MANIFEST_SRC = ROOT / "src" / "wm_runtime_vault" / "manifest.py"
RUNBOOK = ROOT / "docs" / "operations" / "vault-admin-runbook.md"


def _flattened_help(parser: object) -> str:
    """argparse rewraps help at render width, so collapse whitespace before matching."""
    return " ".join(parser.format_help().split())  # type: ignore[attr-defined]


def _tree(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"))


def _config_assignments() -> dict[str, ast.expr]:
    """admin/config.py's module-level `NAME = <expression>` assignments, read from source.

    config.py imports psycopg, which only the `admin` extra installs, and these pins have to
    run in the runner lane as well — so the module is parsed, never imported.
    """
    return {
        node.targets[0].id: node.value
        for node in _tree(ADMIN_SRC / "config.py").body
        if isinstance(node, ast.Assign)
        and len(node.targets) == 1
        and isinstance(node.targets[0], ast.Name)
    }


def _config_value(name: str, assignments: dict[str, ast.expr]) -> object:
    """Evaluate one constant (and the constants it refers to) — only the names asked for, so a
    non-literal assignment added to config.py later is never evaluated here."""
    expression = assignments[name]
    scope = {
        ref.id: _config_value(ref.id, assignments)
        for ref in ast.walk(expression)
        if isinstance(ref, ast.Name) and ref.id in assignments
    }
    return eval(  # the repo's own literal constants, with no builtins in reach
        compile(ast.Expression(expression), str(ADMIN_SRC / "config.py"), "eval"),
        {"__builtins__": {}, "frozenset": frozenset},
        scope,
    )


def _string_constants(*paths: Path) -> set[str]:
    return {
        node.value
        for path in paths
        for node in ast.walk(_tree(path))
        if isinstance(node, ast.Constant) and isinstance(node.value, str)
    }


def _admin_error_codes() -> set[tuple[int, str]]:
    """(status, code) of every fixed refusal admin/app.py can answer with."""
    pairs = set()
    for node in ast.walk(_tree(ADMIN_SRC / "app.py")):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id in {"ApiError", "_fixed", "_error_response"}
            and len(node.args) >= 2
            and all(isinstance(arg, ast.Constant) for arg in node.args[:2])
        ):
            pairs.add((node.args[0].value, node.args[1].value))  # type: ignore[attr-defined]
    return pairs


def _function(path: Path, name: str) -> ast.FunctionDef | ast.AsyncFunctionDef:
    for node in ast.walk(_tree(path)):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            return node
    raise AssertionError(f"{name} not found in {path}")



def test_key_vault_readme_states_shared_boundary() -> None:
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "shared operational infrastructure for WMAH services" in readme
    assert "not owned by `wmah-llm-auth-gateway`" in readme
    assert "wmah-secret" in readme
    assert "wmah-secret-run" in readme
    assert "wmah-vault" in readme
    assert "`wm-secret` / `wm-secret-run` / `wm-vault`" in readme
    assert "removed in wmah-key-vault#66" in readme
    assert "external bootstrap" in readme
    assert "Phase 1 implemented surface" in readme
    assert "must not host\nkey-vault API, UI, auth, or startup bootstrap behavior in-process" in readme
    assert "EVALSHA-only" in readme
    assert "WM_RUNTIME_VAULT_RUNNER_PROVENANCE" in readme
    assert "ACL WHOAMI" in readme
    assert "application-enforced" in readme


def test_readme_states_that_the_admin_charts_read_postgresql_only() -> None:
    """The README promises that the admin UI's charts add no vault reads (#107): a claim about
    what an operator's screen records, pinned like the boundary text above, with the route it
    names taken from the code."""
    readme = " ".join((ROOT / "README.md").read_text(encoding="utf-8").split())
    api_prefix = _config_value("API_PREFIX", _config_assignments())
    assert "/audit/buckets" in _string_constants(ADMIN_SRC / "app.py")
    assert "search the PostgreSQL audit projection and chart its counts over time" in readme
    assert (
        f"Charts read PostgreSQL only (`GET {api_prefix}/audit/buckets` and the audit search), "
        "together with their screen's own read — no extra vault reads."
    ) in readme


def test_readme_names_the_path_series_among_the_postgresql_only_chart_reads() -> None:
    """The inventory's activity column (#115) is a chart like the others: a PostgreSQL read
    and no vault read. Its sentence is pinned right after the charts sentence above, which
    stays as it was, with the route it names taken from the code."""
    readme = " ".join((ROOT / "README.md").read_text(encoding="utf-8").split())
    api_prefix = _config_value("API_PREFIX", _config_assignments())
    assert "/audit/path-series" in _string_constants(ADMIN_SRC / "app.py")
    charts = (
        f"Charts read PostgreSQL only (`GET {api_prefix}/audit/buckets` and the audit search), "
        "together with their screen's own read — no extra vault reads."
    )
    series = (
        "The inventory's *7일 활동* column does the same through "
        f"`GET {api_prefix}/audit/path-series`, which counts each path's reads and changes in "
        "PostgreSQL."
    )
    assert f"{charts} {series}" in readme


def test_only_the_wmah_command_names_are_installed() -> None:
    # wmah-key-vault#66 removed the legacy wm-* aliases once no downstream caller used them.
    # Read from the installed metadata, since that is what puts a name on PATH.
    dist = importlib.metadata.distribution("wmah-key-vault")
    scripts = {ep.name: ep.value for ep in dist.entry_points if ep.group == "console_scripts"}
    assert scripts == {
        "wmah-secret": "wm_runtime_vault.cli_admin:main",
        "wmah-secret-run": "wm_runtime_vault.cli_run:main",
        "wmah-vault": "wm_runtime_vault.cli_vault:main",
    }


def test_vault_init_help_matches_dev_key_behavior() -> None:
    """`wmah-vault init` claimed the dev key was 'never accepted' by the shared
    binaries, while `wmah-secret --dev-key` loads it — README:14-16 was the
    accurate description. Pin the corrected wording (kv#55)."""
    help_text = _flattened_help(build_vault_parser())
    assert "never accepted by wmah-secret" not in help_text
    assert "load this key only with an explicit dev opt-in" in help_text
    assert "--dev-key" in help_text
    assert "never be used in production" in help_text


def test_readme_quickstart_reaches_first_secret_and_bootstrap() -> None:
    """A new team member must reach write -> activate -> get -> bootstrap from the
    README alone, including the two steps only error messages used to teach: the
    three-segment path rule and the required `activate` after `write` (kv#56)."""
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "## Quickstart (local dev)" in readme
    assert "uv sync" in readme
    assert "wmah-vault init" in readme
    assert "redis:7-alpine" in readme
    assert "env/service/secret_name" in readme
    assert "write dev/wmah-demo/DEMO_TOKEN --value-env DEMO_TOKEN --version v1" in readme
    assert "`write` alone is not enough" in readme
    assert "activate dev/wmah-demo/DEMO_TOKEN --version v1" in readme
    assert "## Bootstrap runner prerequisites" in readme
    for runner_env_var in (
        "WM_RUNTIME_VAULT_RUNNER_PROVENANCE",
        "WM_RUNTIME_VAULT_GATEWAY_BOOTSTRAP_REDIS_PRINCIPAL",
        "WM_RUNTIME_VAULT_BATCH_BOOTSTRAP_REDIS_PRINCIPAL",
    ):
        assert runner_env_var in readme
    assert "gateway_bootstrap" in readme
    assert "batch_bootstrap" in readme


def test_redis_key_prefix_and_manifest_format_are_documented_here() -> None:
    """Both were discoverable only from the sibling infra repo: the required
    `--redis-key-prefix` had no help string, and no manifest example existed in
    the repo that owns the CLI (kv#57)."""
    for parser in (build_admin_parser(), build_run_parser()):
        prefix_help = _flattened_help(parser)
        assert "Redis key namespace for this vault" in prefix_help
        # A mismatched prefix is silent, not an error — the failure mode that
        # motivated documenting the flag at all.
        assert "reads back as an empty vault" in prefix_help
        assert "Canonical deployed value: wmah" in prefix_help

    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "## Redis key prefix" in readme
    assert "The canonical deployed value is `wmah`" in readme
    assert "wmah-infra/docs/operations/grafana-deploy.md" in readme
    assert "## Manifest format" in readme
    assert "examples/minimal.manifest.yaml" in readme
    assert "wmah-infra/manifests/lag.manifest.yaml" in readme

    # The shipped example must stay loadable — this is what `wmah-secret env
    # validate` runs, so a broken example cannot pass review unnoticed.
    manifest = load_runtime_vault_manifest(str(EXAMPLE_MANIFEST))
    bindings = {binding.env_var: binding for binding in manifest.bindings}
    assert bindings["DEMO_TOKEN"].path == "dev/wmah-demo/DEMO_TOKEN"
    assert bindings["DEMO_TOKEN"].required is True
    assert bindings["DEMO_TOKEN"].version is None
    assert bindings["DEMO_OPTIONAL_TOKEN"].required is False
    assert bindings["DEMO_PINNED_TOKEN"].version == "v1"
    # The removal example is pinned like the other three: it is the only executable
    # documentation of the syntax, so a rename that left the README prose intact would
    # otherwise ship a manifest teaching a keyword the loader no longer accepts.
    assert bindings["DEMO_INHERITED_TOKEN"].remove is True
    assert bindings["DEMO_INHERITED_TOKEN"].path is None


def test_vault_admin_runbook_env_names_and_limits_match_admin_config() -> None:
    """The runbook quotes the env names and numbers an operator acts on. A rename or a new
    default in admin/config.py must not leave it describing an app that no longer exists
    (kv#74). Values come from the code, so the doc is pinned to it, not to itself."""
    runbook = RUNBOOK.read_text(encoding="utf-8")
    config = _config_assignments()

    def value(name: str) -> object:
        return _config_value(name, config)

    env_names = {value(name) for name in config if name.endswith("_ENV")}
    quoted = set(re.findall(r"WMAH_VAULT_ADMIN_[A-Z_]+", runbook))
    # Every admin env name the runbook mentions exists; a renamed variable leaves a stale one.
    assert quoted, "the runbook names no admin env variable"
    assert quoted <= env_names, sorted(quoted - env_names)
    for procedure_env in (
        "OPERATORS_ENV", "SESSION_KEY_ENV", "SESSION_TTL_ENV", "PORT_ENV", "COOKIE_SECURE_ENV"
    ):
        assert f"`{value(procedure_env)}`" in runbook

    for row in (
        f"| 세션 수명 기본값 (`{value('SESSION_TTL_ENV')}`) | "
        f"{value('DEFAULT_SESSION_TTL_SECONDS')}초 |",
        f"| 세션 키 최소 길이 (`{value('SESSION_KEY_ENV')}`) | {value('MIN_SESSION_KEY_LENGTH')}자 |",
        f"| 운영자 비밀번호 최소 길이 | {value('MIN_OPERATOR_PASSWORD_LENGTH')}자 |",
        # No sign-in limit is left (kv#80, kv#86); the row says so and names every variable
        # start-up still refuses.
        "| 로그인 실패 한도 | 없음 — 전체 한도는 kv#80, 계정별 한도와 그 창은 kv#86 에서 없앴다. "
        f"`{value('RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV')}` · "
        f"`{value('RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV')}` · "
        f"`{value('RETIRED_LOGIN_WINDOW_SECONDS_ENV')}` 중 하나라도 남아 있으면 기동을 거부한다(rc 2) |",
        f"| 평문 보기 사유 최대 길이 | {REVEAL_REASON_MAX_LENGTH}자 |",
        f"| 시크릿 값 최대 크기 | {value('SECRET_VALUE_MAX_BYTES')}바이트 |",
        f"| 감사 검색 한 페이지 최대 | {value('AUDIT_PAGE_MAX_LIMIT')}행 |",
        f"| 개요 「최근 {value('OVERVIEW_WINDOW_HOURS')}시간」 창 | {value('OVERVIEW_WINDOW_HOURS')}시간 |",
        # The audit histogram's limits (GET /audit/buckets, kv#107).
        f"| 감사 분포 막대 최대 | {value('AUDIT_BUCKETS_MAX')}개 |",
        f"| 감사 분포 최소 구간 | {value('AUDIT_BUCKET_MIN_SECONDS')}초 |",
        f"| 세션 쿠키 `Secure` 기본값 (`{value('COOKIE_SECURE_ENV')}`) | "
        f"{'켜짐 (`1`)' if value('DEFAULT_COOKIE_SECURE') else '꺼짐 (`0`)'} ",
        # The audit statement timeout (kv#112).
        f"| 감사 쿼리 시간 제한 (`{value('AUDIT_STATEMENT_TIMEOUT_ENV')}`) | "
        f"{value('DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS')}ms — ",
    ):
        assert row in runbook, row

    # That timeout bounds one statement, not a request: the worst case the row quotes is the
    # overview's statements x the default + the connect timeout, and the README states the
    # same default.
    timeout_seconds = value("DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS") / 1000  # type: ignore[operator]
    connect_seconds = value("PG_CONNECT_TIMEOUT_SECONDS")
    statements = sum(
        1
        for node in ast.walk(_function(ADMIN_SRC / "audit_pg.py", "overview"))
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "execute"
    )
    worst = statements * timeout_seconds + connect_seconds  # type: ignore[operator]
    assert (
        f"개요 약 {worst:g}초(문장 {statements}개 × {timeout_seconds:g}초 + 연결 {connect_seconds}초)"
        in runbook
    )
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert (
        f"| `{value('AUDIT_STATEMENT_TIMEOUT_ENV')}` | no | "
        f"`{value('DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS')}` |"
    ) in readme

    segment = value("ADMIN_SERVICE_SEGMENT")
    assert f"| 자기 시크릿 서비스 세그먼트 | `{segment}` — 경로 `*/{segment}/*` |" in runbook
    assert f"| 감사 provenance | `{value('ADMIN_PROVENANCE')}` |" in runbook
    assert f"| URL 경로 | `{value('BASE_PATH')}/` " in runbook
    assert f"앱은 `{value('BIND_HOST')}` 에만 바인드한다" in runbook
    for hostname in sorted(value("ALLOWED_HOSTNAMES")):  # type: ignore[call-overload]
        assert f"`{hostname}`" in runbook, hostname


def test_vault_admin_runbook_commands_match_the_code() -> None:
    """Each command the runbook gives an operator runs against a name in this repo (or the
    deployment names agreed with wmah-infra#342); none may drift from it (kv#74)."""
    runbook = RUNBOOK.read_text(encoding="utf-8")

    # The credential tool, under the name its own parser reports.
    prog = next(
        keyword.value.value
        for node in ast.walk(_tree(ADMIN_SRC / "credential.py"))
        if isinstance(node, ast.Call)
        for keyword in node.keywords
        if keyword.arg == "prog" and isinstance(keyword.value, ast.Constant)
    )
    assert prog == "python -m wm_runtime_vault.admin.credential"
    assert f'printf \'%s\' "$PW" | <admin-env>/bin/{prog} <operator>' in runbook
    # "Run it with the admin env's python": true only while credential.py reaches psycopg
    # through admin/config.py. If that import goes away, so must the warning.
    credential_imports = {
        node.module for node in ast.walk(_tree(ADMIN_SRC / "credential.py"))
        if isinstance(node, ast.ImportFrom)
    }
    assert "wm_runtime_vault.admin.config" in credential_imports
    assert any(
        isinstance(node, ast.Import) and any(alias.name == "psycopg" for alias in node.names)
        for node in _tree(ADMIN_SRC / "config.py").body
    )
    assert "`ModuleNotFoundError: No module named 'psycopg'`" in runbook

    # The pre-restart roster check calls the two functions start-up calls.
    assert "from wm_runtime_vault.admin.auth import parse_operators, probe_operator" in runbook
    assert callable(admin_auth.parse_operators) and callable(admin_auth.probe_operator)
    start_up_calls = {
        node.func.id for node in ast.walk(_function(ADMIN_SRC / "config.py", "_operators"))
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
    }
    assert {"parse_operators", "probe_operator"} <= start_up_calls

    # The refusal an operator greps the journal for.
    refusal = "wmah-vault-admin: refusing to start: "
    assert refusal in _string_constants(ADMIN_SRC / "__main__.py")
    assert refusal in runbook

    # Audit URLs use only the filters the audit route accepts.
    route = _function(ADMIN_SRC / "app.py", "audit_search")
    accepted = {arg.arg for arg in route.args.args + route.args.kwonlyargs} - {"_user"}
    urls = re.findall(r"http://localhost:\d+/vault-admin/api/audit\?\S+", runbook)
    assert urls, "the runbook gives no audit URL"
    for url in urls:
        names = {name for name, _ in parse_qsl(urlsplit(url).query)}
        assert names and names <= accepted, (url, sorted(names - accepted))

    # The pre-restart Redis URL check uses the app's own selection, under the names it has.
    assert "from wm_runtime_vault.redis_client import redis_urls_from_env" in runbook
    assert "from wm_runtime_vault.admin.redis_access import VaultRedis" in runbook
    assert callable(redis_urls_from_env) and callable(VaultRedis.master_client)

    # Deployment names shared with wmah-infra#342.
    assert "| systemd user unit | `wmah-vault-admin.service` |" in runbook
    assert "| manifest | `manifests/vault-admin.manifest.yaml` (wmah-infra) |" in runbook
    assert "systemctl --user restart wmah-vault-admin.service" in runbook
    # Filtered by the unit field: the dev host has no user journal file, so a --user read
    # returns nothing, without an error (kv#83).
    assert "journalctl _SYSTEMD_USER_UNIT=wmah-vault-admin.service -n 50 --no-pager" in runbook
    # The port (18443) and the `prod/...` secret paths are not pinned: nothing in this repo
    # defines them — they are wmah-infra#342's manifest, so a pin here would only pin the
    # doc to itself.

    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    link = "docs/operations/vault-admin-runbook.md"
    assert f"[`{link}`]({link})" in readme


def test_vault_admin_runbook_audit_vocabulary_matches_the_code() -> None:
    """The interpretation rules name status codes, audit field values and log events; each
    must be one the code can actually produce, or the rule describes nothing (kv#74)."""
    runbook = RUNBOOK.read_text(encoding="utf-8")

    quoted_codes = {
        (int(status), code) for status, code in re.findall(r"`(\d{3}) ([a-z_]+)`", runbook)
    }
    assert quoted_codes <= _admin_error_codes(), sorted(quoted_codes - _admin_error_codes())
    assert {
        (503, "audit_unavailable"),
        (503, "master_key_disabled"),
        (503, "redis_unavailable"),
        (400, "host_not_allowed"),
        (401, "unauthenticated"),
        (500, "vault_record_unreadable"),
        # Switching a path off (kv#90): the two refusals the runbook tells an operator about.
        (403, "own_secret_refused"),
        (409, "no_active_version"),
        # An audit statement past its time limit (kv#112), told apart from a database down.
        (503, "audit_query_timeout"),
        (503, "audit_database_unavailable"),
    } <= quoted_codes

    store_strings = _string_constants(STORE_SRC)
    quoted_values = set(re.findall(r"`(?:action|operation|outcome)=([a-z_]+)`", runbook))
    assert quoted_values <= store_strings, sorted(quoted_values - store_strings)
    assert {
        "reveal", "authorized", "decrypt_failed", "read_access", "secret_activate",
        "secret_deactivate",
    } <= quoted_values
    for field in ("prior_active_version", "reason", "can_decrypt"):
        assert field in _AUDIT_STREAM_ALLOWED_FIELDS
        assert f"`{field}`" in runbook, field

    log_strings = _string_constants(ADMIN_SRC / "app.py", ADMIN_SRC / "redis_access.py", STORE_SRC)
    quoted_events = set(re.findall(r"`((?:vault_admin|runtime_vault)_[a-z_]+)`", runbook))
    assert quoted_events <= log_strings, sorted(quoted_events - log_strings)
    assert {
        "vault_admin_login_failure",
        "vault_admin_session_operator_removed",
        "vault_admin_reveal_withheld",
        "runtime_vault_audit_emit_failure",
    } <= quoted_events


def test_vault_admin_runbook_documents_switching_a_path_off() -> None:
    """kv#90: the runbook says how to switch a path off and back on, through both the UI and
    the CLI, and that doing so is not revocation at the source. The command it gives must
    parse with the CLI's own parser, and the script it credits with atomicity must exist."""
    runbook = RUNBOOK.read_text(encoding="utf-8")
    rollback = runbook.split("## 4. 롤백", 1)[1].split("\n## ", 1)[0]
    section = rollback.split("### 끄기와 다시 켜기", 1)[1]
    assert "**끄기는 원천 폐기가 아니다.**" in section
    assert "다음\n   실행부터** 실패한다" in section
    command = "wmah-secret --dev-key --redis-key-prefix wmah --actor <operator> deactivate <env>/<service>/<NAME>"
    assert command in section
    args = build_admin_parser().parse_args(command.split()[1:])
    assert (args.command, args.path, args.actor) == (
        "deactivate", "<env>/<service>/<NAME>", "<operator>"
    )
    assert "`DEACTIVATE_SECRET_LUA`" in section
    assert "DEACTIVATE_SECRET_LUA" in {
        node.targets[0].id
        for node in _tree(STORE_SRC).body
        if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name)
    }
    assert "secret_deactivate" in _string_constants(STORE_SRC)


def test_vault_admin_runbook_names_every_manifest_key_that_pins_a_version() -> None:
    """kv#112: a binding pinned with `version:` or `selector:` (read when `version` is
    absent, manifest.py) never follows an activation. The runbook §3 line that says so
    names both keys, and both are keys the manifest parser reads."""
    runbook = RUNBOOK.read_text(encoding="utf-8")
    rotation = runbook.split("## 3. 회전", 1)[1].split("\n## ", 1)[0]
    pin_lines = [line for line in rotation.splitlines() if "고정한 바인딩" in line]
    assert len(pin_lines) == 1, pin_lines
    keys = re.findall(r"`([a-z_]+):`", pin_lines[0])
    assert keys == ["version", "selector"], pin_lines[0]
    assert set(keys) <= _string_constants(MANIFEST_SRC)


def test_vault_admin_runbook_has_its_sections_and_a_source_for_every_accepted_risk() -> None:
    """kv#74's acceptance criteria: the sections exist, and each accepted risk names the
    decision it came from — an interview item (`i21`…) or a PR (`kv#70`…)."""
    runbook = RUNBOOK.read_text(encoding="utf-8")
    for heading in (
        "## 1. 접속",
        "## 2. 운영자 자격",
        "## 3. 회전",
        "## 4. 롤백",
        "## 5. 접근 리뷰",
        "## 6. 사고 대응 기초",
        "## 7. 감사 해석 규칙",
        "## 8. 수용 위험 기록",
        "## 9. 미결 항목",
    ):
        assert heading in runbook, heading

    section = runbook.split("## 8. 수용 위험 기록", 1)[1].split("\n## ", 1)[0]
    rows = [line for line in section.splitlines() if line.startswith("| **")]
    risks = {
        "같은 uid 의 키 접근": "i21",
        "메모리 와이프 불가": "i21",
        "`wm_user` 가 `vault_audit` 소유자": "i38",
        "자기 시크릿 UI 쓰기 허용": "i40",
        "쿠키 포트 비격리": "N4",
        "Redis 계정에 `ROLE` 필요": "kv#70",
        # The public-port decision (kv#80) and the three risks it adds.
        "운영자 ID 를 아는 누구나 그 비밀번호를 추측할 수 있다": "kv#86",
        "로그인 화면이 인터넷에 열린다": "kv#80",
        "클라이언트 주소는 이 호스트의 어느 로그에도 없다": "kv#80",
        "누구나 로그인을 바쁘게 만들 수 있다": "kv#80",
    }
    for risk, source in risks.items():
        row = next((line for line in rows if risk in line), None)
        assert row is not None, risk
        assert source in row.rsplit("|", 2)[-2], (risk, source)
    for row in rows:
        decision = row.rsplit("|", 2)[-2]
        assert re.search(r"\bi\d+\b|kv#\d+", decision), row


def test_vault_admin_runbook_prose_wraps_at_116_columns() -> None:
    """kv#112: edits had left prose lines of up to 142 columns. Every prose line — outside
    code fences, list-indented ones included, and tables — fits 116 display columns (East
    Asian Wide and Fullwidth characters, Hangul and 「」 among them, take two), except the
    long lines that predate the kv#112 ledger work."""
    # Prose unchanged since a1bbc75 peaked at 114 columns (p90 110, p95 112) when kv#112
    # measured it; 116 is that peak plus one Hangul glyph.
    max_columns = 116
    # The pre-existing long lines, one stable substring each. kv#112's plan counted 8; two of
    # those (`# 매개변수가 다른 항목 …`, `wmah_read_secret WM_RUNTIME_VAULT_REDIS_URL …`)
    # sit inside list-indented ```bash fences: code, not prose.
    allowed = (
        "**그러면 터널로 들어간다.**",
        "보다 약한 매개변수의 목록으로는 기동을 거부한다(kv#85)",
        "공개 포트로도 초당 약 1회 추측할 수 있다",
        "- [ ] (kv#86 이전 버전에서 올릴 때)",
        "「바로 활성화」 쓰기로 남겼다",
        "예를 들어 아래 명령은 64자를 만든다(실측)",
    )

    def columns(line: str) -> int:
        return sum(2 if unicodedata.east_asian_width(char) in "WF" else 1 for char in line)

    prose: list[str] = []
    fenced = False
    for line in RUNBOOK.read_text(encoding="utf-8").splitlines():
        if line.lstrip().startswith("```"):
            fenced = not fenced
        elif not fenced and not line.lstrip().startswith("|"):
            prose.append(line)
    assert not fenced, "the runbook leaves a code fence open"

    # Each allowed line is still there, once, and still needs the exception.
    for key in allowed:
        matches = [line for line in prose if key in line]
        assert len(matches) == 1, (key, matches)
        assert columns(matches[0]) > max_columns, key
    too_long = [
        (columns(line), line)
        for line in prose
        if columns(line) > max_columns and not any(key in line for key in allowed)
    ]
    assert too_long == []


def _uvicorn_run_keywords() -> dict[str, object]:
    """The literal keyword arguments __main__.py passes to uvicorn.run."""
    for node in ast.walk(_tree(ADMIN_SRC / "__main__.py")):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "run"
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "uvicorn"
        ):
            return {
                keyword.arg: keyword.value.value
                for keyword in node.keywords
                if keyword.arg and isinstance(keyword.value, ast.Constant)
            }
    raise AssertionError("uvicorn.run not found in admin/__main__.py")


def test_vault_admin_docs_state_the_public_port_exposure_model() -> None:
    """kv#80: the app moved behind a dedicated public TLS port. Both documents must say how
    it is reached, why it has a port of its own, what the cookie setting is, and the risks
    that decision accepted — and each claim about the code must hold in the code."""
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    runbook = RUNBOOK.read_text(encoding="utf-8")
    config = _config_assignments()

    def value(name: str) -> object:
        return _config_value(name, config)

    # The public port is wmah-infra's ingress, so no config here owns it. Its host is the
    # `<TLS_DOMAIN>` placeholder, never a real name (kv#100); each document says what it
    # stands for.
    public_port = "28007"
    public_url = f"https://<TLS_DOMAIN>:{public_port}{value('BASE_PATH')}/"
    cookie_env = value("COOKIE_SECURE_ENV")
    default = "1" if value("DEFAULT_COOKIE_SECURE") else "0"
    for doc in (readme, runbook):
        assert public_url in doc
        assert set(re.findall(rf"https://([^/\s`:]+):{public_port}", doc)) == {"<TLS_DOMAIN>"}
        assert "`server_name`" in doc and "docs/operations/ingress-deploy.md" in doc
        # The public-port deployment's one setting, stated as the command it is.
        assert f"`{cookie_env}=1`" in doc
        # Why not a path under :28001: the same origin would hand an XSS there the CSRF
        # token from the session route.
        assert ":28001" in doc and "`csrf`" in doc and "RFC 6265 §4.1.2.4" in doc
        assert f"`GET {value('SESSION_PATH')}`" in doc
        # The tunnel stays a documented, working fallback.
        assert "ssh -L 18443:127.0.0.1:" in doc
        assert "proxy_headers=False" in doc
    assert f"| `{cookie_env}` | no | `{default}` |" in readme

    # "Every request is logged as 127.0.0.1" holds only while no forwarded header is trusted.
    assert _uvicorn_run_keywords()["proxy_headers"] is False
    # The runbook names the middleware that keeps redirects relative; it must exist.
    assert "`_RelativeLocation`" in runbook
    middleware = {
        node.args[0].id
        for node in ast.walk(_function(ADMIN_SRC / "app.py", "create_app"))
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "Middleware"
        and node.args
        and isinstance(node.args[0], ast.Name)
    }
    assert "_RelativeLocation" in middleware

    # README "Risks accepted, not solved" carries the three risks the decision added.
    for risk in (
        "**Anyone who knows an operator's name can guess its password**",
        "**The sign-in page of a process that holds the master key is on the internet**",
        "**No log on this host names the client**",
    ):
        assert risk in readme, risk


def test_vault_admin_docs_state_that_sign_ins_are_not_limited() -> None:
    """kv#86 removed the lock. The README's env table must list exactly the admin variables
    config.py still configures — none of the retired limits is one — both documents must
    name every retired variable as refused at start, and the accepted risk must name the
    one defence left: the password."""
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    runbook = RUNBOOK.read_text(encoding="utf-8")
    config = _config_assignments()

    def value(name: str) -> object:
        return _config_value(name, config)

    retired_names = sorted(name for name in config if name.startswith("RETIRED_"))
    assert retired_names == [
        "RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV",
        "RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV",
        "RETIRED_LOGIN_WINDOW_SECONDS_ENV",
    ]
    retired = {value(name) for name in retired_names}
    configured = {value(name) for name in config if name.endswith("_ENV")} - retired
    table = set(re.findall(r"^\| `(WMAH_VAULT_ADMIN_[A-Z_]+)` \|", readme, flags=re.MULTILINE))
    assert table == configured, (sorted(table - configured), sorted(configured - table))
    # Each retired name is still documented — as removed, and refused at start.
    assert f"`{value('RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV')}`, removed in kv#80" in readme
    assert (
        f"`{value('RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV')}` and "
        f"`{value('RETIRED_LOGIN_WINDOW_SECONDS_ENV')}`,\nremoved in kv#86"
    ) in readme
    # Start-up does refuse them: load_config calls the refusal with exactly those names.
    refused = [
        node.args[0].id
        for node in ast.walk(_function(ADMIN_SRC / "config.py", "load_config"))
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "_refuse_retired"
    ]
    assert refused == retired_names

    # The accepted risk and the one defence left, in both.
    assert "no limit on failed sign-ins (kv#86)" in readme
    # The ~80/s figure holds at the issued scrypt parameters, and since kv#85 the app
    # refuses a roster weaker than those — so the documents state the floor, with the
    # issued values taken from auth.py, and parse_operators does compare against them.
    issued = f"N={admin_auth.SCRYPT_N}, r={admin_auth.SCRYPT_R}, p={admin_auth.SCRYPT_P}"
    assert "a roster weaker than the issued parameters refuses to start (kv#85)" in " ".join(
        readme.split()
    )
    assert f"No entry may be weaker than the issued parameters ({issued}, kv#85)" in readme
    assert f"앱은 발급값({issued})보다 약한 매개변수의 목록으로는 기동을 거부한다(kv#85)" in runbook
    assert "(발급값보다 약한 목록은 기동 거부 — kv#85. 동시 4, 조용한 4-CPU 호스트 기준 초당 약 80회가 상한)" in runbook
    floor_names = {
        node.id for node in ast.walk(_function(ADMIN_SRC / "auth.py", "parse_operators"))
        if isinstance(node, ast.Name)
    }
    assert {"SCRYPT_N", "SCRYPT_R", "SCRYPT_P"} <= floor_names
    # Passwords set under the old 5-per-15-minutes cap face millions of guesses a day
    # from this version: the upgrade step that re-issues them (PR #87 1R condition 1).
    assert (
        "**이 버전으로 올리기 전에, 무작위로 만들지 않은 기존 운영자 비밀번호는 다시 발급한다.**"
        in runbook.split("## 2. 운영자 자격", 1)[1].split("\n## ", 1)[0]
    )
    assert "The password's own\n  strength — random and long — is the defence" in readme
    assert "**로그인 실패를 잠그지 않는다**(kv#86" in runbook
    assert "**비밀번호의 강도가 유일한 방어다**" in runbook
    assert "**비밀번호는 무작위로, 최소 길이보다 길게 만든다.**" in runbook
    # The no-oracle claim, in both.
    assert "is answered exactly like one" in readme
    assert "없는 ID 도 있는 ID 와 똑같이 답한다" in runbook
    for doc in (readme, runbook):
        assert "SNAT" in doc
    # The dummy the runbook names is the one verify_password uses; the roster rule it states
    # is parse_operators' (exercised in tests/unit/test_admin_auth.py).
    assert "`dummy_operator`" in runbook
    verify_calls = {
        node.func.id for node in ast.walk(_function(ADMIN_SRC / "auth.py", "verify_password"))
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
    }
    assert "dummy_operator" in verify_calls
    assert "a roster that mixes them refuses to start" in readme
    assert "섞이면\n  앱이 기동을 거부한다" in runbook


def test_vault_admin_docs_state_the_busy_verify_gate_with_the_codes_numbers() -> None:
    """kv#80 1R info 2: anonymous attempts can fill the verify slots. The documents quote
    the slot count and the busy answer; both come from config.py."""
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    runbook = RUNBOOK.read_text(encoding="utf-8")
    config = _config_assignments()
    slots = _config_value("MAX_INFLIGHT_VERIFY", config)
    retry = _config_value("VERIFY_BUSY_RETRY_AFTER_SECONDS", config)
    assert "**Anyone can keep sign-in busy while they keep trying**" in readme
    assert f"At most {slots}\n  password checks run at once (`MAX_INFLIGHT_VERIFY`)" in readme
    assert f"`503 busy` with `Retry-After: {retry}`" in readme
    assert f"한 번에 {slots}개까지다(`admin/config.py` `MAX_INFLIGHT_VERIFY`)" in runbook
    assert f"`503 busy` 와 `retry-after: {retry}`" in runbook
