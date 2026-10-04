"""`python -m wm_runtime_vault.admin` — load the environment contract, then serve on loopback.

No console-script entry point on purpose: the runner environment installs this package
without the `admin` extra, and an entry point there would be a command that cannot run.
"""

from __future__ import annotations

import sys

import uvicorn

from wm_runtime_vault.admin._log import configure_logging
from wm_runtime_vault.admin.app import create_app
from wm_runtime_vault.admin.config import BIND_HOST, AdminConfigError, load_config


def main() -> int:
    configure_logging()
    try:
        config = load_config()
    except AdminConfigError as exc:
        print(f"wmah-vault-admin: refusing to start: {exc}", file=sys.stderr)
        return 2
    uvicorn.run(
        create_app(config),
        host=BIND_HOST,
        port=config.port,
        # Nothing sits in front of the app but the SSH tunnel, so no forwarded header is
        # trusted; uvicorn's own logging config is skipped so its loggers reach ours.
        proxy_headers=False,
        server_header=False,
        log_config=None,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
