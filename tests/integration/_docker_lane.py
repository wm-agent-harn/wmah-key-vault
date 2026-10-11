"""Docker-backed test lanes: a missing service skips by default and fails when required.

A skip is the quietest signal pytest has — `N passed, M skipped` still exits 0 — so a run
meant to exercise the real Redis or PostgreSQL could go green without touching either.
WMAH_REQUIRE_REDIS=1 / WMAH_REQUIRE_PG=1 turn "unavailable" into a failure for that lane, and
WMAH_REQUIRE_JOURNAL=1 does the same for the tests that read wmah-secret-run's failure record
back out of journald.
'0' or unset keep the skip; any other value fails rather than being guessed at, so a typo
cannot quietly switch the requirement off.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from typing import NoReturn

import pytest

REQUIRE_REDIS_ENV = "WMAH_REQUIRE_REDIS"
REQUIRE_PG_ENV = "WMAH_REQUIRE_PG"
REQUIRE_JOURNAL_ENV = "WMAH_REQUIRE_JOURNAL"


def lane_unavailable(reason: str, *, require_env: str) -> NoReturn:
    flag = os.environ.get(require_env, "").strip()
    if flag == "1":
        pytest.fail(f"{require_env}=1, but {reason}", pytrace=False)
    if flag not in ("", "0"):
        pytest.fail(f"{require_env} must be '1', '0' or unset (got {flag!r})", pytrace=False)
    pytest.skip(reason)


def require_docker(*, require_env: str, purpose: str) -> None:
    if shutil.which("docker") is None:
        lane_unavailable(f"docker is required for {purpose}", require_env=require_env)
    if subprocess.run(["docker", "info"], capture_output=True, check=False).returncode != 0:
        lane_unavailable(f"docker daemon is unavailable for {purpose}", require_env=require_env)
