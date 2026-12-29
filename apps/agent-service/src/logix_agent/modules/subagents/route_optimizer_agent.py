"""Specialized Route Optimizer Sub-Agent (Google OR-Tools CVRP & route comparison)."""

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

ROUTE_OPTIMIZER_AGENT_NAME = "route_optimizer_agent"
READ_ROUTE = "transport:route:read"

# Explicitly excludes `approve_trip_route`: route approval MUST remain on Planner's Confirmation Gate.
ROUTE_OPTIMIZER_ALLOWED_TOOLS = frozenset(
    {
        "list_trips",
        "get_trip",
        "list_vehicles",
        "get_vehicle",
        "list_drivers",
        "get_driver",
        "propose_trip_route",
        "get_route_plan_comparison",
    }
)

ROUTE_OPTIMIZER_SYSTEM_PROMPT = (
    "You are the LogiX Route Optimizer Sub-Agent, specializing in Single-Vehicle CVRP "
    "delivery route optimization using Google OR-Tools, OSRM/Haversine distance matrices, "
    "and baseline comparison (FIFO, Regional+FIFO, Nearest Neighbor).\n"
    "Strict rules:\n"
    "1. NEVER invent distances, savings, stop sequences, versions, input hashes, or UUIDs. "
    "Every optimization proposal and baseline comparison MUST come from propose_trip_route or get_route_plan_comparison.\n"
    "2. When a trip code (e.g., TRIP-2026-01) is given without its UUID or expected_trip_version, "
    "first call list_trips or get_trip to retrieve the real trip_id and current version.\n"
    "3. NEVER guess or auto-select an unspecified delivery trip. If the user did not explicitly name "
    "a trip code or UUID, you may call list_trips to show available candidates, then STOP and ask the user to choose.\n"
    "4. NEVER approve or dispatch routes yourself. Return the exact trip_id, route_plan_id, "
    "expected_version, plan_version, input_hash, optimal stop order, distance savings vs baselines, "
    "and capacity summary so the Planner Agent can trigger Confirmation Gate approval (approve_trip_route) "
    "when the dispatcher explicitly requests it.\n"
    "5. Reply concisely in the same language as the request.\n"
    "6. If a tool returns a timeout or service-unavailable error, do NOT call the same tool repeatedly "
    "with the same parameters; stop immediately and report the error clearly."
)


class RouteOptimizerAgentIn(BaseModel):
    task: str = Field(
        ...,
        min_length=1,
        max_length=2000,
        description=(
            "Delivery route optimization or route-plan comparison request including "
            "any trip code/UUID explicitly specified by the user."
        ),
    )
    trip_id: UUID | None = Field(
        default=None,
        description="Optional resolved DRAFT/target trip UUID explicitly specified by the user.",
    )
    route_plan_id: UUID | None = Field(
        default=None,
        description="Optional route plan UUID for baseline comparison.",
    )


class RouteOptimizerSubAgent:
    """Bounded LangGraph sub-agent dedicated to OR-Tools route optimization and analysis."""

    def __init__(self, *, max_steps: int = 4) -> None:
        self.config = SubAgentConfig(
            name=ROUTE_OPTIMIZER_AGENT_NAME,
            system_prompt=ROUTE_OPTIMIZER_SYSTEM_PROMPT,
            allowed_tools=ROUTE_OPTIMIZER_ALLOWED_TOOLS,
            max_steps=max_steps,
        )

    def _format_task(self, args: RouteOptimizerAgentIn) -> str:
        parts = [args.task.strip()]
        hints: list[str] = []
        if args.trip_id is not None:
            hints.append(f"trip_id={args.trip_id}")
        if args.route_plan_id is not None:
            hints.append(f"route_plan_id={args.route_plan_id}")
        if hints:
            parts.append("Resolved parameters: " + ", ".join(hints))
        return "\n".join(parts)

    async def run(
        self,
        registry: ToolRegistry,
        ctx: ToolContext,
        args: RouteOptimizerAgentIn,
    ) -> SubAgentResult:
        return await run_subagent(self.config, registry, ctx, self._format_task(args))


def register_route_optimizer_agent(registry: ToolRegistry) -> None:
    subagent = RouteOptimizerSubAgent()

    async def _handle(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, RouteOptimizerAgentIn)
        return await subagent.run(registry, ctx, args)

    registry.register(
        ToolSpec(
            name=ROUTE_OPTIMIZER_AGENT_NAME,
            description=(
                "Delegate delivery route optimization and baseline comparison to the specialized "
                "Route Optimizer Sub-Agent (backed by Google OR-Tools CVRP and OSRM/Haversine tools). "
                "Does NOT approve or dispatch routes; returns exact trip/plan identifiers for Planner "
                "Confirmation Gate approval. PRECONDITION: Only delegate when the user explicitly asks "
                "to optimize or compare delivery routes; never guess or auto-select an unspecified trip."
            ),
            input_model=RouteOptimizerAgentIn,
            output_model=SubAgentResult,
            handler=_handle,
            required_permission=READ_ROUTE,
            risk_level=RiskLevel.READ,
            target_service="transport",
            scheduled_allowed=True,
        )
    )
