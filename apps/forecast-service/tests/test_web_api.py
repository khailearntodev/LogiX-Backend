from __future__ import annotations

import time
import uuid
from datetime import date, timedelta

import jwt
import pytest
from httpx import ASGITransport, AsyncClient

from logix_forecast.config import settings
from logix_forecast.main import app

TEST_SECRET = "forecast-test-jwt-secret-at-least-32-chars"


def _make_token(
    *,
    tenant_id: str | None = None,
    role: str = "MEMBER",
    permissions: list[str] | None = None,
    include_jti: bool = False,
) -> str:
    payload: dict[str, object] = {
        "sub": str(uuid.uuid4()),
        "tenantId": tenant_id or str(uuid.uuid4()),
        "role": role,
        "permissions": permissions if permissions is not None else [],
        "exp": int(time.time()) + 300,
    }
    if include_jti:
        payload["jti"] = str(uuid.uuid4())
    return jwt.encode(payload, TEST_SECRET, algorithm="HS256")


def _sample_observations(days: int = 21) -> list[dict[str, object]]:
    start = date.today() - timedelta(days=days)
    return [
        {
            "demand_date": (start + timedelta(days=i)).isoformat(),
            "fulfilled_quantity": float(20 + (i % 7) * 5 + (i // 7) * 2),
        }
        for i in range(days)
    ]


@pytest.mark.asyncio
async def test_root_endpoint_returns_service_info() -> None:
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/")
    assert response.status_code == 200
    data = response.json()
    assert data["service"] == "forecast-service"
    assert data["status"] == "running"


@pytest.mark.asyncio
async def test_liveness_probe_returns_ok() -> None:
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/health/live")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


@pytest.mark.asyncio
async def test_forecast_endpoints_require_valid_access_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "jwt_secret", TEST_SECRET)
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        unauth = await client.post(
            "/api/v1/forecast/runs",
            json={
                "warehouse_id": str(uuid.uuid4()),
                "product_id": str(uuid.uuid4()),
                "horizon_days": 7,
            },
        )
        assert unauth.status_code == 401

        refresh_tok = _make_token(include_jti=True, permissions=["forecast:run"])
        refresh_resp = await client.get(
            "/api/v1/forecast/stockout-risks",
            params={"warehouse_id": str(uuid.uuid4())},
            headers={"Authorization": f"Bearer {refresh_tok}"},
        )
        assert refresh_resp.status_code == 401

        spoof_header = await client.get(
            "/api/v1/forecast/results",
            params={
                "warehouse_id": str(uuid.uuid4()),
                "product_id": str(uuid.uuid4()),
            },
            headers={"X-Tenant-Id": str(uuid.uuid4())},
        )
        assert spoof_header.status_code == 401


@pytest.mark.asyncio
async def test_forecast_endpoints_enforce_rbac_permissions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "jwt_secret", TEST_SECRET)
    no_perm_token = _make_token(role="MEMBER", permissions=[])
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        run_resp = await client.post(
            "/api/v1/forecast/runs",
            headers={"Authorization": f"Bearer {no_perm_token}"},
            json={
                "warehouse_id": str(uuid.uuid4()),
                "product_id": str(uuid.uuid4()),
                "horizon_days": 7,
                "observations": _sample_observations(),
            },
        )
        assert run_resp.status_code == 403

        read_resp = await client.get(
            "/api/v1/forecast/stockout-risks",
            params={"warehouse_id": str(uuid.uuid4())},
            headers={"Authorization": f"Bearer {no_perm_token}"},
        )
        assert read_resp.status_code == 403


@pytest.mark.asyncio
async def test_post_forecast_runs_ignores_spoofed_tenant_header(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "jwt_secret", TEST_SECRET)
    monkeypatch.setattr(settings, "database_url", None)
    real_tenant = str(uuid.uuid4())
    spoofed_tenant = str(uuid.uuid4())
    token = _make_token(tenant_id=real_tenant, permissions=["forecast:run"])

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        run_resp = await client.post(
            "/api/v1/forecast/runs",
            headers={
                "Authorization": f"Bearer {token}",
                "X-Tenant-Id": spoofed_tenant,
            },
            json={
                "tenant_id": spoofed_tenant,
                "warehouse_id": str(uuid.uuid4()),
                "product_id": str(uuid.uuid4()),
                "horizon_days": 7,
                "available_stock": 50.0,
                "observations": _sample_observations(),
            },
        )
    assert run_resp.status_code == 200
    data = run_resp.json()
    assert data["status"] == "SUCCEEDED"
    assert len(data["forecast_points"]) == 7
    assert data["stockout_risk"] is True
