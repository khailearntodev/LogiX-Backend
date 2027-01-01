"""Specialized LangGraph sub-agents exposed via the Sub-Agent-as-Tool pattern."""

from __future__ import annotations

from logix_agent.modules.registry import ToolRegistry
from logix_agent.modules.subagents.base import (
    SubAgentConfig,
    SubAgentResult,
    build_subagent_graph,
    run_subagent,
    scoped_tools_for_subagent,
)
from logix_agent.modules.subagents.demand_forecast_agent import (
    DEMAND_FORECAST_AGENT_NAME,
    DEMAND_FORECAST_ALLOWED_TOOLS,
    DemandForecastAgentIn,
    DemandForecastSubAgent,
    register_demand_forecast_agent,
)
from logix_agent.modules.subagents.route_optimizer_agent import (
    ROUTE_OPTIMIZER_AGENT_NAME,
    ROUTE_OPTIMIZER_ALLOWED_TOOLS,
    RouteOptimizerAgentIn,
    RouteOptimizerSubAgent,
    register_route_optimizer_agent,
)

__all__ = [
    "DEMAND_FORECAST_AGENT_NAME",
    "DEMAND_FORECAST_ALLOWED_TOOLS",
    "ROUTE_OPTIMIZER_AGENT_NAME",
    "ROUTE_OPTIMIZER_ALLOWED_TOOLS",
    "DemandForecastAgentIn",
    "DemandForecastSubAgent",
    "RouteOptimizerAgentIn",
    "RouteOptimizerSubAgent",
    "SubAgentConfig",
    "SubAgentResult",
    "build_subagent_graph",
    "register",
    "register_demand_forecast_agent",
    "register_route_optimizer_agent",
    "run_subagent",
    "scoped_tools_for_subagent",
]


def register(registry: ToolRegistry) -> None:
    """Register all specialized sub-agents into the central ToolRegistry."""
    register_demand_forecast_agent(registry)
    register_route_optimizer_agent(registry)
