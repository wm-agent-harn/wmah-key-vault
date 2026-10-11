"""Operator credentials, sessions, CSRF and the verify gate of the admin app (kv#69).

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


def test_a_password_is_hashed_as_strict_utf8_and_a_lone_surrogate_is_just_wrong() -> None:
    # kv#84: verification encodes with surrogatepass so a lone surrogate cannot raise. For
    # text the helper can issue from — strict UTF-8 — the bytes, and so the hash, are as
    # before: multi-byte and astral characters included.
    password = "운영자 비밀번호 é 😀 test"
    line = auth.format_operator("alice", password)
    (operator,) = auth.parse_operators(line)
    expected = hashlib.scrypt(
        password.encode("utf-8"), salt=operator.salt, n=operator.n, r=operator.r, p=operator.p,
        maxmem=auth.scrypt_maxmem(operator.n, operator.r, operator.p), dklen=len(operator.hash),
    )
    assert operator.hash == expected
    assert _verify((operator,), "alice", password) is True
    for surrogate in ("\ud800", "\udc80"):
        assert _verify((operator,), "alice", password + surrogate) is False
        assert _verify((operator,), "alice", surrogate) is False
        assert _verify((operator,), "nobody", password + surrogate) is False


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


@pytest.mark.parametrize(("n", "r", "p", "dklen"), [(32768, 8, 1, 32), (16384, 16, 1, 32), (16384, 8, 2, 48)])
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
    # Each above the floor (kv#85), so it is the mixing that is refused.
    for second in (
        _issued_line("bob", "mixed test password", n=32768),
        _issued_line("bob", "mixed test password", n=16384, r=16),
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


# The deployed roster's parameter string: one entry, read on 2026-10-11 (kv#85). The floor
# has to accept it as it is.
LIVE_ROSTER_PARAMETERS = "scrypt$16384$8$1"
_FAKE_SALT = auth.b64url_encode(bytes(range(16)))
_FAKE_HASH = auth.b64url_encode(bytes(range(32)))


def test_the_issued_parameters_are_the_floor_and_the_live_roster_passes_it() -> None:
    assert f"scrypt${auth.SCRYPT_N}${auth.SCRYPT_R}${auth.SCRYPT_P}" == LIVE_ROSTER_PARAMETERS
    issued = auth.format_operator("etl_manager", "floor test password")
    assert issued.split(":", 1)[1].startswith(f"{LIVE_ROSTER_PARAMETERS}$")
    assert [op.user for op in auth.parse_operators(issued)] == ["etl_manager"]
    # Stronger in any one parameter is allowed (the mixed-roster rule still applies).
    for n, r, p in ((32768, 8, 1), (16384, 16, 1), (16384, 8, 2)):
        line = f"alice:scrypt${n}${r}${p}${_FAKE_SALT}${_FAKE_HASH}"
        assert [op.user for op in auth.parse_operators(line)] == ["alice"], (n, r, p)


@pytest.mark.parametrize(("n", "r", "p"), [(8192, 8, 1), (16, 8, 1), (16384, 4, 1), (16384, 8, 0)])
def test_an_entry_weaker_than_the_issued_parameters_is_refused_by_position(
    n: int, r: int, p: int
) -> None:
    # kv#85: with no sign-in limit (kv#86) the scrypt cost bounds guessing, for unknown
    # names too (their dummy takes the roster's parameters), so no entry may be cheaper.
    weak = f"bob:scrypt${n}${r}${p}${_FAKE_SALT}${_FAKE_HASH}"
    for roster, position in ((weak, 1), (f"{auth.format_operator('alice', 'floor test password')};{weak}", 2)):
        with pytest.raises(auth.OperatorFormatError) as excinfo:
            auth.parse_operators(roster)
        message = str(excinfo.value)
        assert message.startswith(f"operator entry #{position} uses scrypt parameters below"), message
        assert f"${n}${r}${p}$" not in message and _FAKE_SALT not in message
        assert _FAKE_HASH not in message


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
