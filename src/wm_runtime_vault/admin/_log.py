from __future__ import annotations

import json
import logging

_LOGGER = logging.getLogger("wm_runtime_vault.admin")


def log_event(event: str, level: int, **fields: object) -> None:
    """One structured line: the message is the event name, the facts ride as extras.

    Same shape as the store's audit log (`runtime_vault_*` extras), under `vault_admin_*`.
    Callers pass metadata only — never a secret value, a password, or an exception string.
    """
    _LOGGER.log(
        level,
        event,
        extra={
            "vault_admin_event": event,
            **{f"vault_admin_{name}": value for name, value in fields.items()},
        },
    )


class JsonLineFormatter(logging.Formatter):
    """One JSON object per line, carrying the structured extras the default format drops.

    Only `vault_admin_*` and `runtime_vault_*` extras are copied: those are the fields this
    package defines as metadata-only. Anything else a record carries stays out.
    """

    def format(self, record: logging.LogRecord) -> str:
        line: dict[str, object] = {
            "ts": self.formatTime(record),
            "level": record.levelname,
            "logger": record.name,
            "event": record.getMessage(),
        }
        for name, value in record.__dict__.items():
            if name.startswith(("vault_admin_", "runtime_vault_")):
                line[name] = value
        return json.dumps(line, default=str, ensure_ascii=False)


def configure_logging() -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(JsonLineFormatter())
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(logging.INFO)
