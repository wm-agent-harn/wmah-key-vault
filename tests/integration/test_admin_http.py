"""The vault admin app over real HTTP (kv#69).

Every test serves the real app with uvicorn on 127.0.0.1 and talks to it with httpx, and
runs twice through the `backend` fixture: once on the repo's FakeRedis, once on a docker
Redis with real ACLs (WMAH_REQUIRE_REDIS=1 makes a missing docker a failure, not a skip).
Audit expectations are read from the Redis stream itself — the record a reveal must not
proceed without.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import secrets
import statistics
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("psycopg")

import httpx  # noqa: E402
from starlette.middleware.gzip import GZipMiddleware  # noqa: E402

from tests.integration._admin_harness import (  # noqa: E402,F401
    KEY_PREFIX,
    OPERATOR,
    OPERATOR_PASSWORD,
    OTHER_OPERATOR,
    OTHER_OPERATOR_PASSWORD,
    SESSION_KEY,
    AdminClient,
    FakeBackend,
    admin_config,
    backend,
    install_dev_master_key,
    no_plaintext,
    real_redis_urls,
    running_app,
    secret_url,
    serve,
)
from wm_runtime_vault.admin import auth  # noqa: E402
from wm_runtime_vault.admin.app import _relative_location, create_app  # noqa: E402
from wm_runtime_vault.admin.audit_pg import AuditCursor  # noqa: E402
from wm_runtime_vault.admin.config import (  # noqa: E402
    API_PREFIX,
    AUDIT_BUCKET_MIN_SECONDS,
    AUDIT_BUCKETS_MAX,
    BASE_PATH,
    COOKIE_SECURE_ENV,
    CSRF_HEADER_NAME,
    DATABASE_URL_ENV,
    DEFAULT_SESSION_TTL_SECONDS,
    DEV_KEY_ENV,
    LOGIN_BODY_MAX_BYTES,
    LOGIN_PATH,
    LOGOUT_PATH,
    MASTER_KEY_FILE_ENV,
    OPERATORS_ENV,
    REQUEST_BODY_MAX_BYTES,
    SECRET_VALUE_MAX_BYTES,
    SESSION_COOKIE_NAME,
    SESSION_PATH,
    UI_CACHE_CONTROL,
    UI_DIST_ENV,
    UI_HASHED_CACHE_CONTROL,
    UI_HASHED_DIR,
)
from wm_runtime_vault.store import REVEAL_REASON_MAX_LENGTH  # noqa: E402

PATH = "dev/wmah-demo/API_TOKEN"
OTHER_PATH = "dev/wmah-batch/DSN"
OWN_PATH = "dev/wmah-vault-admin/WMAH_VAULT_ADMIN_SESSION_KEY"
VALUE_V1 = "CANARY-admin-http-v1"
VALUE_V2 = "CANARY-admin-http-v2"
OTHER_VALUE = "CANARY-admin-http-other"
REASON = "INC-2001 verify the rotated token"
INVENTORY = f"{API_PREFIX}/inventory"
SECRETS = f"{API_PREFIX}/secrets"
AUDIT = f"{API_PREFIX}/audit"
AUDIT_PATH_SERIES = f"{API_PREFIX}/audit/path-series"
OVERVIEW = f"{API_PREFIX}/overview"
KEYED = {DEV_KEY_ENV: "1"}


@pytest.fixture
def master_key(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> bytes:
    return install_dev_master_key(tmp_path / "home", monkeypatch)


def _seed(backend: object, master_key: bytes) -> None:
    backend.seed(master_key, PATH, VALUE_V1, "v1", activate=True)  # type: ignore[attr-defined]
    backend.seed(master_key, PATH, VALUE_V2, "v2", activate=False)  # type: ignore[attr-defined]
    backend.seed(master_key, OTHER_PATH, OTHER_VALUE, "b1", activate=False)  # type: ignore[attr-defined]


# --- authentication ---------------------------------------------------------------------------


def test_every_api_and_auth_route_refuses_a_request_without_a_session(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    with running_app(backend, monkeypatch, **KEYED) as client:
        before_entries, before = backend.entries(), backend.snapshot()
        for method, path, body in [
            ("GET", SESSION_PATH, None),
            ("POST", LOGOUT_PATH, None),
            ("GET", INVENTORY, None),
            ("GET", secret_url(PATH), None),
            ("GET", AUDIT, None),
            ("GET", OVERVIEW, None),
            ("POST", SECRETS, {"path": PATH, "value": "CANARY-unauth", "activate": True}),
            ("POST", secret_url(PATH, "/activate"), {"version": "v2"}),
            ("POST", secret_url(PATH, "/deactivate"), None),
            ("POST", secret_url(PATH, "/reveal"), {"reason": REASON}),
            ("GET", f"{API_PREFIX}/no-such-route", None),
        ]:
            response = client.request(method, path, json=body)
            assert response.status_code == 401, (method, path, response.text)
            assert response.json()["error"] == "unauthenticated"
            assert response.headers["cache-control"] == "no-store"
            no_plaintext(response.text, VALUE_V1, VALUE_V2)
        # Refused before FastAPI reads the body: malformed JSON is still a 401, not a 422.
        malformed = client.post(SECRETS, content=b'{"path": ', headers={"content-type": "application/json"})
        assert malformed.status_code == 401
        assert backend.entries() == before_entries
        assert backend.snapshot() == before


def test_a_tampered_expired_or_foreign_session_is_refused(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    with running_app(backend, monkeypatch) as client:
        client.signed_in()
        live = client.cookie
        assert live is not None
        _payload, signature = live.split(".")
        now = int(time.time())
        forged = base64.urlsafe_b64encode(f"{OTHER_OPERATOR}|9999999999".encode()).decode().rstrip("=")
        cases = {
            "payload swapped under a valid signature": f"{forged}.{signature}",
            "expired": auth.sign_session(SESSION_KEY, OPERATOR, now - 1),
            "signed with another key": auth.sign_session(
                "a-completely-different-key-of-sufficient-length", OPERATOR, now + 600
            ),
            # The name carries the payload separator; the signature is genuine.
            "separator in the name": auth.sign_session(SESSION_KEY, "alice|x", now + 600),
            "no signature": live.split(".")[0],
        }
        # Control: the live cookie is accepted, so each refusal below is about its case.
        assert client.get(SESSION_PATH).status_code == 200
        for label, cookie in cases.items():
            response = client.get(SESSION_PATH, headers={"cookie": f"{SESSION_COOKIE_NAME}={cookie}"})
            assert response.status_code == 401, label


def test_a_session_of_an_operator_removed_from_the_list_is_refused(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    # The same session key on both sides of the "restart", so bob's signature still
    # verifies: only the operator list can end his session (review 1R condition 1).
    _seed(backend, master_key)
    alice_only = auth.format_operator(OPERATOR, OPERATOR_PASSWORD)
    with running_app(backend, monkeypatch, **KEYED) as before_restart:
        alice = AdminClient(before_restart.base_url).signed_in()
        bob = AdminClient(before_restart.base_url).signed_in(OTHER_OPERATOR, OTHER_OPERATOR_PASSWORD)
        assert bob.post(secret_url(PATH, "/reveal"), json={"reason": REASON}).status_code == 200
    with running_app(backend, monkeypatch, **KEYED, **{OPERATORS_ENV: alice_only}) as after:
        removed = AdminClient(after.base_url)
        removed.cookie, removed.csrf = bob.cookie, bob.csrf
        before_entries = backend.entries()
        refused = [
            removed.get(SESSION_PATH),
            removed.get(INVENTORY),
            removed.post(secret_url(PATH, "/reveal"), json={"reason": REASON}),
        ]
        for response in refused:
            assert response.status_code == 401, response.text
            assert response.json()["error"] == "unauthenticated"
            no_plaintext(response.text, VALUE_V1, VALUE_V2)
        assert backend.entries() == before_entries
        # Control: alice's session from the same key still works after the same restart.
        kept = AdminClient(after.base_url)
        kept.cookie, kept.csrf = alice.cookie, alice.csrf
        assert kept.get(SESSION_PATH).status_code == 200
        assert kept.get(INVENTORY).status_code == 200


def test_sign_in_issues_a_session_cookie_scoped_to_this_app(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    with running_app(backend, monkeypatch) as client:
        response = client.login()
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-store"
        header = response.headers["set-cookie"]
        name = header.split("=", 1)[0]
        attributes = [part.strip().lower() for part in header.split(";")[1:]]
        assert name == SESSION_COOKIE_NAME and not name.startswith("__")
        assert "httponly" in attributes
        assert "samesite=strict" in attributes
        assert f"path={BASE_PATH}" in attributes
        assert f"max-age={DEFAULT_SESSION_TTL_SECONDS}" in attributes
        # No Domain, and no Secure unless COOKIE_SECURE_ENV says so (the next test): WebKit
        # drops a Secure cookie over the tunnel's plain http://localhost (kv#80).
        assert "secure" not in attributes
        assert not any(attribute.startswith("domain=") for attribute in attributes)
        body = response.json()
        assert body["user"] == OPERATOR and body["key_prefix"] == KEY_PREFIX and body["csrf"]
        session = client.get(SESSION_PATH)
        assert session.json() == body


def test_the_session_body_serves_the_audit_bucket_limits_without_reading_redis(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    # kv#112: the UI takes the histogram's limits from the backend that enforces them on
    # GET /audit/buckets, once per sign-in, instead of restating them.
    limits = {"bucket_min_seconds": AUDIT_BUCKET_MIN_SECONDS, "buckets_max": AUDIT_BUCKETS_MAX}
    with running_app(backend, monkeypatch) as client:
        before = (backend.entries(), backend.snapshot())
        login = client.login()
        session = client.get(SESSION_PATH)
        after = (backend.entries(), backend.snapshot())
    assert login.status_code == 200, login.text
    assert session.status_code == 200, session.text
    assert login.json()["audit_limits"] == limits
    assert session.json()["audit_limits"] == limits
    # Nothing written or recorded; on the fake, no Redis client was even created.
    assert after == before
    if isinstance(backend, FakeBackend):
        assert backend.clients == []


@pytest.mark.parametrize(("setting", "secure"), [(None, False), ("0", False), ("1", True)])
def test_the_cookie_secure_setting_decides_secure_on_sign_in_and_sign_out(
    monkeypatch: pytest.MonkeyPatch, setting: str | None, secure: bool
) -> None:
    # The public-port deployment sets 1: cookies are not isolated by port (RFC 6265 §8.5),
    # so without Secure a plain-http request to the public host name would carry the
    # session. Unset stays off for the tunnel's sake (DEFAULT_COOKIE_SECURE).
    with running_app(FakeBackend(), monkeypatch, **{COOKIE_SECURE_ENV: setting}) as client:
        signed_in = client.login()
        assert signed_in.status_code == 200, signed_in.text
        signed_out = client.post(LOGOUT_PATH)
        assert signed_out.status_code == 204, signed_out.text
    for response in (signed_in, signed_out):
        attributes = [p.strip().lower() for p in response.headers["set-cookie"].split(";")[1:]]
        assert ("secure" in attributes) is secure, attributes
        assert {"httponly", "samesite=strict", f"path={BASE_PATH}"} <= set(attributes)


def test_a_wrong_password_and_an_unknown_operator_are_refused_alike(
    backend, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    wrong_password = "not the password, CANARY-pw"
    with running_app(backend, monkeypatch) as client:
        wrong = client.login(OPERATOR, wrong_password)
        unknown = client.login("mallory", OPERATOR_PASSWORD)
    for response in (wrong, unknown):
        assert response.status_code == 401
        assert "set-cookie" not in response.headers
    assert wrong.json() == unknown.json()
    failures = [r for r in caplog.records if r.getMessage() == "vault_admin_login_failure"]
    assert [(r.vault_admin_user, r.vault_admin_reason) for r in failures] == [
        (OPERATOR, "invalid_credentials"),
        ("mallory", "invalid_credentials"),
    ]
    for record in caplog.records:
        assert wrong_password not in str(record.__dict__)
        assert OPERATOR_PASSWORD not in str(record.__dict__)


def test_sign_out_clears_the_cookie_on_the_apps_path(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    with running_app(backend, monkeypatch) as client:
        client.signed_in()
        response = client.post(LOGOUT_PATH)
        assert response.status_code == 204
        attributes = [p.strip().lower() for p in response.headers["set-cookie"].split(";")]
        assert attributes[0] == f"{SESSION_COOKIE_NAME}=\"\"" or attributes[0] == f"{SESSION_COOKIE_NAME}="
        assert "max-age=0" in attributes and f"path={BASE_PATH}" in attributes


# --- CSRF and Host ---------------------------------------------------------------------------


def test_every_state_changing_route_requires_the_sessions_csrf_token(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    with running_app(backend, monkeypatch, **KEYED) as alice:
        alice.signed_in()
        bob = AdminClient(alice.base_url).signed_in(OTHER_OPERATOR, OTHER_OPERATOR_PASSWORD)
        routes = [
            (SECRETS, {"path": PATH, "value": "CANARY-csrf-write", "activate": False}),
            (secret_url(PATH, "/activate"), {"version": "v2"}),
            (secret_url(PATH, "/reveal"), {"reason": REASON}),
            # After reveal in the control pass below: it reads the active version.
            (secret_url(PATH, "/deactivate"), None),
            (LOGOUT_PATH, None),
        ]
        before_entries, before = backend.entries(), backend.snapshot()
        for path, body in routes:
            for label, headers in (
                ("missing", {}),
                ("wrong", {CSRF_HEADER_NAME: "A" * 43}),
                ("another session's", {CSRF_HEADER_NAME: bob.csrf}),
            ):
                response = alice.post(path, json=body, headers=headers, with_csrf=False)
                assert response.status_code == 403, (label, path, response.text)
                assert response.json()["error"] == "csrf_token_invalid"
                no_plaintext(response.text, VALUE_V1, VALUE_V2, "CANARY-csrf-write")
        assert backend.entries() == before_entries
        assert backend.snapshot() == before
        # Control: the same requests carrying the session's own token pass the gate.
        for path, body in routes:
            response = alice.post(path, json=body)
            assert response.status_code in (200, 204), (path, response.text)


def test_a_request_naming_a_non_loopback_host_is_refused(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    with running_app(backend, monkeypatch) as client:
        client.signed_in()
        port = client.base_url.rsplit(":", 1)[1]
        for host in (
            f"evil.example:{port}",
            "evil.example",
            f"127.0.0.1.evil.example:{port}",
            f"localhost.evil.example:{port}",
            f"[::2]:{port}",
            f"localhost:{port}@evil.example",
            f"localhost:{port}:{port}",
        ):
            for method, path, body in (
                ("GET", SESSION_PATH, None),
                ("POST", LOGIN_PATH, {"user": OPERATOR, "password": OPERATOR_PASSWORD}),
                ("GET", INVENTORY, None),
            ):
                response = client.request(method, path, json=body, headers={"host": host})
                assert response.status_code == 400, (host, path, response.status_code)
                assert response.json()["error"] == "host_not_allowed"
        # The hostname decides, never the port: the operator picks the tunnel's local port.
        for host in ("localhost:18443", f"127.0.0.1:{port}", "[::1]:9", "LOCALHOST:1", "localhost"):
            assert client.get(SESSION_PATH, headers={"host": host}).status_code == 200, host


# --- sign-in without a lock (kv#86) ------------------------------------------------------------

# More failures than any limit this app ever had (5 per account, 20 across accounts): a lock
# that came back at either old default would refuse the right password after them.
FAILURES_PAST_ANY_OLD_LIMIT = 25


def test_failed_sign_ins_never_lock_an_account(backend, monkeypatch: pytest.MonkeyPatch) -> None:
    """kv#86: failed sign-ins are not limited. However many wrong passwords an account
    takes — under its own name or spread over others — the right one signs in, and nothing
    answers 429."""
    with running_app(backend, monkeypatch) as client:
        statuses = [
            client.login(OPERATOR, f"wrong-{attempt}").status_code
            for attempt in range(FAILURES_PAST_ANY_OLD_LIMIT)
        ]
        statuses += [
            client.login(f"guess-{n}", "wrong").status_code
            for n in range(FAILURES_PAST_ANY_OLD_LIMIT)
        ]
        assert set(statuses) == {401}, sorted(set(statuses))
        signed_in = client.login()
        assert signed_in.status_code == 200, signed_in.text
        assert "retry-after" not in signed_in.headers


def test_an_unknown_name_is_answered_exactly_like_an_operator(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No name oracle (kv#80): an attacker who can try passwords against any name must not
    learn from the answers or the time taken which names are operators."""
    attempts = 6
    with running_app(backend, monkeypatch) as client:
        rounds: dict[str, list[tuple[httpx.Response, float]]] = {
            OPERATOR: [], "no-such-operator": []
        }
        # Alternating, so a warm-up cost on the first requests lands on both names.
        for attempt in range(attempts):
            for user, answers in rounds.items():
                started = time.perf_counter()
                response = client.login(user, f"wrong-{attempt}")
                answers.append((response, time.perf_counter() - started))
    known, unknown = rounds[OPERATOR], rounds["no-such-operator"]
    assert [r.status_code for r, _ in known] == [401] * attempts
    for (k, _), (u, _) in zip(known, unknown):
        assert u.status_code == k.status_code
        assert u.content == k.content
        # Every header but the clock's own is the same, set-cookie (absent) included.
        assert {n: v for n, v in u.headers.items() if n != "date"} == {
            n: v for n, v in k.headers.items() if n != "date"
        }
    # Each refused check ran scrypt, against a dummy credential for the unknown name. A
    # short cut for unknown names would answer in a fraction of the time.
    known_time = statistics.median(t for _, t in known)
    unknown_time = statistics.median(t for _, t in unknown)
    assert 0.5 < unknown_time / known_time < 2.0, (unknown_time, known_time)


def test_an_operators_sign_in_between_failures_leaves_both_names_answering_alike(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The kv#80 1R repro, kept: failures on a known and an unknown name, the operator signs
    in, then more failures on each. Nothing the operator does may set the two apart."""
    unknown = "no-such-operator"
    with running_app(backend, monkeypatch) as client:
        for attempt in range(4):
            for user in (OPERATOR, unknown):
                assert client.login(user, f"parked-{attempt}").status_code == 401, user
        assert client.login().status_code == 200  # the operator's own sign-in
        answers: dict[str, list[httpx.Response]] = {OPERATOR: [], unknown: []}
        for attempt in range(2):
            for user, responses in answers.items():
                responses.append(client.login(user, f"probe-{attempt}"))
    for known, other in zip(answers[OPERATOR], answers[unknown]):
        assert (known.status_code, other.status_code) == (401, 401)
        assert known.content == other.content


# What JSON can carry and strict UTF-8 cannot encode: a high and a low half of a pair, alone.
LONE_SURROGATES = ("\ud800", "\udc80")


def _login_as_json_text(client: AdminClient, user: str, password: str) -> httpx.Response:
    # json.dumps writes a lone surrogate as the escape \ud800 — valid JSON in ASCII — and the
    # app's json.loads turns it back into the lone code point.
    body = json.dumps({"user": user, "password": password}).encode("ascii")
    return client.request(
        "POST", LOGIN_PATH, content=body, headers={"content-type": "application/json"},
        with_session=False,
    )


def test_a_lone_surrogate_in_the_password_or_name_is_answered_like_a_wrong_password(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    """kv#84: text that strict UTF-8 cannot encode answered 500. It must answer exactly as a
    wrong password does — 401, the same body and headers — after the same scrypt check, for
    an operator's name and an unknown one, in the password or in the name."""
    cases = [
        (user, password)
        for surrogate in LONE_SURROGATES
        for user, password in (
            (OPERATOR, f"wrong{surrogate}"),
            (OPERATOR, f"{OPERATOR_PASSWORD}{surrogate}"),  # the right password, plus one
            ("no-such-operator", f"wrong{surrogate}"),
            (f"{OPERATOR}{surrogate}", "wrong"),
            (surrogate, surrogate),
        )
    ]
    baseline: list[tuple[httpx.Response, float]] = []
    answers: dict[tuple[str, str], list[tuple[httpx.Response, float]]] = {c: [] for c in cases}
    with running_app(backend, monkeypatch) as client:
        # Alternating, so a warm-up cost on the first requests lands on every case.
        for attempt in range(3):
            for case, recorded in [((OPERATOR, f"wrong-{attempt}"), baseline), *answers.items()]:
                started = time.perf_counter()
                response = _login_as_json_text(client, *case)
                recorded.append((response, time.perf_counter() - started))
    reference = baseline[0][0]
    assert reference.status_code == 401

    def headers(response: httpx.Response) -> dict[str, str]:
        return {name: value for name, value in response.headers.items() if name != "date"}

    statuses = [response.status_code for recorded in answers.values() for response, _ in recorded]
    assert statuses.count(500) == 0 and set(statuses) == {401}, sorted(set(statuses))
    baseline_time = statistics.median(t for _, t in baseline)
    for case, recorded in answers.items():
        for response, _ in recorded:
            assert response.content == reference.content, case
            assert headers(response) == headers(reference), case
        # The scrypt check still ran: a short cut would answer in a fraction of the time.
        ratio = statistics.median(t for _, t in recorded) / baseline_time
        assert 0.5 < ratio < 2.0, (case, ratio)


def test_a_sign_in_that_is_not_json_is_refused_before_it_is_checked(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    # text/plain, urlencoded and multipart are what a page on another site can make an
    # operator's browser send without a preflight. Such a sign-in is refused before the
    # password is looked at: even the right one does not sign in (kv#86 kept this with no
    # lock left to protect — app.py login says what it still stops).
    right = json.dumps({"user": OPERATOR, "password": OPERATOR_PASSWORD}).encode()
    with running_app(backend, monkeypatch) as client:
        for content_type in (
            "text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded",
            "multipart/form-data; boundary=x", None,
        ):
            headers = {} if content_type is None else {"content-type": content_type}
            response = client.request(
                "POST", LOGIN_PATH, content=right, headers=headers, with_session=False
            )
            assert response.status_code == 415, content_type
            assert response.json()["error"] == "unsupported_media_type"
            assert "set-cookie" not in response.headers
        # Control: the same body as JSON signs in — media-type parameters and case accepted.
        accepted = client.request(
            "POST", LOGIN_PATH, content=right,
            headers={"content-type": "Application/JSON; charset=utf-8"}, with_session=False,
        )
        assert accepted.status_code == 200, accepted.text


def test_concurrent_password_checks_are_capped(backend, monkeypatch: pytest.MonkeyPatch) -> None:
    # An expensive (but valid) credential keeps each check in flight long enough to overlap.
    n, r, p = 2**16, 8, 1
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        b"slow password, test only", salt=salt, n=n, r=r, p=p,
        maxmem=auth.scrypt_maxmem(n, r, p), dklen=32,
    )
    line = f"slow:scrypt${n}${r}${p}${auth.b64url_encode(salt)}${auth.b64url_encode(digest)}"
    with running_app(backend, monkeypatch, **{OPERATORS_ENV: line}) as client:

        async def burst() -> list[httpx.Response]:
            async with httpx.AsyncClient(timeout=60.0) as http:
                return await asyncio.gather(
                    *(
                        http.post(f"{client.base_url}{LOGIN_PATH}", json={"user": "slow", "password": "wrong"})
                        for _ in range(16)
                    )
                )

        responses = asyncio.run(burst())
    statuses = sorted(response.status_code for response in responses)
    busy = [response for response in responses if response.status_code == 503]
    assert busy and 401 in statuses and set(statuses) <= {401, 503}, statuses
    for response in busy:
        assert response.json()["error"] == "busy"
        assert response.headers["retry-after"] == "1"


# --- keyless metadata --------------------------------------------------------------------------


def test_inventory_lists_every_path_and_version_without_the_key_and_records_the_reader(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    with running_app(backend, monkeypatch) as client:  # no key opt-in
        client.signed_in()
        before = len(backend.entries())
        response = client.get(INVENTORY)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    no_plaintext(response.text, VALUE_V1, VALUE_V2, OTHER_VALUE)
    body = response.json()
    assert body["key_prefix"] == KEY_PREFIX
    by_path = {secret["path"]: secret for secret in body["secrets"]}
    assert sorted(by_path) == sorted([PATH, OTHER_PATH])
    demo = by_path[PATH]
    assert (demo["env"], demo["service"], demo["secret_name"]) == ("dev", "wmah-demo", "API_TOKEN")
    assert demo["active_version"] == "v1" and demo["activated_by"] == "seed"
    assert demo["key_id"] == "runtime-vault-primary" and demo["own_secret"] is False
    assert [(v["version"], v["is_active"]) for v in demo["versions"]] == [("v1", True), ("v2", False)]
    assert by_path[OTHER_PATH]["active_version"] is None
    new = backend.entries()[before:]
    # One list, then one inspect per path — the whole disclosure is on record.
    assert [(e["event_type"], e["operation"]) for e in new] == [
        ("read_access", "list"),
        ("read_access", "inspect"),
        ("read_access", "inspect"),
    ]
    assert {e["secret_path"] for e in new[1:]} == {PATH, OTHER_PATH}
    for entry in new:
        assert entry["actor"] == OPERATOR
        assert entry["provenance"] == "admin_ui"
        assert entry["can_decrypt"] == "false"


def test_secret_detail_shows_one_path_and_404s_an_absent_one(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    with running_app(backend, monkeypatch) as client:
        client.signed_in()
        detail = client.get(secret_url(PATH))
        absent = client.get(secret_url("dev/wmah-demo/NEVER_WRITTEN"))
        blank = client.get(f"{API_PREFIX}/secrets/dev/%20/API_TOKEN")
    assert detail.status_code == 200
    assert detail.json()["active_version"] == "v1"
    assert [v["version"] for v in detail.json()["versions"]] == ["v1", "v2"]
    no_plaintext(detail.text, VALUE_V1, VALUE_V2)
    assert absent.status_code == 404 and absent.json()["error"] == "not_found"
    assert blank.status_code == 400 and blank.json()["error"] == "invalid_path"


# --- the master-key opt-in ---------------------------------------------------------------------


def test_without_the_key_opt_in_only_write_activate_deactivate_and_reveal_are_refused(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    # The dev key IS in place under HOME: only the absent opt-in stands between it and the app.
    with running_app(backend, monkeypatch) as client:
        client.signed_in()
        before_entries, before = backend.entries(), backend.snapshot()
        refused = [
            client.post(SECRETS, json={"path": PATH, "value": "CANARY-keyless", "activate": True}),
            client.post(secret_url(PATH, "/activate"), json={"version": "v2"}),
            client.post(secret_url(PATH, "/deactivate")),
            client.post(secret_url(PATH, "/reveal"), json={"reason": REASON}),
        ]
        for response in refused:
            assert response.status_code == 503, response.text
            assert response.json()["error"] == "master_key_disabled"
            no_plaintext(response.text, VALUE_V1, VALUE_V2)
        # Nothing was attempted, so nothing was recorded either.
        assert backend.snapshot() == before
        assert backend.entries() == before_entries
        assert client.get(INVENTORY).status_code == 200
        assert client.get(secret_url(PATH)).status_code == 200


@pytest.mark.parametrize("source", ["dev opt-in without a key file", "key file outside the credential dirs"])
def test_a_configured_key_that_cannot_be_loaded_refuses_the_same_four(
    backend, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, source: str
) -> None:
    seed_key = secrets.token_bytes(32)
    _seed(backend, seed_key)
    monkeypatch.setenv("HOME", str(tmp_path / "home-without-a-key"))
    if source.startswith("dev"):
        env = {DEV_KEY_ENV: "1"}
    else:
        stray = tmp_path / "stray.key"
        stray.write_bytes(seed_key)
        env = {MASTER_KEY_FILE_ENV: str(stray)}
    with running_app(backend, monkeypatch, **env) as client:
        client.signed_in()
        before_entries, before = backend.entries(), backend.snapshot()
        for response in (
            client.post(SECRETS, json={"path": PATH, "value": "CANARY-nokey", "activate": True}),
            client.post(secret_url(PATH, "/activate"), json={"version": "v2"}),
            client.post(secret_url(PATH, "/deactivate")),
            client.post(secret_url(PATH, "/reveal"), json={"reason": REASON}),
        ):
            assert response.status_code == 503, response.text
            assert response.json()["error"] == "master_key_unavailable"
            assert str(tmp_path) not in response.text
        assert backend.snapshot() == before
        assert backend.entries() == before_entries
        assert client.get(INVENTORY).status_code == 200


# --- writes and activation ----------------------------------------------------------------------


def test_write_then_switch_and_roll_back_the_active_version(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        before = len(backend.entries())
        first = client.post(SECRETS, json={"path": PATH, "value": VALUE_V1, "activate": True})
        second = client.post(SECRETS, json={"path": PATH, "value": VALUE_V2})
        for response in (first, second):
            assert response.status_code == 200, response.text
            assert response.json()["restart_required"] is False
            no_plaintext(response.text, VALUE_V1, VALUE_V2)
        v1, v2 = first.json()["version"], second.json()["version"]
        assert first.json()["is_active"] is True and second.json()["is_active"] is False
        switched = client.post(secret_url(PATH, "/activate"), json={"version": v2})
        rolled_back = client.post(secret_url(PATH, "/activate"), json={"version": v1})
        assert switched.status_code == 200 and switched.json()["version"] == v2
        assert rolled_back.status_code == 200 and rolled_back.json()["version"] == v1
        assert rolled_back.json()["activated_by"] == OPERATOR
        assert client.get(secret_url(PATH)).json()["active_version"] == v1
        missing = client.post(secret_url(PATH, "/activate"), json={"version": "rv_missing"})
        assert missing.status_code == 404
    lifecycle = [
        (e["event_type"], e["version"], e.get("prior_active_version"))
        for e in backend.entries()[before:]
        if e["event_type"] != "read_access"
    ]
    assert lifecycle == [
        ("secret_write", v1, None),
        ("secret_activate", v1, None),
        ("secret_write", v2, None),
        ("secret_activate", v2, v1),
        ("secret_activate", v1, v2),
    ]
    for entry in backend.entries()[before:]:
        assert entry["actor"] == OPERATOR and entry["provenance"] == "admin_ui"
        for value in entry.values():
            assert VALUE_V1 not in value and VALUE_V2 not in value


def test_writes_to_the_apps_own_secrets_report_that_a_restart_applies_them(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        own = client.post(SECRETS, json={"path": OWN_PATH, "value": "CANARY-own"})
        activated = client.post(secret_url(OWN_PATH, "/activate"), json={"version": own.json()["version"]})
        other = client.post(SECRETS, json={"path": PATH, "value": VALUE_V1, "activate": True})
    assert own.status_code == 200 and own.json()["restart_required"] is True
    assert activated.status_code == 200 and activated.json()["restart_required"] is True
    assert other.status_code == 200 and other.json()["restart_required"] is False


# --- switching a path off (kv#90) ---------------------------------------------------------------


def test_deactivate_switches_the_path_off_and_activate_turns_it_back_on(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        mark = len(backend.entries())
        response = client.post(secret_url(PATH, "/deactivate"))
        assert response.status_code == 200, response.text
        assert response.json() == {"path": PATH, "prior_active_version": "v1"}
        no_plaintext(response.text, VALUE_V1, VALUE_V2)
        detail = client.get(secret_url(PATH)).json()
        assert detail["active_version"] is None
        assert [v["version"] for v in detail["versions"]] == ["v1", "v2"]
        reactivated = client.post(secret_url(PATH, "/activate"), json={"version": "v1"})
        assert reactivated.status_code == 200, reactivated.text
        assert client.get(secret_url(PATH)).json()["active_version"] == "v1"
    lifecycle = [e for e in backend.entries()[mark:] if e["event_type"] != "read_access"]
    assert [(e["event_type"], e.get("prior_active_version")) for e in lifecycle] == [
        ("secret_deactivate", "v1"),
        ("secret_activate", None),
    ]
    deactivated = lifecycle[0]
    assert deactivated["secret_path"] == PATH
    assert deactivated["actor"] == OPERATOR and deactivated["provenance"] == "admin_ui"
    assert "active_version" not in deactivated


@pytest.mark.parametrize(
    "url",
    [
        secret_url(OWN_PATH, "/deactivate"),
        # Judged on the canonical segment, as restart_required is: padding is not a way past.
        f"{API_PREFIX}/secrets/dev/%20wmah-vault-admin%20/WMAH_VAULT_ADMIN_SESSION_KEY/deactivate",
    ],
    ids=["own-secret", "own-secret-padded"],
)
def test_deactivate_refuses_the_apps_own_secrets_with_nothing_written_or_recorded(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes, url: str
) -> None:
    backend.seed(master_key, OWN_PATH, "CANARY-own", "o1", activate=True)
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        before_entries, before = backend.entries(), backend.snapshot()
        response = client.post(url)
        assert response.status_code == 403, response.text
        assert response.json()["error"] == "own_secret_refused"
        assert backend.entries() == before_entries
        assert backend.snapshot() == before
        assert client.get(secret_url(OWN_PATH)).json()["active_version"] == "o1"


def test_deactivate_of_a_path_with_no_active_version_or_no_path_records_nothing(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        before_entries, before = backend.entries(), backend.snapshot()
        # OTHER_PATH holds a version that was never activated.
        inactive = client.post(secret_url(OTHER_PATH, "/deactivate"))
        absent = client.post(secret_url("dev/wmah-demo/NEVER_WRITTEN", "/deactivate"))
        assert inactive.status_code == 409, inactive.text
        assert inactive.json()["error"] == "no_active_version"
        assert absent.status_code == 404, absent.text
        assert absent.json()["error"] == "not_found"
        assert backend.entries() == before_entries
        assert backend.snapshot() == before


def test_write_refuses_an_empty_oversized_or_malformed_request(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        before = backend.snapshot()
        for body, status, code in (
            ({"path": PATH, "value": ""}, 400, "value_required"),
            ({"path": PATH, "value": "x" * (SECRET_VALUE_MAX_BYTES + 1)}, 413, "value_too_large"),
            ({"path": "dev/only-two", "value": "CANARY-path"}, 400, "invalid_path"),
            ({"path": PATH, "value": "CANARY-extra", "version": "v9"}, 422, "invalid_request"),
            ({"path": PATH, "value": "CANARY-flag", "activate": "yes"}, 422, "invalid_request"),
        ):
            response = client.post(SECRETS, json=body)
            assert response.status_code == status, (body.keys(), response.text[:200])
            assert response.json()["error"] == code
        assert backend.snapshot() == before
        # Control: the cap admits a value of exactly the maximum size.
        at_cap = client.post(SECRETS, json={"path": PATH, "value": "x" * SECRET_VALUE_MAX_BYTES})
        assert at_cap.status_code == 200, at_cap.text[:200]


def test_request_bodies_are_capped_before_they_are_read(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    json_header = {"content-type": "application/json"}
    with running_app(backend, monkeypatch) as client:
        declared = client.request(
            "POST", LOGIN_PATH, content=b"x" * (LOGIN_BODY_MAX_BYTES + 1),
            headers=json_header, with_session=False,
        )
        assert declared.status_code == 413
        streamed = client.request(
            "POST", LOGIN_PATH,
            content=iter([b"x" * LOGIN_BODY_MAX_BYTES, b"x"]),  # chunked: no Content-Length
            headers=json_header, with_session=False,
        )
        assert streamed.status_code == 413
        client.signed_in()
        api = client.post(SECRETS, content=b"x" * (REQUEST_BODY_MAX_BYTES + 1), headers=json_header)
        assert api.status_code == 413


# --- reveal ---------------------------------------------------------------------------------------


def test_reveal_discloses_after_exactly_one_authorized_audit_event(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        before = len(backend.entries())
        active = client.post(secret_url(PATH, "/reveal"), json={"reason": f"  {REASON} "})
        after_active = len(backend.entries())
        older = client.post(secret_url(PATH, "/reveal"), json={"reason": REASON, "version": "v2"})
    assert active.status_code == 200, active.text
    assert active.headers["cache-control"] == "no-store"
    assert active.json()["value"] == VALUE_V1
    assert (active.json()["version"], active.json()["is_active"]) == ("v1", True)
    assert older.status_code == 200 and older.headers["cache-control"] == "no-store"
    assert (older.json()["value"], older.json()["is_active"]) == (VALUE_V2, False)
    first = backend.entries()[before:after_active]
    assert len(first) == 1, first
    entry = first[0]
    assert entry["event_type"] == "read_access"
    assert entry["operation"] == "reveal"
    assert entry["outcome"] == "authorized"
    assert entry["actor"] == OPERATOR
    assert entry["reason"] == REASON
    assert entry["provenance"] == "admin_ui"
    assert (entry["secret_path"], entry["version"]) == (PATH, "v1")
    assert entry["can_decrypt"] == "true"
    second = backend.entries()[after_active:]
    assert [(e["operation"], e["version"], e["is_active_read"]) for e in second] == [
        ("reveal", "v2", "false")
    ]
    for audit_entry in first + second:
        for value in audit_entry.values():
            assert VALUE_V1 not in value and VALUE_V2 not in value


def test_reveal_of_a_missing_secret_or_version_records_nothing(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        before = backend.entries()
        for path, body in (
            (PATH, {"reason": REASON, "version": "v404"}),
            ("dev/wmah-demo/NEVER_WRITTEN", {"reason": REASON}),
        ):
            response = client.post(secret_url(path, "/reveal"), json=body)
            assert response.status_code == 404, response.text
            assert response.json()["error"] == "not_found"
            no_plaintext(response.text, VALUE_V1, VALUE_V2)
        assert backend.entries() == before


def test_reveal_requires_a_reason(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        before = backend.entries()
        for body, status, code in (
            ({}, 422, "invalid_request"),
            ({"reason": 42}, 422, "invalid_request"),
            ({"reason": "   "}, 400, "reason_invalid"),
            ({"reason": "x" * (REVEAL_REASON_MAX_LENGTH + 1)}, 400, "reason_invalid"),
        ):
            response = client.post(secret_url(PATH, "/reveal"), json=body)
            assert response.status_code == status, (body, response.text)
            assert response.json()["error"] == code
            no_plaintext(response.text, VALUE_V1)
        assert backend.entries() == before
        # Control: a reason of exactly the maximum length is accepted.
        at_cap = client.post(
            secret_url(PATH, "/reveal"), json={"reason": "x" * REVEAL_REASON_MAX_LENGTH}
        )
        assert at_cap.status_code == 200


def test_a_nul_in_any_text_that_reaches_the_audit_trail_is_refused_before_redis(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    # PostgreSQL text cannot hold U+0000, and one such audit field would stall the sink.
    # The app refuses it at its own edge; the store's refusal (PR #68) is a second layer.
    _seed(backend, master_key)
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        before_entries, before = backend.entries(), backend.snapshot()
        refusals = [
            (client.post(secret_url(PATH, "/reveal"), json={"reason": "INC-1\x00"}), "reason_invalid"),
            (client.post(secret_url(PATH, "/reveal"), json={"reason": REASON, "version": "v1\x00"}), "invalid_version"),
            (client.post(SECRETS, json={"path": "dev/wmah-demo/A\x00B", "value": "CANARY-nul"}), "invalid_path"),
            (client.post(secret_url(PATH, "/activate"), json={"version": "v\x002"}), "invalid_version"),
            (client.get(f"{API_PREFIX}/secrets/dev/wmah-demo/API%00TOKEN"), "invalid_path"),
            (
                client.post(
                    f"{API_PREFIX}/secrets/dev/wmah-demo/API%00TOKEN/reveal", json={"reason": REASON}
                ),
                "invalid_path",
            ),
            (client.post(f"{API_PREFIX}/secrets/dev/wmah-demo/API%00TOKEN/deactivate"), "invalid_path"),
            (client.get(AUDIT, params={"actor": "alice\x00"}), "invalid_filter"),
            (
                client.get(
                    AUDIT,
                    params={"cursor": AuditCursor(datetime.now(timezone.utc), "1-\x000").encode()},
                ),
                "invalid_cursor",
            ),
        ]
        for response, code in refusals:
            assert response.status_code == 400, (code, response.text)
            assert response.json()["error"] == code
            assert "\x00" not in response.text and "\\u0000" not in response.text
        assert backend.entries() == before_entries
        assert backend.snapshot() == before


def test_reveal_withholds_the_value_when_its_audit_record_cannot_be_written(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    _seed(backend, master_key)
    # This Redis account may read and write the vault keys but not the audit stream.
    with running_app(backend, monkeypatch, redis_user="nostream", **KEYED) as client:
        client.signed_in()
        # Precondition: the secret is readable here, so the refusal below is the stream's.
        assert client.get(secret_url(PATH)).status_code == 200
        before = backend.entries()
        response = client.post(secret_url(PATH, "/reveal"), json={"reason": REASON})
        assert response.status_code == 503, response.text
        assert response.json()["error"] == "audit_unavailable"
        no_plaintext(response.text, VALUE_V1, VALUE_V2)
        assert backend.entries() == before
        # The app keeps serving, on a freshly selected connection.
        assert client.get(secret_url(PATH)).status_code == 200
    if isinstance(backend, FakeBackend):
        assert backend.clients[0].closed, "the client behind the failed audit write was kept"
        assert len(backend.clients) == 2


# --- what never leaves the app --------------------------------------------------------------------


def test_validation_errors_never_echo_the_request(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes
) -> None:
    canary = "CANARY-422-never-echoed"
    _seed(backend, master_key)
    with running_app(backend, monkeypatch, **KEYED) as client:
        client.signed_in()
        responses = [
            # A missing field's `input` is the whole body, value included.
            client.post(SECRETS, json={"value": canary}),
            client.post(SECRETS, json={"path": PATH, "value": [canary]}),
            client.post(SECRETS, json={"path": PATH, "value": canary, "extra": canary}),
            client.post(secret_url(PATH, "/reveal"), json={"reason": [canary]}),
            client.post(secret_url(PATH, "/activate"), json={"version": {"v": canary}}),
            client.post(
                SECRETS,
                content=b'{"path": "dev/a/B", "value": "' + canary.encode() + b'"',
                headers={"content-type": "application/json"},
            ),
            client.get(AUDIT, params={"limit": canary}),
        ]
    for response in responses:
        assert response.status_code == 422, response.text
        assert canary not in response.text
        body = response.json()
        assert body["error"] == "invalid_request"
        assert all(set(item) == {"type", "loc", "msg"} for item in body["detail"])


def test_no_route_accepts_delete(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes, tmp_path: Path
) -> None:
    _seed(backend, master_key)
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html>ui</html>", encoding="utf-8")
    config = admin_config(
        monkeypatch, redis_url=backend.url(), **{**KEYED, UI_DIST_ENV: str(dist)}
    )
    app = create_app(config, redis_client_factory=backend.factory())
    for route in app.routes:
        assert "DELETE" not in (getattr(route, "methods", None) or set()), route
    with serve(app) as base_url:
        client = AdminClient(base_url).signed_in()
        before = backend.snapshot()
        for path in (
            LOGIN_PATH, SESSION_PATH, LOGOUT_PATH, INVENTORY, SECRETS, secret_url(PATH),
            secret_url(PATH, "/activate"), secret_url(PATH, "/deactivate"),
            secret_url(PATH, "/reveal"), AUDIT, AUDIT_PATH_SERIES, OVERVIEW,
            f"{BASE_PATH}/",
        ):
            response = client.request("DELETE", path)
            assert response.status_code == 405, (path, response.status_code)
        assert backend.snapshot() == before


def test_an_unmapped_failure_is_a_bare_500_logged_without_its_message(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    _seed(backend, master_key)
    backend.add_raw_path("dev/only-two-segments")  # an index entry no path rule accepts
    with running_app(backend, monkeypatch) as client:
        client.signed_in()
        response = client.get(INVENTORY)
    assert response.status_code == 500
    assert response.json()["error"] == "internal_error"
    records = [r for r in caplog.records if r.getMessage() == "vault_admin_unhandled_error"]
    assert len(records) == 1
    assert records[0].vault_admin_error_class == "ValueError"
    assert records[0].vault_admin_frames
    # No traceback — which would carry the exception's message — went to any handler.
    assert not any(record.exc_info for record in caplog.records)
    assert "not enough values to unpack" not in str([r.__dict__ for r in caplog.records])


# --- backends that are down, and the static UI (Redis behaviour does not matter here) ----------


def test_a_redis_account_that_cannot_confirm_the_master_role_is_refused(
    backend, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The CLI lets a lone candidate through when its ROLE probe fails; a long-lived app
    # cannot tell "role unknown" from "replica", so it refuses (review 1R condition 3).
    with running_app(backend, monkeypatch, redis_user="norole") as client:
        client.signed_in()
        before = backend.entries()
        response = client.get(INVENTORY)
        assert response.status_code == 503, response.text
        assert response.json()["error"] == "redis_unavailable"
        assert backend.entries() == before
    # Control: the same keys through an account that may run ROLE are served.
    with running_app(backend, monkeypatch) as client:
        client.signed_in()
        assert client.get(INVENTORY).status_code == 200


def test_an_unreachable_redis_is_a_503_that_names_no_endpoint(monkeypatch: pytest.MonkeyPatch) -> None:
    password = "CANARY-redis-password"
    config = admin_config(monkeypatch, redis_url=f"redis://rv_admin:{password}@127.0.0.1:1/0")
    with serve(create_app(config)) as base_url:
        client = AdminClient(base_url).signed_in()
        response = client.get(INVENTORY)
    assert response.status_code == 503
    assert response.json()["error"] == "redis_unavailable"
    assert password not in response.text and "127.0.0.1:1" not in response.text


def test_an_unreachable_audit_database_is_a_503_that_names_no_endpoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    password = "CANARY-pg-password"
    fake = FakeBackend()
    with running_app(
        fake, monkeypatch, **{DATABASE_URL_ENV: f"postgresql://wm_user:{password}@127.0.0.1:1/wm_db"}
    ) as client:
        client.signed_in()
        responses = [client.get(AUDIT), client.get(OVERVIEW)]
    for response in responses:
        assert response.status_code == 503
        assert response.json()["error"] == "audit_database_unavailable"
        assert password not in response.text
    assert fake.stream == [], "the overview read Redis although PostgreSQL had already failed"


def test_the_built_ui_is_served_at_the_base_path_only_when_configured(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html>UI-MARKER</html>", encoding="utf-8")
    with running_app(FakeBackend(), monkeypatch, **{UI_DIST_ENV: str(dist)}) as client:
        page = client.get(f"{BASE_PATH}/")
        assert page.status_code == 200 and "UI-MARKER" in page.text
        assert client.get(INVENTORY).status_code == 401  # the API stays behind the gate
    with running_app(FakeBackend(), monkeypatch) as client:
        assert client.get(f"{BASE_PATH}/").status_code == 404


# Big enough to be compressed, and to be read from disk in more than one piece.
UI_SCRIPT = "export const marker = 'UI-SCRIPT';\n" * 8_000
# Not a real font: bytes that gzip would shrink, so only the rule about fonts keeps them.
UI_FONT = b"wOF2" + b"\0" * 4_096


def _built_ui(tmp_path: Path) -> Path:
    """A dist shaped as Vite writes it: index.html, a public/ copy, hashed files in assets/."""
    dist = tmp_path / "dist"
    (dist / UI_HASHED_DIR).mkdir(parents=True)
    (dist / "index.html").write_text("<html>UI-MARKER</html>" + " " * 1_000, encoding="utf-8")
    (dist / "vite.svg").write_text("<svg>" + " " * 1_000 + "</svg>", encoding="utf-8")
    (dist / UI_HASHED_DIR / "index-A1.js").write_text(UI_SCRIPT, encoding="utf-8")
    (dist / UI_HASHED_DIR / "plex-B2.woff2").write_bytes(UI_FONT)
    return dist


def test_the_built_ui_is_gzipped_for_a_browser_that_takes_it_and_fonts_are_not(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    dist = _built_ui(tmp_path)
    with running_app(FakeBackend(), monkeypatch, **{UI_DIST_ENV: str(dist)}) as client:
        for path in ("/", "/vite.svg", f"/{UI_HASHED_DIR}/index-A1.js"):
            packed = client.get(f"{BASE_PATH}{path}", headers={"accept-encoding": "gzip"})
            plain = client.get(f"{BASE_PATH}{path}", headers={"accept-encoding": "identity"})
            assert packed.status_code == plain.status_code == 200, path
            assert packed.headers["content-encoding"] == "gzip", path
            assert "content-encoding" not in plain.headers, path
            # A cache between the two must not hand one browser the other's bytes.
            assert packed.headers["vary"] == plain.headers["vary"] == "Accept-Encoding", path
            assert packed.num_bytes_downloaded < plain.num_bytes_downloaded, path
            assert packed.content == plain.content, path
        font = client.get(
            f"{BASE_PATH}/{UI_HASHED_DIR}/plex-B2.woff2", headers={"accept-encoding": "gzip"}
        )
    assert font.status_code == 200
    assert "content-encoding" not in font.headers
    assert font.num_bytes_downloaded == len(UI_FONT) and font.content == UI_FONT


def test_a_browser_asks_for_the_page_every_time_and_keeps_its_hashed_files(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # Without a Cache-Control a browser guesses from Last-Modified (RFC 9111 §4.2.2), so a
    # page read before a deploy could still be shown after it.
    dist = _built_ui(tmp_path)
    with running_app(FakeBackend(), monkeypatch, **{UI_DIST_ENV: str(dist)}) as client:
        for path, kept in (
            ("/", UI_CACHE_CONTROL),
            ("/index.html", UI_CACHE_CONTROL),
            ("/vite.svg", UI_CACHE_CONTROL),
            (f"/{UI_HASHED_DIR}/index-A1.js", UI_HASHED_CACHE_CONTROL),
            (f"/{UI_HASHED_DIR}/plex-B2.woff2", UI_HASHED_CACHE_CONTROL),
        ):
            served = client.get(f"{BASE_PATH}{path}")
            assert served.status_code == 200, path
            assert served.headers["cache-control"] == kept, path
            # Weak: the gzipped bytes and the plain ones go by the same tag.
            assert served.headers["etag"].startswith('W/"'), path
            # Asked again with its tag: no body, and the same instruction.
            again = client.get(
                f"{BASE_PATH}{path}", headers={"if-none-match": served.headers["etag"]}
            )
            assert again.status_code == 304 and again.content == b"", path
            assert again.headers["cache-control"] == kept, path
        # A release replaces the page under the same name: its old tag gets the new page.
        before = client.get(f"{BASE_PATH}/")
        (dist / "index.html").write_text("<html>NEXT-RELEASE</html>", encoding="utf-8")
        after = client.get(f"{BASE_PATH}/", headers={"if-none-match": before.headers["etag"]})
        assert after.status_code == 200 and "NEXT-RELEASE" in after.text
        # A hashed file of another release is not there, and that answer is not kept.
        gone = client.get(f"{BASE_PATH}/{UI_HASHED_DIR}/index-Z9.js")
        assert gone.status_code == 404
        assert "immutable" not in gone.headers.get("cache-control", "")


def test_no_api_or_sign_in_response_is_compressed(
    backend, monkeypatch: pytest.MonkeyPatch, master_key: bytes, tmp_path: Path
) -> None:
    # A compressed body's length leaks what it holds (BREACH): secrets, the CSRF token.
    for number in range(8):
        backend.seed(master_key, f"dev/wmah-demo/TOKEN_{number}", "v", "v1", activate=True)
    for number in range(8):
        backend.seed(master_key, PATH, "v" * 2_000, f"v{number}", activate=True)
    config = admin_config(
        monkeypatch,
        redis_url=backend.url(),
        **{**KEYED, UI_DIST_ENV: str(_built_ui(tmp_path))},
    )
    app = create_app(config, redis_client_factory=backend.factory())
    # The sign-in and session answers are too short for the middleware to compress, so over
    # the wire they would look right even behind it: that it wraps the UI's mount alone is
    # read off the app.
    assert not [layer for layer in app.user_middleware if layer.cls is GZipMiddleware]
    takes_gzip = {"accept-encoding": "gzip"}
    with serve(app) as base_url:
        client = AdminClient(base_url).signed_in()
        page = client.get(f"{BASE_PATH}/", headers=takes_gzip)
        assert page.headers["content-encoding"] == "gzip"  # control: this app does compress
        responses = {
            "reveal": client.post(
                secret_url(PATH, "/reveal"), json={"reason": "test"}, headers=takes_gzip
            ),
            "inventory": client.get(INVENTORY, headers=takes_gzip),
            "detail": client.get(secret_url(PATH), headers=takes_gzip),
        }
    for name, response in responses.items():
        assert response.status_code == 200, (name, response.text)
        # Longer than the page that was compressed: its length is not what kept it plain.
        assert response.num_bytes_downloaded > len(page.content), name
        assert "content-encoding" not in response.headers, name
        assert response.headers["cache-control"] == "no-store", name


# --- behind the ingress proxy (kv#80) ---------------------------------------------------------

# The Host the ingress nginx sends for the public port: it rewrites the public one to the
# loopback upstream (wmah-infra). Its port is that deployment's; nothing here depends on it.
PROXIED_HOST = "127.0.0.1:18443"


def test_a_redirect_is_a_path_whatever_host_the_request_arrived_with(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # Built from the Host, these redirects sent a browser on the public port to
    # http://127.0.0.1:18443/... unless nginx's proxy_redirect happened to repair them.
    dist = tmp_path / "dist"
    (dist / "nested").mkdir(parents=True)
    (dist / "index.html").write_text("<html>UI-MARKER</html>", encoding="utf-8")
    (dist / "nested" / "index.html").write_text("<html>NESTED</html>", encoding="utf-8")
    with running_app(FakeBackend(), monkeypatch, **{UI_DIST_ENV: str(dist)}) as client:
        port = client.base_url.rsplit(":", 1)[1]
        for host in (PROXIED_HOST, f"localhost:{port}", f"127.0.0.1:{port}", f"[::1]:{port}"):
            for method, path, location in (
                # The router's slash redirect: what a hand-typed address without the slash hits.
                ("GET", BASE_PATH, f"{BASE_PATH}/"),
                ("HEAD", BASE_PATH, f"{BASE_PATH}/"),
                ("GET", f"{BASE_PATH}?tab=1", f"{BASE_PATH}/?tab=1"),
                # StaticFiles' redirect for a directory holding an index.html.
                ("GET", f"{BASE_PATH}/nested", f"{BASE_PATH}/nested/"),
            ):
                response = client.request(method, path, headers={"host": host})
                assert response.status_code == 307, (host, method, path, response.status_code)
                assert response.headers["location"] == location, (host, method, path)
        # Control: the path it names is the UI, from the proxied Host as well.
        page = client.get(f"{BASE_PATH}/", headers={"host": PROXIED_HOST})
        assert page.status_code == 200 and "UI-MARKER" in page.text
    # Without the UI there is no mount, and a trailing slash on a route is the router's
    # redirect too — behind the session gate, so signed in.
    with running_app(FakeBackend(), monkeypatch) as client:
        client.signed_in()
        for method, path in (("GET", f"{INVENTORY}/"), ("POST", f"{SECRETS}/")):
            response = client.request(method, path, headers={"host": PROXIED_HOST}, json={})
            assert response.status_code == 307, (method, path, response.status_code)
            assert response.headers["location"] == path.rstrip("/"), (method, path)
    # A Location naming any other host is not one the app built for itself; it passes as is.
    elsewhere = b"https://example.org/vault-admin/"
    assert _relative_location(elsewhere) == elsewhere
    # A loopback Location whose path a browser would read as another host — `//host`, `/\host`,
    # or either with a tab or newline the URL parser drops — keeps its loopback URL rather than
    # becoming `//evil.example/x` (kv#80 1R). No route makes one; this pins the function.
    for scheme_relative in (
        b"http://127.0.0.1//evil.example/x",
        b"http://127.0.0.1:18443/\\evil.example/x",
        b"http://localhost:18443/\t/evil.example/x",
        b"http://[::1]/\n/evil.example/x",
    ):
        assert _relative_location(scheme_relative) == scheme_relative, scheme_relative
    # Control: one slash further in is an ordinary path, and is rewritten.
    assert _relative_location(b"http://127.0.0.1:18443/vault-admin//x") == b"/vault-admin//x"
