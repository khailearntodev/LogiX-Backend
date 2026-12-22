"""Tools backed by fulfillment-service (shipments queries and sensitive dispatch)."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel, Field, ValidationError

from logix_agent.modules.registry import (
    PreviewResult,
    RiskLevel,
    ToolContext,
    ToolError,
    ToolRegistry,
    ToolSpec,
)
from logix_agent.modules.tools.catalog._base import Page, PageIn, View, read_tool
from logix_agent.modules.tools.http_client import TOOL_BAD_RESPONSE, ServiceClient

READ_SHIPMENT = "fulfillment:shipment:read"
DISPATCH_SHIPMENT = "fulfillment:shipment:dispatch"
BASE = "/api/v1/shipments"


class ShipmentSummaryOut(View):
    id: UUID
    shipment_number: str
    order_id: UUID
    order_number: str
    warehouse_id: UUID
    status: str
    total_weight: str | float
    total_volume: str | float
    version: int
    created_at: datetime


class ShipmentItemOut(View):
    id: UUID
    order_line_id: UUID
    line_number: int | None = None
    product_id: UUID
    sku_snapshot: str
    product_name_snapshot: str
    unit_snapshot: str
    quantity: str | float
    weight: str | float | None = None
    volume: str | float | None = None


class ShipmentDetailOut(ShipmentSummaryOut):
    delivery_address_id: UUID | None = None
    reservation_group_id: UUID | None = None
    assigned_trip_id: UUID | None = None
    dispatch_issued_at: datetime | None = None
    ready_at: datetime | None = None
    delivered_at: datetime | None = None
    failed_at: datetime | None = None
    failure_reason: str | None = None
    items: list[ShipmentItemOut] = Field(default_factory=list)


class ListShipmentsIn(PageIn):
    order_id: UUID | None = Field(None, description="Filter by order id")
    warehouse_id: UUID | None = Field(None, description="Filter by warehouse id")
    status: str | None = Field(
        None,
        description="Filter by status (PENDING_PICK, PICKING, READY_TO_SHIP, DISPATCHED, DELIVERED, FAILED, CANCELED)",
    )


class GetShipmentIn(BaseModel):
    shipment_id: UUID = Field(description="Shipment id")


class DispatchShipmentIn(BaseModel):
    shipment_id: UUID = Field(
        description=(
            "UUID of the specific READY_TO_SHIP shipment explicitly identified by the user (by shipment number or ID). "
            "Never auto-select a shipment from list_shipments when the user has not specified which shipment to dispatch."
        )
    )
    expected_version: int | None = Field(
        None, description="Expected version of the shipment, taken from preview if omitted"
    )
    order_version: int | None = Field(
        None, description="Expected version of the order, taken from preview if omitted"
    )


class DispatchShipmentOut(ShipmentSummaryOut):
    pass


def register(registry: ToolRegistry, client: ServiceClient) -> None:
    registry.register(
        read_tool(
            client=client,
            name="list_shipments",
            description="List shipments (filter by order id, warehouse id, status).",
            service="fulfillment",
            path=BASE,
            input_model=ListShipmentsIn,
            output_model=Page[ShipmentSummaryOut],
            permission=READ_SHIPMENT,
        )
    )
    registry.register(
        read_tool(
            client=client,
            name="get_shipment",
            description="Get details of one shipment including items, quantities, and status.",
            service="fulfillment",
            path=f"{BASE}/{{shipment_id}}",
            input_model=GetShipmentIn,
            output_model=ShipmentDetailOut,
            permission=READ_SHIPMENT,
        )
    )

    async def preview_dispatch(ctx: ToolContext, args: BaseModel) -> PreviewResult:
        assert isinstance(args, DispatchShipmentIn)
        raw = await client.request(
            "fulfillment",
            "GET",
            f"{BASE}/{args.shipment_id}/dispatch-preview",
            ctx,
        )
        if not isinstance(raw, dict) or "version" not in raw:
            raise ToolError(
                TOOL_BAD_RESPONSE, "Dịch vụ vận chuyển trả về preview không hợp lệ."
            )
        version = int(raw["version"])

        shipment_number = (
            raw.get("shipmentNumber")
            or raw.get("shipment_number")
            or str(args.shipment_id)[:16]
        )
        order_id = raw.get("orderId") or raw.get("order_id")

        attributes: list[dict[str, str]] = [
            {"label": "Mã vận đơn", "value": str(shipment_number)},
        ]
        if order_id:
            attributes.append({"label": "Mã đơn hàng", "value": str(order_id)[:16]})
        if "orderVersion" in raw:
            attributes.append({"label": "Phiên bản đơn hàng", "value": str(raw["orderVersion"])})

        ui: dict[str, Any] = {
            "title": "Xuất kho vận chuyển",
            "subtitle": f"Vận đơn #{shipment_number}",
            "icon": "truck",
            "severity": "info",
            "impact": "Thao tác này sẽ cập nhật trạng thái vận đơn sang Đang vận chuyển và xuất hàng khỏi kho.",
            "attributes": attributes,
        }

        binding: dict[str, Any] = {"version": version}
        if "orderVersion" in raw and raw["orderVersion"] is not None:
            binding["orderVersion"] = int(raw["orderVersion"])

        return PreviewResult(
            target_type="shipment",
            target_id=str(args.shipment_id),
            target_version=version,
            summary={**raw, "ui": ui},
            execution_binding=binding,
        )

    async def handle_dispatch(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, DispatchShipmentIn)
        version = args.expected_version
        if version is None and ctx.approval is not None:
            version = ctx.approval.target_version

        if version is None:
            raise ToolError(
                "VERSION_REQUIRED",
                "Cần cung cấp phiên bản vận đơn (version) để xuất chuyến.",
            )

        binding = (
            ctx.approval.execution_binding
            if ctx.approval is not None and isinstance(ctx.approval.execution_binding, dict)
            else {}
        )
        order_version = (
            args.order_version
            if args.order_version is not None
            else int(binding["orderVersion"])
            if "orderVersion" in binding
            else 1
        )
        request_id = str(uuid.uuid4())
        raw = await client.request(
            "fulfillment",
            "POST",
            f"{BASE}/{args.shipment_id}/dispatch",
            ctx,
            json={
                "version": version,
                "orderVersion": order_version,
                "requestId": request_id,
                "confirmed": True,
            },
        )
        try:
            return DispatchShipmentOut.model_validate(raw)
        except ValidationError:
            raise ToolError(
                TOOL_BAD_RESPONSE, "Dịch vụ vận chuyển trả về kết quả không hợp lệ."
            ) from None

    registry.register(
        ToolSpec(
            name="dispatch_shipment",
            description=(
                "Dispatch a specific shipment to begin transport (SENSITIVE: requires Confirmation Gate preview). "
                "PRECONDITION: ONLY call when the user has explicitly identified which shipment (by shipment number or ID) "
                "to dispatch — never auto-pick from list_shipments even if only one READY_TO_SHIP shipment exists."
            ),
            risk_level=RiskLevel.WRITE,
            target_service="fulfillment",
            required_permission=DISPATCH_SHIPMENT,
            input_model=DispatchShipmentIn,
            output_model=DispatchShipmentOut,
            preview=preview_dispatch,
            handler=handle_dispatch,
        )
    )
