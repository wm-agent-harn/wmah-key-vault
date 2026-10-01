"""Print one WMAH_VAULT_ADMIN_OPERATORS entry for an operator.

    python -m wm_runtime_vault.admin.credential <operator>    # password on stdin

The password is read from stdin only: an argument would sit in shell history and in
/proc/<pid>/cmdline. The printed line goes into the vault secret behind
WMAH_VAULT_ADMIN_OPERATORS; join several with `;` or newlines. The format is the one
wmah-ops-console's scripts/console-credential.mjs prints.
"""

from __future__ import annotations

import argparse
import sys

from wm_runtime_vault.admin.auth import USER_RE, format_operator
from wm_runtime_vault.admin.config import MIN_OPERATOR_PASSWORD_LENGTH


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m wm_runtime_vault.admin.credential",
        description="Print an operator entry; the password is read from stdin.",
    )
    parser.add_argument("operator", help="operator name, [A-Za-z0-9._-]+")
    args = parser.parse_args(argv)
    if not USER_RE.fullmatch(args.operator):
        print("refusing: the operator name must match [A-Za-z0-9._-]+", file=sys.stderr)
        return 2
    password = sys.stdin.read()
    # One trailing line ending is the terminator `echo`/`printf '...\n'` adds, not part of
    # the password — the same trim console-credential.mjs makes.
    password = password.removesuffix("\n").removesuffix("\r")
    if len(password) < MIN_OPERATOR_PASSWORD_LENGTH:
        print(
            f"refusing: the password is {len(password)} characters; use at least "
            f"{MIN_OPERATOR_PASSWORD_LENGTH}",
            file=sys.stderr,
        )
        return 1
    print(format_operator(args.operator, password))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
