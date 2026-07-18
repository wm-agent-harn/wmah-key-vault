from __future__ import annotations

import pytest

from wm_runtime_vault.redis_client import REDIS_URL_ENV, redis_urls_from_env


def test_env_unset_reads_as_not_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(REDIS_URL_ENV, raising=False)
    assert redis_urls_from_env() is None


def test_env_blank_reads_as_not_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(REDIS_URL_ENV, "   ")
    assert redis_urls_from_env() is None


def test_env_single_url(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(REDIS_URL_ENV, "redis://:pw@host:6379/13")
    assert redis_urls_from_env() == ["redis://:pw@host:6379/13"]


def test_env_whitespace_separated_candidates(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(REDIS_URL_ENV, " redis://a:6379/0  redis://b:6379/0\n")
    assert redis_urls_from_env() == ["redis://a:6379/0", "redis://b:6379/0"]
