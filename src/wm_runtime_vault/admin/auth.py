"""Operator credentials, sessions, CSRF tokens and login throttling for the admin app.

The operator list uses the ops-console credential format so one provisioning habit covers
both consoles: `user:scrypt$N$r$p$salt$hash`, entries separated by `;` or newlines, salt
and hash in unpadded base64url. The algorithm mirrors wmah-ops-console server/auth.ts
(formatOperator / parseOperators / verifyPassword / signSession / readSession); a fixed
vector produced by that implementation pins the compatibility in the tests.

Standard library only (hashlib, hmac), so this module imports without the admin extra.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import hmac
import math
import re
import secrets
import time
from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field

# The parameters new credentials are issued with — the same values ops-console issues, so
# a line from either helper verifies in both. Older or newer lines carry their own
# parameters in the string and are verified with those.
SCRYPT_N = 16384
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_KEY_LEN = 32
SCRYPT_SALT_LEN = 16
# The shortest hash and salt a parsed line may carry: what both helpers issue (ops-console's
# formatOperator also writes a 16-byte salt and a 32-byte hash). Verification derives dklen
# from the stored hash, so a truncated hash is not unreadable — it verifies, against a
# shorter digest that is cheaper to brute-force.
MIN_HASH_LEN = SCRYPT_KEY_LEN
MIN_SALT_LEN = SCRYPT_SALT_LEN

# fullmatch, so `|` can never appear: the session payload is `user|exp`, and a name
# carrying the separator would let a signed session re-read its own expiry (ops-console
# review MED-1). Enforced where a credential is formatted, parsed, and read back.
USER_RE = re.compile(r"[A-Za-z0-9._-]+")

_CREDENTIAL_RE = re.compile(r"scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)")
_ENTRY_SEPARATOR_RE = re.compile(r"[;\n]")
_CSRF_LABEL = b"csrf:"


class OperatorFormatError(ValueError):
    """An operator entry that cannot be used. The message never quotes the entry."""


@dataclass(frozen=True)
class Operator:
    user: str
    n: int
    r: int
    p: int
    salt: bytes = field(repr=False)
    hash: bytes = field(repr=False)


# The dummy for an empty roster, which the app refuses at start: the issued parameters.
_ISSUED_DUMMY = Operator(
    user="",
    n=SCRYPT_N,
    r=SCRYPT_R,
    p=SCRYPT_P,
    salt=bytes(SCRYPT_SALT_LEN),
    hash=bytes(SCRYPT_KEY_LEN),
)


def b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def scrypt_maxmem(n: int, r: int, p: int) -> int:
    """The exact memory OpenSSL's scrypt needs for these parameters (B + V buffers).

    hashlib.scrypt otherwise uses OpenSSL's default ceiling of 32 MiB, under which a
    credential issued with N=32768 cannot be verified at all.
    """
    return 128 * r * p + 128 * r * (n + 2)


def _scrypt(password: str, operator: Operator) -> bytes:
    return hashlib.scrypt(
        password.encode("utf-8"),
        salt=operator.salt,
        n=operator.n,
        r=operator.r,
        p=operator.p,
        maxmem=scrypt_maxmem(operator.n, operator.r, operator.p),
        dklen=len(operator.hash),
    )


def format_operator(user: str, password: str) -> str:
    if not USER_RE.fullmatch(user):
        raise OperatorFormatError("operator name must match [A-Za-z0-9._-]+")
    salt = secrets.token_bytes(SCRYPT_SALT_LEN)
    issued = Operator(
        user=user, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, salt=salt, hash=bytes(SCRYPT_KEY_LEN)
    )
    digest = _scrypt(password, issued)
    parameters = f"{SCRYPT_N}${SCRYPT_R}${SCRYPT_P}"
    return f"{user}:scrypt${parameters}${b64url_encode(salt)}${b64url_encode(digest)}"


def parse_operators(raw: str) -> tuple[Operator, ...]:
    """Parse the operator list. Any unusable entry raises — never a quietly shorter roster.

    Skipping a malformed line would lock exactly one operator out while everyone else
    still signs in, so nothing would look wrong. Errors name the entry by its 1-based
    position: the entry itself holds a password hash and is not repeated anywhere.

    Every entry must carry the same scrypt parameters (N, r, p and hash length). An unknown
    name is verified against a dummy with those parameters (dummy_operator), so an entry
    with others would answer in a different time and the time would tell names apart
    (kv#80).
    """
    entries = [entry.strip() for entry in _ENTRY_SEPARATOR_RE.split(raw)]
    operators: list[Operator] = []
    for position, entry in enumerate((entry for entry in entries if entry), start=1):
        user, separator, credential = entry.partition(":")
        if not separator or not user:
            raise OperatorFormatError(f"operator entry #{position} has no 'user:' prefix")
        if not USER_RE.fullmatch(user):
            raise OperatorFormatError(
                f"operator entry #{position} has a name outside [A-Za-z0-9._-]+"
            )
        match = _CREDENTIAL_RE.fullmatch(credential)
        if match is None:
            raise OperatorFormatError(f"operator entry #{position} has an unreadable credential")
        if any(operator.user == user for operator in operators):
            raise OperatorFormatError(
                f"operator entry #{position} repeats an earlier name — one of the two "
                "passwords would silently never work"
            )
        try:
            salt = b64url_decode(match.group(4))
            digest = b64url_decode(match.group(5))
        except (binascii.Error, ValueError):
            raise OperatorFormatError(
                f"operator entry #{position} has an unreadable credential"
            ) from None
        if len(digest) < MIN_HASH_LEN:
            raise OperatorFormatError(
                f"operator entry #{position} has a hash shorter than {MIN_HASH_LEN} bytes"
            )
        if len(salt) < MIN_SALT_LEN:
            raise OperatorFormatError(
                f"operator entry #{position} has a salt shorter than {MIN_SALT_LEN} bytes"
            )
        parameters = (int(match.group(1)), int(match.group(2)), int(match.group(3)), len(digest))
        if operators and parameters != _parameters(operators[0]):
            raise OperatorFormatError(
                f"operator entry #{position} uses scrypt parameters (N, r, p or hash length) "
                "other than entry #1's — an unknown name is checked with entry #1's, so the "
                "time taken would tell the names apart; re-issue it with "
                "python -m wm_runtime_vault.admin.credential"
            )
        operators.append(
            Operator(
                user=user,
                n=int(match.group(1)),
                r=int(match.group(2)),
                p=int(match.group(3)),
                salt=salt,
                hash=digest,
            )
        )
    return tuple(operators)


def _parameters(operator: Operator) -> tuple[int, int, int, int]:
    return operator.n, operator.r, operator.p, len(operator.hash)


def dummy_operator(operators: Sequence[Operator]) -> Operator:
    """What an unknown name is verified against: the roster's own scrypt parameters.

    An unknown name then costs the same scrypt run as an operator's wrong password, so the
    response time does not say which names exist. parse_operators refuses a roster whose
    entries differ, so the first entry speaks for all.
    """
    if not operators:
        return _ISSUED_DUMMY
    model = operators[0]
    return Operator(
        user="",
        n=model.n,
        r=model.r,
        p=model.p,
        salt=bytes(len(model.salt)),
        hash=bytes(len(model.hash)),
    )


def probe_operator(operator: Operator, *, position: int) -> None:
    """Run the operator's scrypt parameters once, so an unusable credential fails at start.

    Parsing only proves the digits are digits. A parameter set this runtime cannot execute
    would otherwise pass start-up and fail on the first login — ops-console review MED-2.
    """
    try:
        _scrypt("startup-probe", operator)
    except (ValueError, OverflowError, MemoryError) as exc:
        raise OperatorFormatError(
            f"operator entry #{position} carries scrypt parameters this runtime cannot "
            f"execute ({type(exc).__name__}); re-issue it with "
            "python -m wm_runtime_vault.admin.credential"
        ) from None


async def verify_password(operators: Sequence[Operator], user: str, password: str) -> bool:
    """Constant-shape verification, off the event loop.

    hashlib.scrypt releases the GIL, so a worker thread keeps one login from stalling every
    other request for the duration of the hash; the caller bounds how many run at once.
    """
    operator = next((candidate for candidate in operators if candidate.user == user), None)
    target = operator if operator is not None else dummy_operator(operators)
    digest = await asyncio.to_thread(_scrypt, password, target)
    return operator is not None and hmac.compare_digest(digest, target.hash)


def sign_session(key: str, user: str, expires_at: int) -> str:
    payload = b64url_encode(f"{user}|{expires_at}".encode("utf-8"))
    return f"{payload}.{_sign(key, payload.encode('ascii'))}"


def read_session(key: str, token: str | None, now: int) -> str | None:
    """The operator a session token names, or None. Signature first, then expiry."""
    if not token:
        return None
    payload, dot, signature = token.partition(".")
    if not dot or not payload:
        return None
    try:
        payload_bytes = payload.encode("ascii")
    except UnicodeEncodeError:
        return None
    expected = _sign(key, payload_bytes).encode("ascii")
    if not hmac.compare_digest(signature.encode("utf-8"), expected):
        return None
    try:
        raw = b64url_decode(payload).decode("utf-8")
    except (binascii.Error, ValueError):
        return None
    # The LAST separator: USER_RE already keeps `|` out of names, and splitting from the
    # right means a name that slipped past it still cannot move the expiry field.
    user, bar, expiry = raw.rpartition("|")
    if not bar or not user or not expiry.isascii() or not expiry.isdigit():
        return None
    if not USER_RE.fullmatch(user):
        return None
    if int(expiry) <= now:
        return None
    return user


def csrf_token(key: str, session_token: str) -> str:
    """A token bound to one session: only a holder of the session key can derive it.

    The label keeps the two HMAC uses apart — a session payload is base64url and can never
    begin with `csrf:`, so no CSRF token is ever also a valid session signature.
    """
    return _sign(key, _CSRF_LABEL + session_token.encode("utf-8"))


def csrf_matches(key: str, session_token: str, presented: str | None) -> bool:
    if not presented:
        return False
    return hmac.compare_digest(
        presented.encode("utf-8"), csrf_token(key, session_token).encode("ascii")
    )


def _sign(key: str, message: bytes) -> str:
    return b64url_encode(hmac.new(key.encode("utf-8"), message, hashlib.sha256).digest())


class VerifyGate:
    """Caps how many password verifications run at once (ops-console MAX_INFLIGHT_VERIFY).

    Acquire and release are synchronous on purpose: with no await between the check and
    the increment, concurrent requests on the event loop cannot all observe a free slot.
    """

    def __init__(self, limit: int) -> None:
        self._limit = limit
        self._inflight = 0

    def try_acquire(self) -> bool:
        if self._inflight >= self._limit:
            return False
        self._inflight += 1
        return True

    def release(self) -> None:
        self._inflight -= 1


class LoginLimiter:
    """Failed-login throttle per account, in a sliding window — and per account only.

    Nothing is counted across accounts or per client address (kv#80). Every request reaches
    the app from 127.0.0.1 (the ingress nginx and the SSH tunnel both connect on loopback,
    no forwarded header is trusted, and the public port's front host SNATs every client to
    one address anyway), so either count would be one bucket that anyone on the internet
    could fill to lock every operator out. What remains is accepted: anyone who knows an
    operator's name can lock that one account for a window.

    A name that is no operator's is counted and answered exactly like one, so the limiter
    does not say which names exist. That is also why a successful sign-in clears nothing:
    an unknown name never succeeds, so if a success reset the count, anyone who had left
    failures on a name could tell from the lock that its operator had signed in (kv#80 1R).
    The operator's own failures therefore count toward their account's limit until they
    leave the window.
    While an account is at its limit, attempts for it are refused before any password is
    checked — a correct password included — until its oldest counted failure leaves the
    window.

    Memory and time stay bounded without a global cap. A failure is recorded only after a
    full scrypt check, at most MAX_INFLIGHT_VERIFY at once (about 80 a second on a 4-CPU
    host), so a window holds at most that rate times its length. Accounts are keyed by a
    SHA-256 of the name, which an unauthenticated body can make kilobytes long, and expiry
    walks one time-ordered index instead of every account on each attempt. Measured for
    kv#80 at 72,600 distinct 8 KB names: 18 MB, 3 µs per check.
    """

    def __init__(
        self,
        *,
        max_failures_per_account: int,
        window_seconds: int,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._per_account = max_failures_per_account
        self._window = window_seconds
        self._clock = clock
        # Every counted failure in the order it happened, with its account: what expires them.
        self._expiry: deque[tuple[float, bytes]] = deque()
        self._account_failures: dict[bytes, list[float]] = {}

    def retry_after(self, user: str) -> int | None:
        """Seconds until an attempt for this account is admitted again, or None if now."""
        now = self._clock()
        self._prune(now)
        account = self._account_failures.get(_account_key(user))
        if account is None or len(account) < self._per_account:
            return None
        return max(1, math.ceil(account[0] + self._window - now))

    def record_failure(self, user: str) -> None:
        now = self._clock()
        key = _account_key(user)
        self._expiry.append((now, key))
        self._account_failures.setdefault(key, []).append(now)

    def _prune(self, now: float) -> None:
        cutoff = now - self._window
        while self._expiry and self._expiry[0][0] <= cutoff:
            # Index items and an account's failures are added together and in time order,
            # and only this loop removes either, so the item's failure is its account's
            # oldest.
            _, key = self._expiry.popleft()
            account = self._account_failures[key]
            account.pop(0)
            if not account:
                del self._account_failures[key]


def _account_key(user: str) -> bytes:
    # surrogatepass: a JSON body can carry a lone surrogate, which strict UTF-8 refuses.
    return hashlib.sha256(user.encode("utf-8", "surrogatepass")).digest()
