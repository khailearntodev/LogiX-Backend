"""Tools backed by forecast-service for SKU-warehouse demand forecasting."""

from __future__ import annotations

import logging
from datetime import date
from uuid import UUID

from pydantic import BaseModel, Field

from logix_agent.modules.registry import (
    RiskLevel,
    ToolContext,
    ToolRegistry,
    ToolSpec,
)
from logix_agent.modules.registry.registry import has_permission
from logix_agent.modules.tools.catalog._base import View
from logix_agent.modules.tools.http_client import ServiceClient

logger = logging.getLogger(__name__)

READ_FORECAST = "forecast:read"
RUN_FORECAST = "forecast:run"
READ_STOCK = "inventory:stock:read"
_ENRICH_PAGE_SIZE = 20
_MAX_ENRICH_PAGES = 10
_RISK_PRIORITY = {"HIGH": 0, "MEDIUM": 1, "LOW": 2}


# ---------------------------------------------------------------------------
# Output / Input View Models
# ---------------------------------------------------------------------------


class DailyForecastPointView(View):
    forecast_date: date
    predicted_quantity: float
    lower_bound: float
    upper_bound: float
    trend_component: float = 0.0
    weekly_component: float = 0.0


class MethodMetricsView(View):
    method_name: str
    rmse: float
    mae: float
    mape: float | None = None
    mape_zero_policy: str = "FILTER_POSITIVE"
    evaluated_days: int = 7


class DemandForecastOut(View):
    forecast_run_id: UUID
    forecast_series_id: UUID
    warehouse_id: UUID
    warehouse_name: str
    product_id: UUID
    sku_code: str
    product_name: str
    status: str
    model_name: str
    used_fallback: bool
    fallback_reason: str | None = None
    confidence_level: float
    observation_count: int
    training_start_date: date
    training_end_date: date
    horizon_days: int
    dataset_hash: str
    total_predicted_7d: float
    total_upper_bound_7d: float
    available_stock: float
    stockout_risk: bool
    shortfall_quantity: float
    recommended_action: str
    forecast_points: list[DailyForecastPointView]
    metrics: list[MethodMetricsView]


class StockoutRiskItemView(View):
    warehouse_id: UUID
    warehouse_name: str
    product_id: UUID
    sku_code: str
    product_name: str
    horizon_days: int
    total_predicted_demand: float
    total_upper_bound_demand: float
    available_stock: float
    shortfall_quantity: float
    risk_level: str
    recommended_replenishment: float
    recommended_action: str


class StockoutRisksOut(View):
    warehouse_id: UUID
    checked_sku_count: int
    at_risk_count: int
    items: list[StockoutRiskItemView]


class GetSkuDemandForecastIn(BaseModel):
    warehouse_id: UUID = Field(
        ...,
        description="UUID of the specific target warehouse explicitly specified by the user. Do not guess if omitted.",
    )
    product_id: UUID = Field(
        ...,
        description="UUID of the specific target product (SKU) explicitly specified by the user. Do not guess if omitted.",
    )
    horizon_days: int = Field(
        7,
        ge=1,
        le=30,
        description="Forecast horizon in days (default: 7).",
    )
    available_stock: float = Field(
        0.0,
        ge=0.0,
        description="Current available inventory stock used for stockout risk assessment.",
    )


class TriggerDemandForecastIn(BaseModel):
    warehouse_id: UUID = Field(
        ...,
        description="UUID of the specific target warehouse explicitly specified by the user. Do not guess if omitted.",
    )
    product_id: UUID = Field(
        ...,
        description="UUID of the specific target product (SKU) explicitly specified by the user. Do not guess if omitted.",
    )
    sku_code: str | None = Field(
        None,
        description="SKU code identifier (e.g., SP-SN-18L).",
    )
    product_name: str | None = Field(
        None,
        description="Display name of the product.",
    )
    horizon_days: int = Field(
        7,
        ge=1,
        le=30,
        description="Forecast horizon in days (default: 7).",
    )
    available_stock: float = Field(
        0.0,
        ge=0.0,
        description="Current available inventory stock used for stockout risk assessment.",
    )


class CheckStockoutRiskIn(BaseModel):
    warehouse_id: UUID = Field(
        ...,
        description="UUID of the warehouse to evaluate for stockout risks.",
    )
    horizon_days: int = Field(
        7,
        ge=1,
        le=30,
        description="Forecast horizon in days (default: 7).",
    )


# ---------------------------------------------------------------------------
# Live Inventory & Master-Data Enrichment Helpers
# ---------------------------------------------------------------------------


async def _fetch_warehouse_available_stock(
    client: ServiceClient,
    ctx: ToolContext,
    warehouse_id: UUID,
) -> dict[UUID, float] | None:
    if not has_permission(ctx.actor, READ_STOCK):
        return None

    stock_map: dict[UUID, float] = {}
    for page in range(1, _MAX_ENRICH_PAGES + 1):
        try:
            raw = await client.request(
                "inventory",
                "GET",
                "/api/v1/inventory/balances",
                ctx,
                params={
                    "warehouseId": str(warehouse_id),
                    "page": page,
                    "pageSize": _ENRICH_PAGE_SIZE,
                },
            )
        except Exception as exc:
            logger.warning(
                "Failed to fetch warehouse inventory balances for warehouse=%s page=%d: %s",
                warehouse_id,
                page,
                exc,
            )
            return None if page == 1 else stock_map

        if not isinstance(raw, dict) or not isinstance(raw.get("items"), list):
            return None if page == 1 else stock_map

        items = raw["items"]
        if not items:
            break

        for row in items:
            if not isinstance(row, dict):
                continue
            raw_pid = row.get("productId") or row.get("product_id")
            raw_avail = row.get("availableQuantity")
            if raw_avail is None:
                raw_avail = row.get("available_quantity")
            if raw_pid is None or raw_avail is None:
                continue
            try:
                pid = UUID(str(raw_pid))
                avail = round(max(0.0, float(raw_avail)), 3)
            except (TypeError, ValueError):
                continue
            stock_map[pid] = avail

        total = raw.get("total")
        if len(items) < _ENRICH_PAGE_SIZE or (
            isinstance(total, int) and page * _ENRICH_PAGE_SIZE >= total
        ):
            break

    return stock_map


async def _fetch_sku_available_stock(
    client: ServiceClient,
    ctx: ToolContext,
    warehouse_id: UUID,
    product_id: UUID,
) -> float | None:
    if not has_permission(ctx.actor, READ_STOCK):
        return None

    try:
        raw = await client.request(
            "inventory",
            "GET",
            f"/api/v1/inventory/balances/{warehouse_id}/{product_id}",
            ctx,
        )
    except Exception as exc:
        logger.warning(
            "Failed to fetch SKU inventory balance for warehouse=%s product=%s: %s",
            warehouse_id,
            product_id,
            exc,
        )
        return None

    if not isinstance(raw, dict):
        return None
    raw_avail = raw.get("availableQuantity")
    if raw_avail is None:
        raw_avail = raw.get("available_quantity")
    if raw_avail is None:
        return None
    try:
        return round(max(0.0, float(raw_avail)), 3)
    except (TypeError, ValueError):
        return None


async def _fetch_product_labels(
    client: ServiceClient,
    ctx: ToolContext,
) -> dict[UUID, tuple[str, str]]:
    labels: dict[UUID, tuple[str, str]] = {}
    for page in range(1, _MAX_ENRICH_PAGES + 1):
        try:
            raw = await client.request(
                "master_data",
                "GET",
                "/api/v1/products",
                ctx,
                params={"page": page, "pageSize": _ENRICH_PAGE_SIZE},
            )
        except Exception as exc:
            logger.warning("Failed to fetch product labels page=%d: %s", page, exc)
            break

        if not isinstance(raw, dict) or not isinstance(raw.get("items"), list):
            break

        items = raw["items"]
        if not items:
            break

        for row in items:
            if not isinstance(row, dict) or row.get("id") is None:
                continue
            try:
                pid = UUID(str(row["id"]))
            except (TypeError, ValueError):
                continue
            labels[pid] = (str(row.get("sku") or ""), str(row.get("name") or ""))

        total = raw.get("total")
        if len(items) < _ENRICH_PAGE_SIZE or (
            isinstance(total, int) and page * _ENRICH_PAGE_SIZE >= total
        ):
            break

    return labels


def _enrich_stockout_risks(
    result: StockoutRisksOut,
    stock_map: dict[UUID, float] | None,
    product_labels: dict[UUID, tuple[str, str]],
) -> StockoutRisksOut:
    updated_items: list[StockoutRiskItemView] = []
    for item in result.items:
        updates: dict[str, object] = {}
        label = product_labels.get(item.product_id)
        if label is not None:
            sku, name = label
            if not item.sku_code and sku:
                updates["sku_code"] = sku
            if not item.product_name and name:
                updates["product_name"] = name

        if stock_map is not None:
            available = round(max(0.0, stock_map.get(item.product_id, 0.0)), 3)
            shortfall = max(0.0, round(item.total_predicted_demand - available, 3))
            safety_shortfall = max(0.0, round(item.total_upper_bound_demand - available, 3))
            recommended_replenishment = max(shortfall, safety_shortfall)
            if shortfall > 0.0:
                risk_level = "HIGH"
                recommended_action = (
                    f"Stockout risk detected: {item.horizon_days}-day forecast requires "
                    f"{item.total_predicted_demand:.1f} units (upper bound {item.total_upper_bound_demand:.1f}), "
                    f"exceeding available stock ({available:.1f}). "
                    f"Advisory: replenish at least {recommended_replenishment:.1f} units."
                )
            elif safety_shortfall > 0.0:
                risk_level = "MEDIUM"
                recommended_action = (
                    f"Safety stock buffer risk: available stock ({available:.1f}) covers predicted demand "
                    f"({item.total_predicted_demand:.1f}) but falls short of the {item.horizon_days}-day "
                    f"upper bound ({item.total_upper_bound_demand:.1f}). "
                    f"Advisory: consider replenishing {recommended_replenishment:.1f} units as safety buffer."
                )
            else:
                risk_level = "LOW"
                recommended_action = (
                    f"Stock level is sufficient: available stock ({available:.1f}) covers the "
                    f"{item.horizon_days}-day upper-bound demand ({item.total_upper_bound_demand:.1f} units)."
                )
            updates.update(
                {
                    "available_stock": available,
                    "shortfall_quantity": shortfall,
                    "risk_level": risk_level,
                    "recommended_replenishment": recommended_replenishment,
                    "recommended_action": recommended_action,
                }
            )

        updated_items.append(item.model_copy(update=updates) if updates else item)

    if stock_map is not None:
        updated_items.sort(
            key=lambda it: (
                _RISK_PRIORITY.get(it.risk_level, 3),
                -it.recommended_replenishment,
                it.sku_code or str(it.product_id),
            )
        )
        at_risk_count = sum(1 for it in updated_items if it.risk_level in ("HIGH", "MEDIUM"))
    else:
        at_risk_count = result.at_risk_count

    return result.model_copy(update={"items": updated_items, "at_risk_count": at_risk_count})


# ---------------------------------------------------------------------------
# Tool Registration
# ---------------------------------------------------------------------------


def register(registry: ToolRegistry, client: ServiceClient) -> None:
    async def handle_get_sku_demand_forecast(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, GetSkuDemandForecastIn)
        params = args.model_dump(mode="json", exclude_none=True)
        if args.available_stock == 0.0:
            live_stock = await _fetch_sku_available_stock(
                client, ctx, args.warehouse_id, args.product_id
            )
            if live_stock is not None:
                params["available_stock"] = live_stock
        raw = await client.request(
            "forecast",
            "GET",
            "/api/v1/forecast/results",
            ctx,
            params=params or None,
        )
        return DemandForecastOut.model_validate(raw)

    registry.register(
        ToolSpec(
            name="get_sku_demand_forecast",
            description=(
                "Retrieve the 7-day daily demand forecast for a specific SKU at a specific warehouse using Meta Prophet, "
                "including 80% confidence intervals (lower_bound to upper_bound), backtesting metrics "
                "(RMSE, MAE, MAPE vs Naive and Moving Average 7 baselines), and advisory replenishment recommendations. "
                "PRECONDITION: ONLY call when the user has specified BOTH the target warehouse AND product/SKU — "
                "never iterate or auto-select warehouses/SKUs when unspecified."
            ),
            input_model=GetSkuDemandForecastIn,
            output_model=DemandForecastOut,
            handler=handle_get_sku_demand_forecast,
            required_permission=READ_FORECAST,
            risk_level=RiskLevel.READ,
            target_service="forecast",
            scheduled_allowed=True,
        )
    )

    async def handle_trigger_demand_forecast(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, TriggerDemandForecastIn)
        payload = args.model_dump(mode="json", exclude_none=True)
        if args.available_stock == 0.0:
            live_stock = await _fetch_sku_available_stock(
                client, ctx, args.warehouse_id, args.product_id
            )
            if live_stock is not None:
                payload["available_stock"] = live_stock
        raw = await client.request(
            "forecast",
            "POST",
            "/api/v1/forecast/runs",
            ctx,
            json=payload,
        )
        return DemandForecastOut.model_validate(raw)

    registry.register(
        ToolSpec(
            name="trigger_demand_forecast",
            description=(
                "Trigger an on-demand 7-day demand forecast computation run for a specific SKU-warehouse pair "
                "using Meta Prophet (with automatic Moving Average fallback for sparse data) and return "
                "the predicted quantities, confidence intervals, and accuracy metrics. "
                "PRECONDITION: ONLY call when the user has specified BOTH the target warehouse AND product/SKU."
            ),
            input_model=TriggerDemandForecastIn,
            output_model=DemandForecastOut,
            handler=handle_trigger_demand_forecast,
            required_permission=RUN_FORECAST,
            risk_level=RiskLevel.READ,
            target_service="forecast",
            scheduled_allowed=True,
        )
    )

    async def handle_check_stockout_risk(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, CheckStockoutRiskIn)
        params = args.model_dump(mode="json", exclude_none=True)
        raw = await client.request(
            "forecast",
            "GET",
            "/api/v1/forecast/stockout-risks",
            ctx,
            params=params or None,
        )
        result = StockoutRisksOut.model_validate(raw)
        stock_map = await _fetch_warehouse_available_stock(client, ctx, args.warehouse_id)
        product_labels: dict[UUID, tuple[str, str]] = {}
        if any(not it.sku_code or not it.product_name for it in result.items):
            product_labels = await _fetch_product_labels(client, ctx)
        return _enrich_stockout_risks(result, stock_map, product_labels)

    registry.register(
        ToolSpec(
            name="check_stockout_risk",
            description=(
                "Scan warehouse SKUs against their 7-day upper-bound forecasted demand to detect "
                "potential stockout risks (CRITICAL, WARNING, SAFE) and provide advisory replenishment quantities."
            ),
            input_model=CheckStockoutRiskIn,
            output_model=StockoutRisksOut,
            handler=handle_check_stockout_risk,
            required_permission=READ_FORECAST,
            risk_level=RiskLevel.READ,
            target_service="forecast",
            scheduled_allowed=True,
        )
    )
