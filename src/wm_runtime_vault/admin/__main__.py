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
        # No forwarded header is trusted, whether the request came through the ingress
        # nginx or the SSH tunnel: every client is logged as 127.0.0.1. (Behind the public
        # port's SNAT, nginx itself sees one address for everyone, so there is no client
        # address to forward.) Redirects need no forwarded scheme or host either — they
        # are sent as paths (app.py _RelativeLocation). uvicorn's own logging config is
        # skipped so its loggers reach ours.
        proxy_headers=False,
        server_header=False,
        log_config=None,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
