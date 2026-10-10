"""Operator credentials, sessions, CSRF and throttling of the admin app (kv#69).

wm_runtime_vault.admin.auth is standard-library only, so these run with or without the
`admin` extra. The two fixed vectors below were produced by wmah-ops-console's own
server/auth.ts (formatOperator via scripts/console-credential.mjs, and signSession) from
test-only inputs; they pin that a credential line or session written by either
implementation reads back in the other.
"""

from __future__ import annotations

import asyncio
import hashlib
import secrets
import statistics
import subprocess
import sys
import time

import pytest

from wm_runtime_vault.admin import auth

# `printf 'cross-impl vector password, test only\n' | node scripts/console-credential.mjs vector.op`
OPS_CONSOLE_OPERATOR_LINE = (
    "vector.op:scrypt$16384$8$1$NqqFAyT7E0ACknk5iJ8QCg$FmBStgL0qQRdoHmf13faNNWePHhIZM2CElEJmyL3v8Q"
)
OPS_CONSOLE_PASSWORD = "cross-impl vector password, test only"
# signSession('session-key-vector-0123456789abcdef', 'vector.op', 4102444800)
OPS_CONSOLE_SESSION_KEY = "session-key-vector-0123456789abcdef"
OPS_CONSOLE_SESSION = "dmVjdG9yLm9wfDQxMDI0NDQ4MDA.oCFFDY0CgrsSKLt54E86R26Tju4REgLGUJz2Hyr72mQ"
OPS_CONSOLE_SESSION_EXPIRY = 4102444800

KEY = "unit-session-key-0123456789abcdef-test"


def _verify(operators: tuple[auth.Operator, ...], user: str, password: str) -> bool:
    return asyncio.run(auth.verify_password(operators, user, password))


def test_a_credential_issued_by_ops_console_verifies_here() -> None:
    operators = auth.parse_operators(OPS_CONSOLE_OPERATOR_LINE)
    assert [(o.user, o.n, o.r, o.p) for o in operators] == [("vector.op", 16384, 8, 1)]
    assert _verify(operators, "vector.op", OPS_CONSOLE_PASSWORD) is True
    assert _verify(operators, "vector.op", OPS_CONSOLE_PASSWORD + " ") is False


def test_a_session_signed_by_ops_console_reads_back_here_and_is_reproduced_exactly() -> None:
    assert auth.sign_session(OPS_CONSOLE_SESSION_KEY, "vector.op", OPS_CONSOLE_SESSION_EXPIRY) == OPS_CONSOLE_SESSION
    assert auth.read_session(OPS_CONSOLE_SESSION_KEY, OPS_CONSOLE_SESSION, 0) == "vector.op"
    assert auth.read_session(OPS_CONSOLE_SESSION_KEY, OPS_CONSOLE_SESSION, OPS_CONSOLE_SESSION_EXPIRY) is None


def test_a_credential_issued_here_has_the_ops_console_shape_and_verifies() -> None:
    line = auth.format_operator("alice", "a long enough test password")
    user, _, credential = line.partition(":")
    parts = credential.split("$")
    assert user == "alice"
    assert parts[:4] == ["scrypt", str(auth.SCRYPT_N), str(auth.SCRYPT_R), str(auth.SCRYPT_P)]
    assert len(auth.b64url_decode(parts[4])) == auth.SCRYPT_SALT_LEN
    assert len(auth.b64url_decode(parts[5])) == auth.SCRYPT_KEY_LEN
    operators = auth.parse_operators(line)
    assert _verify(operators, "alice", "a long enough test password") is True
    assert _verify(operators, "alice", "a long enough test passwor") is False
    # Two issues of the same password differ: the salt is fresh each time.
    assert line != auth.format_operator("alice", "a long enough test password")


def test_an_unknown_operator_is_refused_after_a_full_verification() -> None:
    operators = auth.parse_operators(OPS_CONSOLE_OPERATOR_LINE)
    assert _verify(operators, "nobody", OPS_CONSOLE_PASSWORD) is False
    assert _verify((), "vector.op", OPS_CONSOLE_PASSWORD) is False


def _issued_line(user: str, password: str, *, n: int, r: int = 8, p: int = 1, dklen: int = 32) -> str:
    """An operator line with chosen scrypt parameters, built the way the helper builds one."""
    salt = secrets.token_bytes(auth.SCRYPT_SALT_LEN)
    digest = hashlib.scrypt(
        password.encode(), salt=salt, n=n, r=r, p=p, maxmem=auth.scrypt_maxmem(n, r, p),
        dklen=dklen,
    )
    return f"{user}:scrypt${n}${r}${p}${auth.b64url_encode(salt)}${auth.b64url_encode(digest)}"


@pytest.mark.parametrize(("n", "r", "p", "dklen"), [(8192, 8, 1, 32), (32768, 8, 1, 32), (16384, 4, 2, 48)])
def test_an_unknown_name_is_checked_against_a_dummy_with_the_rosters_parameters(
    n: int, r: int, p: int, dklen: int
) -> None:
    # kv#80 1R: with a fixed dummy, a roster issued with other parameters answered unknown
    # names in a different time (0.26-1.64 of an operator's, measured by the review).
    roster = auth.parse_operators(
        ";".join(_issued_line(user, "dummy test password", n=n, r=r, p=p, dklen=dklen)
                 for user in ("alice", "bob"))
    )
    dummy = auth.dummy_operator(roster)
    assert (dummy.n, dummy.r, dummy.p, len(dummy.hash)) == (n, r, p, dklen)
    assert len(dummy.salt) == len(roster[0].salt)
    assert dummy.user == "" and not any(dummy.hash)


def test_an_unknown_name_costs_the_rosters_scrypt_run_not_the_issued_one() -> None:
    # The wiring behind the dummy: at N=65536 a fixed issued-parameter dummy (N=16384)
    # answers an unknown name in about a quarter of an operator's time.
    operators = auth.parse_operators(_issued_line("alice", "slow test password", n=2**16))

    def seconds(user: str) -> float:
        started = time.perf_counter()
        assert _verify(operators, user, "wrong") is False
        return time.perf_counter() - started

    known, unknown = [], []
    for _ in range(3):
        known.append(seconds("alice"))
        unknown.append(seconds("no-such-operator"))
    ratio = statistics.median(unknown) / statistics.median(known)
    assert 0.5 < ratio < 2.0, ratio


def test_a_roster_with_mixed_scrypt_parameters_is_refused_by_position() -> None:
    first = _issued_line("alice", "mixed test password", n=16384)
    for second in (
        _issued_line("bob", "mixed test password", n=8192),
        _issued_line("bob", "mixed test password", n=16384, r=4),
        _issued_line("bob", "mixed test password", n=16384, p=2),
        _issued_line("bob", "mixed test password", n=16384, dklen=48),
    ):
        with pytest.raises(auth.OperatorFormatError) as excinfo:
            auth.parse_operators(f"{first};{second}")
        message = str(excinfo.value)
        assert "entry #2" in message and "scrypt parameters" in message
        assert second.split("$", 4)[-1] not in message and first.split("$", 4)[-1] not in message
    # Control: the same parameters with another salt and hash are one roster.
    same = _issued_line("bob", "another test password", n=16384)
    assert [op.user for op in auth.parse_operators(f"{first};{same}")] == ["alice", "bob"]


def test_an_unusable_operator_entry_stops_parsing_and_is_never_quoted() -> None:
    hash_canary = "CANARYHASHCANARYHASHCANARYHASHCANARYHASHCAN"
    good = OPS_CONSOLE_OPERATOR_LINE
    for raw, message in (
        ("alice", "entry #1 has no 'user:' prefix"),
        (f"{good};alice:plaintext-{hash_canary}", "entry #2 has an unreadable credential"),
        (f"{good}\n{good}", "entry #2 repeats an earlier name"),
        # 45 base64url characters cannot encode whole bytes: the hash does not decode.
        (f"alice:scrypt$16384$8$1$AAAA${hash_canary}xy", "entry #1 has an unreadable credential"),
    ):
        with pytest.raises(auth.OperatorFormatError, match=message) as excinfo:
            auth.parse_operators(raw)
        assert hash_canary not in str(excinfo.value)
    assert len(auth.parse_operators(f"{good}\n{auth.format_operator('bob', 'x' * 12)}")) == 2
    assert auth.parse_operators(" ;\n ") == ()


def test_a_truncated_hash_or_short_salt_is_refused_by_position_and_never_quoted() -> None:
    user, _, credential = OPS_CONSOLE_OPERATOR_LINE.partition(":")
    prefix, salt, digest = credential.rsplit("$", 2)
    short_hash = f"{user}:{prefix}${salt}${digest[:-11]}"  # 43 -> 32 chars: 24 bytes
    short_salt = f"{user}:{prefix}${salt[:-6]}${digest}"  # 22 -> 16 chars: 12 bytes
    # Why a bound at parse time: verification takes dklen from the stored hash, so the
    # truncated line verifies the right password — nothing later would notice it.
    truncated = auth.Operator(
        user=user, n=16384, r=8, p=1, salt=auth.b64url_decode(salt),
        hash=auth.b64url_decode(digest[:-11]),
    )
    assert _verify((truncated,), user, OPS_CONSOLE_PASSWORD) is True
    good = auth.format_operator("alice", "x" * 12)
    for raw, message, quoted in (
        (f"{good}\n{short_hash}", f"entry #2 has a hash shorter than {auth.MIN_HASH_LEN} bytes", digest[:-11]),
        (f"{good}\n{short_salt}", f"entry #2 has a salt shorter than {auth.MIN_SALT_LEN} bytes", salt[:-6]),
    ):
        with pytest.raises(auth.OperatorFormatError, match=message) as excinfo:
            auth.parse_operators(raw)
        assert quoted not in str(excinfo.value)
    # Both issuers write exactly the minimum, so the bound refuses nothing they produce.
    assert (auth.MIN_HASH_LEN, auth.MIN_SALT_LEN) == (32, 16)
    for line in (OPS_CONSOLE_OPERATOR_LINE, good):
        (operator,) = auth.parse_operators(line)
        assert (len(operator.hash), len(operator.salt)) == (auth.MIN_HASH_LEN, auth.MIN_SALT_LEN)


def test_a_name_that_could_carry_the_session_separator_is_refused_everywhere() -> None:
    for bad in ("a|b", "a b", "a/b", "", "bob|9999999999"):
        with pytest.raises(auth.OperatorFormatError):
            auth.format_operator(bad, "x" * 12)
        with pytest.raises(auth.OperatorFormatError):
            auth.parse_operators(f"{bad}:scrypt$16384$8$1$AAAA$BBBB")
    # A genuine signature over a name with the separator still reads as no session — and the
    # expiry is taken from the LAST separator, so the name cannot push it into the future.
    assert auth.read_session(KEY, auth.sign_session(KEY, "alice|x", 2**40), 0) is None
    assert auth.read_session(KEY, auth.sign_session(KEY, "alice|9999999999", 5), 10) is None


def test_scrypt_parameters_are_probed_with_memory_sized_from_them() -> None:
    salt = bytes(16)
    n, r, p = 2**15, 8, 1
    digest = hashlib.scrypt(b"pw", salt=salt, n=n, r=r, p=p, maxmem=auth.scrypt_maxmem(n, r, p), dklen=32)
    heavier = auth.Operator(user="heavy", n=n, r=r, p=p, salt=salt, hash=digest)
    # Control: under OpenSSL's default ceiling these parameters do not run at all.
    with pytest.raises(ValueError):
        hashlib.scrypt(b"pw", salt=salt, n=n, r=r, p=p, dklen=32)
    auth.probe_operator(heavier, position=1)
    assert _verify((heavier,), "heavy", "pw") is True
    for bad in (
        auth.Operator(user="odd", n=3, r=8, p=1, salt=salt, hash=digest),
        auth.Operator(user="huge", n=2**30, r=8, p=1, salt=salt, hash=digest),
    ):
        with pytest.raises(auth.OperatorFormatError, match="entry #4 carries scrypt parameters"):
            auth.probe_operator(bad, position=4)


def test_a_tampered_or_malformed_session_is_no_session() -> None:
    token = auth.sign_session(KEY, "alice", 2**40)
    payload, signature = token.split(".")
    assert auth.read_session(KEY, token, 0) == "alice"
    for broken in (
        None, "", payload, f".{signature}", f"{payload}.", f"{payload}x.{signature}",
        f"{payload}.{signature}x", "é.é", auth.sign_session("another-key-" + "k" * 30, "alice", 2**40),
    ):
        assert auth.read_session(KEY, broken, 0) is None, broken


def test_a_csrf_token_belongs_to_one_session_and_is_never_a_session_signature() -> None:
    first = auth.sign_session(KEY, "alice", 2**40)
    second = auth.sign_session(KEY, "alice", 2**40 + 1)
    token = auth.csrf_token(KEY, first)
    assert auth.csrf_matches(KEY, first, token) is True
    for presented in (None, "", auth.csrf_token(KEY, second), auth.csrf_token("x" * 40, first), token + "A"):
        assert auth.csrf_matches(KEY, first, presented) is False
    assert auth.read_session(KEY, f"{first.split('.')[0]}.{token}", 0) is None


class _Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def test_the_login_limiter_counts_per_account_only_in_a_window() -> None:
    clock = _Clock()
    limiter = auth.LoginLimiter(max_failures_per_account=2, window_seconds=60, clock=clock)
    assert limiter.retry_after("alice") is None
    limiter.record_failure("alice")
    clock.now += 10
    limiter.record_failure("alice")
    assert limiter.retry_after("alice") == 50  # until the first failure leaves the window
    # No count across accounts (kv#80): a thousand other names at their limit lock no one
    # else — with the old global cap of 20, bob would be refused here.
    for n in range(1000):
        limiter.record_failure(f"name-{n}")
        limiter.record_failure(f"name-{n}")
    assert limiter.retry_after("bob") is None
    assert limiter.retry_after("name-7") == 60
    clock.now += 50  # alice's first failure leaves the window
    assert limiter.retry_after("alice") is None  # one failure left in its window
    clock.now += 100
    assert limiter.retry_after("alice") is None and limiter.retry_after("name-7") is None


def test_the_limiter_has_no_way_to_clear_an_account_but_the_window() -> None:
    # kv#80 1R: an unknown name never signs in, so a success that reset the count would
    # let anyone who parked failures on a name see the operator sign in. Only the window
    # removes failures.
    public = {name for name in vars(auth.LoginLimiter) if not name.startswith("_")}
    assert public == {"retry_after", "record_failure"}


def test_interleaved_accounts_expire_in_their_own_order() -> None:
    clock = _Clock()
    limiter = auth.LoginLimiter(max_failures_per_account=2, window_seconds=60, clock=clock)
    start = clock.now
    for name in ("alice", "bob", "alice", "bob"):  # at +0, +10, +20, +30
        limiter.record_failure(name)
        clock.now += 10
    clock.now = start + 65  # alice's failure at +0 has left the window, bob's at +10 has not
    assert limiter.retry_after("alice") is None
    assert limiter.retry_after("bob") == 5
    clock.now = start + 75
    assert limiter.retry_after("bob") is None


def test_any_name_is_counted_alike_whatever_its_length_or_text() -> None:
    # Unknown names come from unauthenticated bodies; each still has an account of its own.
    clock = _Clock()
    limiter = auth.LoginLimiter(max_failures_per_account=1, window_seconds=60, clock=clock)
    names = ["alice", "no-such-operator", "x" * 8000, "\ud800 lone surrogate", "alice "]
    for name in names:
        assert limiter.retry_after(name) is None, name
        limiter.record_failure(name)
        assert limiter.retry_after(name) == 60, name
    assert limiter.retry_after("bob") is None


def test_an_account_is_stored_under_a_fixed_length_digest_not_the_name() -> None:
    # The memory bound (kv#80): a window holds at most a scrypt-paced number of accounts,
    # each the size of a digest — not of a name an unauthenticated body made 8 KB long.
    limiter = auth.LoginLimiter(max_failures_per_account=5, window_seconds=60, clock=_Clock())
    for name in ("x" * 8000, "alice", "\ud800"):
        limiter.record_failure(name)
    stored = list(limiter._account_failures)
    assert len(stored) == 3
    assert all(isinstance(key, bytes) and len(key) == hashlib.sha256().digest_size for key in stored)


def test_the_verify_gate_admits_up_to_its_limit() -> None:
    gate = auth.VerifyGate(2)
    assert gate.try_acquire() and gate.try_acquire()
    assert gate.try_acquire() is False
    gate.release()
    assert gate.try_acquire() is True


def test_the_credential_helper_reads_the_password_from_stdin_only() -> None:
    pytest.importorskip("psycopg")  # credential.py imports the admin config module

    def run(*args: str, stdin: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-m", "wm_runtime_vault.admin.credential", *args],
            input=stdin, capture_output=True, text=True, timeout=60, check=False,
        )

    short = run("alice", stdin="too-short\n")
    assert short.returncode == 1 and "too-short" not in short.stderr + short.stdout
    bad_name = run("alice|x", stdin="long enough password\n")
    assert bad_name.returncode == 2
    issued = run("alice", stdin="long enough password\n")
    assert issued.returncode == 0, issued.stderr
    assert "long enough password" not in issued.stdout
    operators = auth.parse_operators(issued.stdout.strip())
    # The trailing newline is the terminator, not part of the password.
    assert _verify(operators, "alice", "long enough password") is True
