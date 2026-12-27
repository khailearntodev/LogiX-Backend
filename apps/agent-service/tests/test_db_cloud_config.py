from __future__ import annotations

import pytest

from logix_agent.config import AgentSettings
from logix_agent.db.session import create_engine
from logix_agent.modules.planner.checkpointer import _psycopg_conninfo


@pytest.mark.parametrize(
    ("raw_url", "expected"),
    [
        (
            "postgresql+asyncpg://user:pass@localhost:5432/logix_agent",
            "postgresql://user:pass@localhost:5432/logix_agent",
        ),
        (
            "postgresql+asyncpg://user:pass@pg-logix.postgres.database.azure.com:5432/logix_agent?ssl=require",
            "postgresql://user:pass@pg-logix.postgres.database.azure.com:5432/logix_agent?sslmode=require",
        ),
        (
            "postgresql+asyncpg://user:pass@pg-logix.postgres.database.azure.com:5432/logix_agent?ssl=require&sslmode=verify-full",
            "postgresql://user:pass@pg-logix.postgres.database.azure.com:5432/logix_agent?sslmode=verify-full",
        ),
        (
            "postgresql+asyncpg://user:pass@host:5432/logix_agent?application_name=agent&ssl=require",
            "postgresql://user:pass@host:5432/logix_agent?application_name=agent&sslmode=require",
        ),
    ],
)
def test_psycopg_conninfo_normalizes_ssl_param(raw_url: str, expected: str) -> None:
    assert _psycopg_conninfo(raw_url) == expected


def test_agent_settings_pool_defaults() -> None:
    cfg = AgentSettings(_env_file=None)
    assert cfg.db_pool_size == 5
    assert cfg.db_max_overflow == 5
    assert cfg.checkpointer_pool_max_size == 10
    assert cfg.store_pool_max_size == 5


def test_create_engine_reads_pool_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DB_POOL_SIZE", "2")
    monkeypatch.setenv("DB_MAX_OVERFLOW", "1")
    engine = create_engine("postgresql+asyncpg://user:pass@localhost:5432/logix_agent")
    try:
        assert engine.pool.size() == 2
        assert engine.pool._max_overflow == 1
    finally:
        engine.sync_engine.dispose()


def test_psycopg_pool_accepts_small_max_size() -> None:
    from psycopg_pool import AsyncConnectionPool

    max_size = 2
    pool = AsyncConnectionPool(
        conninfo=_psycopg_conninfo(
            "postgresql+asyncpg://user:pass@localhost:5432/logix_agent?ssl=require"
        ),
        min_size=min(1, max_size),
        max_size=max_size,
        open=False,
    )
    assert pool.min_size == 1
    assert pool.max_size == 2
