"""Tests for the read-only navigate_ui tool allowlist."""

from __future__ import annotations

import httpx
import pytest

from logix_agent.modules.auth import Actor
from logix_agent.modules.registry import ToolContext, ToolError
from logix_agent.modules.tools.catalog import build_tool_registry
from logix_agent.modules.tools.catalog.navigation import NavigateUIOut
from logix_agent.modules.tools.http_client import ServiceClient


def _ctx() -> ToolContext:
    actor = Actor(
        user_id="u1",
        tenant_id="t1",
        permissions=frozenset(),
        access_token="tok",
    )
    return ToolContext(actor=actor, correlation_id="c1")


def _registry():  # type: ignore[no-untyped-def]
    client = ServiceClient(
        base_urls={
            "identity": "http://identity.test",
            "inventory": "http://inventory.test",
            "master_data": "http://master.test",
            "order": "http://order.test",
            "fulfillment": "http://fulfillment.test",
            "route_optimizer": "http://route-optimizer.test",
            "transport": "http://transport.test",
            "forecast": "http://forecast.test",
        },
        backoff_seconds=0,
        transport=httpx.MockTransport(lambda r: httpx.Response(200)),
    )
    return build_tool_registry(client)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "/orders/abc-123",
        "/forecast?sku=SKU-1",
        "/dashboard",
        "/shipments/SHP_001",
        "/transport/trip-99?tab=stops",
        "/driver/trips/drv-1",
        "/master-data/warehouses",
        "/settings/account",
    ],
)
async def test_navigate_ui_accepts_allowed_paths(path: str) -> None:
    registry = _registry()
    result = await registry.invoke(
        "navigate_ui", _ctx(), {"path": path, "label": "Mở trang"}
    )
    assert isinstance(result, NavigateUIOut)
    assert result.status == "navigate"
    assert result.path == path
    assert result.label == "Mở trang"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "https://x.com",
        "/../admin",
        "//evil",
        "/admin/users",
        "javascript:alert(1)",
        "/orders/a/b",
        "/forecast?x=<script>",
    ],
)
async def test_navigate_ui_rejects_disallowed_paths(path: str) -> None:
    registry = _registry()
    with pytest.raises(ToolError) as exc_info:
        await registry.invoke("navigate_ui", _ctx(), {"path": path})
    assert exc_info.value.code == "INVALID_NAVIGATION_PATH"
