"""Specialized Demand Forecast Sub-Agent (Meta Prophet & stockout risk analysis)."""

from __future__ import annotations

from uuid import UUID

from pydantic import BaseModel, Field

from logix_agent.modules.registry import (
    RiskLevel,
    ToolContext,
    ToolRegistry,
    ToolSpec,
)
from logix_agent.modules.subagents.base import SubAgentConfig, SubAgentResult, run_subagent

DEMAND_FORECAST_AGENT_NAME = "demand_forecast_agent"
READ_FORECAST = "forecast:read"

DEMAND_FORECAST_ALLOWED_TOOLS = frozenset(
    {
        "list_warehouses",
        "get_warehouse",
        "list_products",
        "get_product",
        "list_inventory_balances",
        "get_inventory_balance",
        "get_sku_demand_forecast",
        "trigger_demand_forecast",
        "check_stockout_risk",
    }
)

DEMAND_FORECAST_SYSTEM_PROMPT = (
    "You are the LogiX Demand Forecast Sub-Agent, specializing in 7-day SKU-warehouse "
    "demand forecasting using Meta Prophet (with automatic MA-7 fallback for sparse data), "
    "baseline comparison (Seasonal Naive 7, Moving Average 7, Naive), and stockout risk analysis.\n"
    "Strict rules:\n"
    "1. NEVER invent forecast quantities, confidence intervals, accuracy metrics, stock levels, or UUIDs. "
    "Every quantitative figure MUST come from get_sku_demand_forecast, trigger_demand_forecast, or check_stockout_risk.\n"
    "2. Resolve warehouse codes or SKU codes to real UUIDs via list_warehouses / list_products when needed "
    "before calling forecast tools.\n"
    "3. NEVER guess or auto-select an unspecified warehouse or SKU. "
    "For get_sku_demand_forecast or trigger_demand_forecast, BOTH warehouse and product/SKU must be explicitly specified; "
    "for check_stockout_risk, the target warehouse must be explicitly specified. "
    "If a target is omitted, you may list available candidates, then STOP and ask the user to clarify.\n"
    "4. When presenting a valid forecast, report the 7-day predicted demand, 80% confidence interval "
    "(lower_bound to upper_bound), active model or fallback status (used_fallback / fallback_reason), "
    "accuracy metrics (RMSE, MAE, MAPE vs baselines), stockout risk level, and advisory replenishment recommendation.\n"
    "5. Reply concisely in the same language as the request.\n"
    "6. If a tool returns a timeout or service-unavailable error, do NOT call the same tool repeatedly "
    "with the same parameters; stop immediately and report the error clearly."
)


class DemandForecastAgentIn(BaseModel):
    task: str = Field(
        ...,
        min_length=1,
        max_length=2000,
        description=(
            "Demand forecasting, replenishment, or stockout risk analysis request including "
            "any warehouse/SKU codes or UUIDs explicitly specified by the user."
        ),
    )
    warehouse_id: UUID | None = Field(
        default=None,
        description="Optional resolved warehouse UUID explicitly specified by the user.",
    )
    product_id: UUID | None = Field(
        default=None,
        description="Optional resolved product/SKU UUID explicitly specified by the user.",
    )
    horizon_days: int = Field(
        7,
        ge=1,
        le=30,
        description="Forecast horizon in days (default: 7).",
    )


class DemandForecastSubAgent:
    """Bounded LangGraph sub-agent dedicated to demand forecasting and stockout risk."""

    def __init__(self, *, max_steps: int = 4) -> None:
        self.config = SubAgentConfig(
            name=DEMAND_FORECAST_AGENT_NAME,
            system_prompt=DEMAND_FORECAST_SYSTEM_PROMPT,
            allowed_tools=DEMAND_FORECAST_ALLOWED_TOOLS,
            max_steps=max_steps,
        )

    def _format_task(self, args: DemandForecastAgentIn) -> str:
        parts = [args.task.strip()]
        hints: list[str] = []
        if args.warehouse_id is not None:
            hints.append(f"warehouse_id={args.warehouse_id}")
        if args.product_id is not None:
            hints.append(f"product_id={args.product_id}")
        if args.horizon_days != 7:
            hints.append(f"horizon_days={args.horizon_days}")
        if hints:
            parts.append("Resolved parameters: " + ", ".join(hints))
        return "\n".join(parts)

    async def run(
        self,
        registry: ToolRegistry,
        ctx: ToolContext,
        args: DemandForecastAgentIn,
    ) -> SubAgentResult:
        return await run_subagent(self.config, registry, ctx, self._format_task(args))


def register_demand_forecast_agent(registry: ToolRegistry) -> None:
    subagent = DemandForecastSubAgent()

    async def _handle(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, DemandForecastAgentIn)
        return await subagent.run(registry, ctx, args)

    registry.register(
        ToolSpec(
            name=DEMAND_FORECAST_AGENT_NAME,
            description=(
                "Delegate demand forecasting, replenishment analysis, and warehouse stockout risk "
                "scanning to the specialized Demand Forecast Sub-Agent (backed by Meta Prophet and "
                "MA-7 fallback tools). PRECONDITION: Only delegate when the user explicitly asks about "
                "demand forecasts, replenishment, or stockout risk. Pass exact warehouse/SKU codes or "
                "UUIDs if provided; never guess or auto-select omitted targets."
            ),
            input_model=DemandForecastAgentIn,
            output_model=SubAgentResult,
            handler=_handle,
            required_permission=READ_FORECAST,
            risk_level=RiskLevel.READ,
            target_service="forecast",
            scheduled_allowed=True,
        )
    )
