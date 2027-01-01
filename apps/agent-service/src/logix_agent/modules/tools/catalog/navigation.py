"""Read-only navigation intent tool validated against an allowlist of internal LogiX routes."""

from __future__ import annotations

import re

from pydantic import BaseModel, Field

from logix_agent.modules.registry import (
    RiskLevel,
    ToolContext,
    ToolError,
    ToolRegistry,
    ToolSpec,
)

__all__ = [
    "NavigateUIIn",
    "NavigateUIOut",
    "is_allowed_navigation_path",
    "register",
]

_ALLOWED_STATIC_PATHS = (
    "/dashboard",
    "/orders",
    "/orders/new",
    "/shipments",
    "/transport",
    "/transport/new",
    "/routes",
    "/forecast",
    "/inventory",
    "/schedules",
    "/notifications",
    "/conversations",
    "/broadcasts",
    "/audit-logs",
    "/driver/trips",
    "/master-data/customers",
    "/master-data/drivers",
    "/master-data/products",
    "/master-data/vehicles",
    "/master-data/warehouses",
    "/settings/account",
    "/settings/organization",
)

_ALLOWED_QUERY = r"(?:\?[A-Za-z0-9_\-=&%.]+)?"
_STATIC_PATTERN = "|".join(re.escape(p) for p in _ALLOWED_STATIC_PATHS)
_DYNAMIC_ID = r"[A-Za-z0-9_\-]{1,64}"
_ALLOWED_ROUTE_RE = re.compile(
    rf"^(?:{_STATIC_PATTERN}"
    rf"|/orders/{_DYNAMIC_ID}"
    rf"|/shipments/{_DYNAMIC_ID}"
    rf"|/transport/{_DYNAMIC_ID}"
    rf"|/driver/trips/{_DYNAMIC_ID})"
    rf"{_ALLOWED_QUERY}$"
)

_ALLOWED_HINT = (
    "/dashboard, /orders, /orders/new, /orders/<id>, /shipments, /shipments/<id>, "
    "/transport, /transport/new, /transport/<id>, /routes, /forecast, /inventory, "
    "/schedules, /notifications, /conversations, /broadcasts, /audit-logs, "
    "/driver/trips, /driver/trips/<id>, /master-data/{customers|drivers|products|vehicles|warehouses}, "
    "/settings/{account|organization}"
)


def is_allowed_navigation_path(path: str) -> bool:
    """Return True if *path* is an allowlisted internal LogiX app route."""
    if not path or not path.startswith("/") or path.startswith("//") or ".." in path:
        return False
    return bool(_ALLOWED_ROUTE_RE.fullmatch(path))


class NavigateUIIn(BaseModel):
    path: str = Field(
        ...,
        min_length=1,
        max_length=300,
        description="Internal app path, e.g. /orders/<uuid> or /forecast.",
    )
    label: str | None = Field(
        default=None,
        max_length=80,
        description="Short Vietnamese label for the navigation card/button.",
    )
    reason: str | None = Field(
        default=None,
        max_length=200,
        description="Optional short reason for navigating to this page.",
    )


class NavigateUIOut(BaseModel):
    status: str = "navigate"
    path: str
    label: str | None = None


async def _handle_navigate_ui(ctx: ToolContext, args: BaseModel) -> BaseModel:
    del ctx
    payload = NavigateUIIn.model_validate(args.model_dump())
    path = payload.path.strip()
    if not is_allowed_navigation_path(path):
        raise ToolError(
            "INVALID_NAVIGATION_PATH",
            f"Navigation path '{path}' is not allowed. Allowed paths: {_ALLOWED_HINT}.",
        )
    return NavigateUIOut(
        path=path,
        label=payload.label.strip() if payload.label else None,
    )


def register(registry: ToolRegistry) -> None:
    registry.register(
        ToolSpec(
            name="navigate_ui",
            description=(
                "Navigate the user's LogiX web app to an internal page after answering. "
                "Use only when the user asks to open/go to/show a page or record, "
                "with real IDs returned by tools; never guess IDs."
            ),
            input_model=NavigateUIIn,
            output_model=NavigateUIOut,
            handler=_handle_navigate_ui,
            required_permission=None,
            risk_level=RiskLevel.READ,
            target_service="ui",
            version="1",
            scheduled_allowed=False,
        )
    )
