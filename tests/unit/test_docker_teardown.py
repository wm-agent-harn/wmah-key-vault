"""Every container the tests remove must take its anonymous volumes with it.

The Redis and Postgres images the Docker lanes run declare `VOLUME` (`/data`,
`/var/lib/postgresql/data`), so every container gets an anonymous volume. The lanes start
them with `docker run --rm -d` and remove them with `docker rm -f`. `--rm` only cleans up
when the container exits on its own; `rm -f` without `-v` deletes the container and leaves
the volume behind. Measured on the shared dev host on 2026-10-14: one run of
`test_admin_audit_pg.py` + `test_real_redis_reveal.py` left 4 volumes (#94), and the host
held 8,992 unused anonymous volumes, about 68GB.

Observing the leak needs docker. This file is the part that runs without it, and it scans
every test source instead of listing the ten call sites that were fixed, because a new
lane is written by copying an existing teardown.
"""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCES = sorted(
    [*(ROOT / "tests").rglob("*.py"), *(ROOT / "admin-ui" / "e2e").rglob("*.ts")]
)

# A `"rm"` argument in a docker argv, through the end of that argument list.
_RM_ARGV = re.compile(r"""["']rm["']\s*,(?P<rest>[^)\]]*)""")
_REMOVES_VOLUMES = re.compile(r"""["'](?:-v|--volumes)["']""")


def _keeps_volumes(argv_rest: str) -> bool:
    return _REMOVES_VOLUMES.search(argv_rest) is None


def _rm_calls() -> list[tuple[str, str]]:
    calls = []
    for path in SOURCES:
        if path == Path(__file__).resolve():
            continue  # the examples below are not teardown calls
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            for match in _RM_ARGV.finditer(line):
                calls.append((f"{path.relative_to(ROOT)}:{number}", match["rest"]))
    return calls


def test_matcher_tells_the_two_forms_apart() -> None:
    # Without this, a matcher that never fires would make the scan below vacuously green.
    for leaks in ['docker("rm", "-f", container_id)', 'docker(["rm", "-f", container])']:
        assert _keeps_volumes(_RM_ARGV.search(leaks)["rest"]), leaks
    for removes in ['docker("rm", "-f", "-v", cid)', '["docker", "rm", "-f", "-v", cid]']:
        assert not _keeps_volumes(_RM_ARGV.search(removes)["rest"]), removes


def test_every_container_removal_removes_anonymous_volumes() -> None:
    calls = _rm_calls()
    # The lanes this guards exist; an empty universe would pass without looking.
    assert calls, "no docker `rm` call found under tests/ or admin-ui/e2e/"
    offenders = [where for where, rest in calls if _keeps_volumes(rest)]
    assert offenders == [], (
        f"`rm -f` without `-v` leaves the container's anonymous volume behind (#94): {offenders}"
    )
