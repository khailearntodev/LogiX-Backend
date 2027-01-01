"""Unit and integration tests for DemandForecastSubAgent and RouteOptimizerSubAgent."""

from __future__ import annotations

import uuid
from collections.abc import Sequence

import httpx
import pytest
from ag_ui.core import BaseEvent, EventType, RunAgentInput, UserMessage
from langgraph.checkpoint.memory import InMemorySaver

from logix_agent.modules.agui.router import build_agui_runtime
from logix_agent.modules.ai.adapters.fake_gateway import FakeModelGateway
from logix_agent.modules.ai.contracts import (
    FinishReason,
    ModelRequest,
    ModelResponse,
    ModelToolCall,
    ModelUsage,
    ToolDefinition,
)
from logix_agent.modules.ai.langchain_adapter import ModelGatewayChatModel
from logix_agent.modules.auth import Actor
from logix_agent.modules.planner.graph import build_planner_graph
from logix_agent.modules.registry import ToolContext, ToolError, ToolPermissionError, ToolRegistry
from logix_agent.modules.subagents import (
    DEMAND_FORECAST_AGENT_NAME,
    ROUTE_OPTIMIZER_AGENT_NAME,
    DemandForecastAgentIn,
    DemandForecastSubAgent,
    RouteOptimizerAgentIn,
    RouteOptimizerSubAgent,
    SubAgentResult,
    scoped_tools_for_subagent,
)
from logix_agent.modules.tools.catalog import build_tool_registry
from logix_agent.modules.tools.http_client import ServiceClient

WH_ID = uuid.uuid4()
PROD_ID = uuid.uuid4()
TRIP_ID = uuid.uuid4()
PLAN_ID = uuid.uuid4()
RUN_ID = uuid.uuid4()
OPT_RUN_ID = uuid.uuid4()


def _sample_forecast_payload() -> dict:
    return {
        "forecast_run_id": str(RUN_ID),
        "forecast_series_id": str(uuid.uuid4()),
        "warehouse_id": str(WH_ID),
        "warehouse_name": "Kho Tổng Tân Bình",
        "product_id": str(PROD_ID),
        "sku_code": "SKU-FMCG-001",
        "product_name": "Nước Giải Khát 24 Lon",
        "status": "COMPLETED",
        "model_name": "Meta Prophet",
        "used_fallback": False,
        "fallback_reason": None,
        "confidence_level": 0.8,
        "observation_count": 56,
        "training_start_date": "2026-08-20",
        "training_end_date": "2026-10-14",
        "horizon_days": 7,
        "dataset_hash": "a1b2c3d4e5f6",
        "total_predicted_7d": 324.5,
        "total_upper_bound_7d": 362.0,
        "available_stock": 280.0,
        "stockout_risk": True,
        "shortfall_quantity": 82.0,
        "recommended_action": "Advisory: Recommend replenishing at least 82 units.",
        "forecast_points": [
            {
                "forecast_date": "2026-10-15",
                "predicted_quantity": 45.0,
                "lower_bound": 39.5,
                "upper_bound": 50.5,
                "trend_component": 42.0,
                "weekly_component": 3.0,
            }
        ],
        "metrics": [
            {
                "method_name": "Meta Prophet",
                "rmse": 4.12,
                "mae": 3.45,
                "mape": 7.8,
                "mape_zero_policy": "FILTER_POSITIVE",
                "evaluated_days": 7,
            }
        ],
    }


def _sample_trip_list_payload() -> dict:
    return {
        "items": [
            {
                "id": str(TRIP_ID),
                "tripNumber": "TRIP-2026-01",
                "warehouseId": str(WH_ID),
                "vehicleId": None,
                "driverId": None,
                "status": "DRAFT",
                "plannedStartAt": "2026-12-29T08:00:00.000Z",
                "totalWeight": "500.000",
                "totalVolume": "3.200",
                "version": 2,
                "totalStops": 4,
                "completedStops": 0,
            }
        ],
        "page": 1,
        "limit": 20,
        "total": 1,
    }


def _sample_route_plan_payload() -> dict:
    return {
        "id": str(PLAN_ID),
        "tripId": str(TRIP_ID),
        "planVersion": 1,
        "version": 1,
        "source": "OPTIMIZED",
        "inputHash": "b" * 64,
        "optimizationRunId": str(OPT_RUN_ID),
        "totalDistance": "18.450",
        "estimatedCost": None,
        "metrics": {"baseline_input_order_km": 26.8, "total_duration_minutes": 48},
        "approvedBy": None,
        "approvedAt": None,
        "stops": [{"tripStopId": str(uuid.uuid4()), "sequence": 1, "eta": None}],
    }


def _make_registry() -> ToolRegistry:
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/v1/forecast/results":
            return httpx.Response(200, json=_sample_forecast_payload())
        if path == "/api/v1/trips" and request.method == "GET":
            return httpx.Response(200, json=_sample_trip_list_payload())
        if path == f"/api/v1/trips/{TRIP_ID}/route-optimizations" and request.method == "POST":
            return httpx.Response(201, json=_sample_route_plan_payload())
        if path == f"/api/v1/trips/{TRIP_ID}/route-plans/{PLAN_ID}" and request.method == "GET":
            return httpx.Response(200, json=_sample_route_plan_payload())
        return httpx.Response(404, json={"message": f"Unhandled path {path}"})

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
        transport=httpx.MockTransport(handler),
    )
    return build_tool_registry(client)


def _actor(*permissions: str, role: str = "MEMBER") -> Actor:
    return Actor(
        user_id="user-1",
        tenant_id="tenant-1",
        role=role,
        permissions=frozenset(permissions),
        access_token="tok-test",
    )


def _tool_resp(
    name: str, args: dict, *, call_id: str = "tc-1", in_tok: int = 100, out_tok: int = 30
) -> ModelResponse:
    return ModelResponse(
        provider="fake",
        model="fake-subagent",
        model_profile="planner-default",
        gateway_backend="fake",
        tool_calls=[ModelToolCall(id=call_id, name=name, arguments=args)],
        finish_reason=FinishReason.TOOL_CALL,
        usage=ModelUsage(input_tokens=in_tok, output_tokens=out_tok, total_tokens=in_tok + out_tok),
    )


def _text_resp(text: str, *, in_tok: int = 120, out_tok: int = 40) -> ModelResponse:
    return ModelResponse(
        provider="fake",
        model="fake-subagent",
        model_profile="planner-default",
        gateway_backend="fake",
        content=text,
        finish_reason=FinishReason.STOP,
        usage=ModelUsage(input_tokens=in_tok, output_tokens=out_tok, total_tokens=in_tok + out_tok),
    )


@pytest.mark.asyncio
async def test_demand_forecast_subagent_executes_prophet_tool_and_returns_structured_result() -> None:
    registry = _make_registry()
    gateway = FakeModelGateway(
        responses=[
            _tool_resp(
                "get_sku_demand_forecast",
                {"warehouse_id": str(WH_ID), "product_id": str(PROD_ID), "horizon_days": 7},
                call_id="fc_1",
            ),
            _text_resp("Dự báo 7 ngày bằng Meta Prophet: 324.5 đơn vị (cảnh báo thiếu 82 đơn vị)."),
        ]
    )
    model = ModelGatewayChatModel(gateway=gateway)
    ctx = ToolContext(
        actor=_actor("forecast:read"),
        correlation_id="corr-fc-1",
        model=model,
    )

    result = await registry.invoke(
        DEMAND_FORECAST_AGENT_NAME,
        ctx,
        {
            "task": "Dự báo nhu cầu 7 ngày cho SKU-FMCG-001 tại Kho Tổng Tân Bình.",
            "warehouse_id": str(WH_ID),
            "product_id": str(PROD_ID),
        },
    )
    assert isinstance(result, SubAgentResult)
    assert result.agent_name == DEMAND_FORECAST_AGENT_NAME
    assert result.inner_tools_called == ["get_sku_demand_forecast"]
    assert len(result.tool_outputs) == 1
    assert result.tool_outputs[0]["tool"] == "get_sku_demand_forecast"
    assert result.tool_outputs[0]["output"]["model_name"] == "Meta Prophet"
    assert result.llm_steps == 2
    assert result.input_tokens == 220
    assert result.output_tokens == 70
    assert result.total_tokens == 290
    assert "324.5" in result.summary
    # Ensure recursive sub-agent tools and sensitive tools are never bound inside the sub-agent.
    bound_names = {t.name for t in gateway.tools_history[0]}
    assert "get_sku_demand_forecast" in bound_names
    assert DEMAND_FORECAST_AGENT_NAME not in bound_names
    assert "confirm_order" not in bound_names


@pytest.mark.asyncio
async def test_route_optimizer_subagent_calls_list_and_propose_without_approve() -> None:
    registry = _make_registry()
    gateway = FakeModelGateway(
        responses=[
            _tool_resp("list_trips", {"search": "TRIP-2026-01"}, call_id="rt_1"),
            _tool_resp(
                "propose_trip_route",
                {"trip_id": str(TRIP_ID), "expected_trip_version": 2},
                call_id="rt_2",
            ),
            _text_resp(
                f"Đã tối ưu TRIP-2026-01: 18.45 km (tiết kiệm so với FIFO 26.8 km). "
                f"route_plan_id={PLAN_ID}, expected_version=2, plan_version=1."
            ),
        ]
    )
    model = ModelGatewayChatModel(gateway=gateway)
    ctx = ToolContext(
        actor=_actor("transport:trip:read", "transport:route:read", "transport:route:optimize", "transport:route:approve"),
        correlation_id="corr-rt-1",
        model=model,
    )

    result = await registry.invoke(
        ROUTE_OPTIMIZER_AGENT_NAME,
        ctx,
        {"task": "Tối ưu lộ trình cho chuyến TRIP-2026-01."},
    )
    assert isinstance(result, SubAgentResult)
    assert result.agent_name == ROUTE_OPTIMIZER_AGENT_NAME
    assert result.inner_tools_called == ["list_trips", "propose_trip_route"]
    assert result.llm_steps == 3
    assert result.total_tokens == 420
    assert "18.45" in result.summary
    # `approve_trip_route` MUST NEVER be exposed inside RouteOptimizerSubAgent (Confirmation Gate stays on Planner).
    bound_names = {t.name for t in gateway.tools_history[0]}
    assert "propose_trip_route" in bound_names
    assert "approve_trip_route" not in bound_names
    assert ROUTE_OPTIMIZER_AGENT_NAME not in bound_names


@pytest.mark.asyncio
async def test_route_optimizer_subagent_blocks_out_of_scope_approve_call() -> None:
    registry = _make_registry()
    gateway = FakeModelGateway(
        responses=[
            _tool_resp(
                "approve_trip_route",
                {
                    "trip_id": str(TRIP_ID),
                    "route_plan_id": str(PLAN_ID),
                    "expected_version": 2,
                    "plan_version": 1,
                    "input_hash": "b" * 64,
                },
                call_id="rt_bad",
            ),
            _text_resp("Không thể phê duyệt trực tiếp từ sub-agent; cần qua Confirmation Gate."),
        ]
    )
    model = ModelGatewayChatModel(gateway=gateway)
    ctx = ToolContext(
        actor=_actor("transport:route:read", "transport:route:approve"),
        correlation_id="corr-rt-block",
        model=model,
    )

    result = await RouteOptimizerSubAgent().run(
        registry, ctx, RouteOptimizerAgentIn(task="Phê duyệt chuyến xe này.")
    )
    assert "approve_trip_route" not in result.inner_tools_called
    assert "Confirmation Gate" in result.summary


@pytest.mark.asyncio
async def test_two_layer_rbac_enforcement_for_subagents() -> None:
    registry = _make_registry()
    model = ModelGatewayChatModel(gateway=FakeModelGateway.with_text("unused"))

    # Layer 1: actor without forecast:read is denied at registry level.
    no_fc_ctx = ToolContext(actor=_actor("inventory:stock:read"), correlation_id="c1", model=model)
    with pytest.raises(ToolPermissionError):
        await registry.invoke(
            DEMAND_FORECAST_AGENT_NAME, no_fc_ctx, {"task": "Dự báo nhu cầu"}
        )

    # Layer 2: actor with forecast:read (no forecast:run) does NOT receive trigger_demand_forecast.
    fc_read_tools = {
        t.name
        for t in scoped_tools_for_subagent(
            registry,
            _actor("forecast:read"),
            DemandForecastSubAgent().config.allowed_tools,
        )
    }
    assert "get_sku_demand_forecast" in fc_read_tools
    assert "check_stockout_risk" in fc_read_tools
    assert "trigger_demand_forecast" not in fc_read_tools

    # Layer 1: actor without transport:route:read is denied at registry level.
    no_rt_ctx = ToolContext(actor=_actor("transport:trip:read"), correlation_id="c2", model=model)
    with pytest.raises(ToolPermissionError):
        await registry.invoke(
            ROUTE_OPTIMIZER_AGENT_NAME, no_rt_ctx, {"task": "Tối ưu tuyến"}
        )

    # Layer 2: actor with transport:route:read (no optimize) cannot see propose_trip_route.
    rt_read_tools = {
        t.name
        for t in scoped_tools_for_subagent(
            registry,
            _actor("transport:route:read", "transport:trip:read"),
            RouteOptimizerSubAgent().config.allowed_tools,
        )
    }
    assert "get_route_plan_comparison" in rt_read_tools
    assert "list_trips" in rt_read_tools
    assert "propose_trip_route" not in rt_read_tools
    assert "approve_trip_route" not in rt_read_tools


@pytest.mark.asyncio
async def test_scheduled_mode_excludes_propose_trip_route_in_route_subagent() -> None:
    registry = _make_registry()
    owner = _actor("*", role="OWNER")
    sched_tools = {
        t.name
        for t in scoped_tools_for_subagent(
            registry,
            owner,
            RouteOptimizerSubAgent().config.allowed_tools,
            execution_mode="scheduled",
        )
    }
    assert "list_trips" in sched_tools
    assert "get_route_plan_comparison" in sched_tools
    assert "propose_trip_route" not in sched_tools
    assert "approve_trip_route" not in sched_tools


@pytest.mark.asyncio
async def test_subagent_step_limit_terminates_cleanly() -> None:
    registry = _make_registry()

    def loop_factory(_req: ModelRequest, _tools: Sequence[ToolDefinition]) -> ModelResponse:
        return _tool_resp("list_trips", {"search": "TRIP-2026-01"}, call_id="loop")

    gateway = FakeModelGateway(response_factory=loop_factory)
    model = ModelGatewayChatModel(gateway=gateway)
    ctx = ToolContext(
        actor=_actor("transport:trip:read", "transport:route:read"),
        correlation_id="corr-loop",
        model=model,
    )

    subagent = RouteOptimizerSubAgent(max_steps=2)
    result = await subagent.run(
        registry, ctx, RouteOptimizerAgentIn(task="Lặp tìm chuyến xe.")
    )
    assert len(result.inner_tools_called) == 2
    assert result.llm_steps == 3
    assert "giới hạn bước" in result.summary


@pytest.mark.asyncio
async def test_subagent_raises_clear_error_when_model_missing() -> None:
    registry = _make_registry()
    ctx = ToolContext(actor=_actor("forecast:read"), correlation_id="corr-nomodel", model=None)
    with pytest.raises(ToolError) as exc_info:
        await DemandForecastSubAgent().run(
            registry, ctx, DemandForecastAgentIn(task="Dự báo SKU-FMCG-001")
        )
    assert exc_info.value.code == "SUBAGENT_MODEL_UNAVAILABLE"


@pytest.mark.asyncio
async def test_planner_graph_injects_model_and_delegates_to_subagents() -> None:
    registry = _make_registry()
    responses = [
        # Step 1: Planner delegates to demand_forecast_agent
        _tool_resp(
            DEMAND_FORECAST_AGENT_NAME,
            {
                "task": "Dự báo 7 ngày SKU-FMCG-001",
                "warehouse_id": str(WH_ID),
                "product_id": str(PROD_ID),
            },
            call_id="plan_1",
        ),
        # Step 2: DemandForecastSubAgent calls get_sku_demand_forecast
        _tool_resp(
            "get_sku_demand_forecast",
            {"warehouse_id": str(WH_ID), "product_id": str(PROD_ID), "horizon_days": 7},
            call_id="sub_1",
        ),
        # Step 3: DemandForecastSubAgent summarizes result
        _text_resp("Meta Prophet dự báo 324.5 đơn vị trong 7 ngày tới, thiếu hụt 82 đơn vị."),
        # Step 4: Planner returns final answer to user
        _text_resp("Theo Demand Forecast Sub-Agent, SKU-FMCG-001 cần 324.5 đơn vị trong 7 ngày (thiếu 82)."),
    ]
    gateway = FakeModelGateway(responses=responses)
    model = ModelGatewayChatModel(gateway=gateway)
    graph = build_planner_graph(registry, InMemorySaver(), model=model)

    actor = _actor("forecast:read", role="OWNER")
    config = {
        "configurable": {
            "thread_id": str(uuid.uuid4()),
            "actor": actor,
            "tenant_id": actor.tenant_id,
            "user_id": actor.user_id,
            "correlation_id": "corr-e2e-sub",
        }
    }
    state = await graph.ainvoke(
        {"messages": [{"role": "user", "content": "Dự báo 7 ngày cho SKU-FMCG-001 giúp tôi."}]},
        config,
    )
    final_content = state["messages"][-1].content
    assert "324.5" in final_content
    assert gateway.call_count == 4


@pytest.mark.asyncio
async def test_agui_stream_isolates_subagent_events_and_completes_a2ui_surface() -> None:
    registry = _make_registry()
    gateway = FakeModelGateway(
        responses=[
            _tool_resp(
                DEMAND_FORECAST_AGENT_NAME,
                {
                    "task": "Dự báo SP-GAO-25K",
                    "warehouse_id": str(WH_ID),
                    "product_id": str(PROD_ID),
                },
                call_id="call_sub",
            ),
            _tool_resp(
                "get_sku_demand_forecast",
                {"warehouse_id": str(WH_ID), "product_id": str(PROD_ID), "horizon_days": 7},
                call_id="inner_1",
            ),
            _text_resp("INTERNAL_SUBAGENT_SUMMARY"),
            _tool_resp(
                "render_a2ui",
                {
                    "surfaceId": "s1",
                    "components": [{"id": "root", "component": "Text", "text": "Hi"}],
                },
                call_id="call_ui",
            ),
            _text_resp("Final answer: 324.5 units."),
        ]
    )
    runtime = build_agui_runtime(gateway, registry=registry)
    actor = _actor("*", role="OWNER")
    a2ui_events: list[BaseEvent] = []
    agent = runtime.agent.clone()
    agent.config = {
        "configurable": {
            "actor": actor,
            "tenant_id": actor.tenant_id,
            "user_id": actor.user_id,
            "role": actor.role,
            "correlation_id": "corr-agui-sub-a2ui",
            "execution_id": "exec-1",
            "run_id": "exec-1",
            "a2ui_catalog": {"catalogId": "basic", "components": {"Text": {"type": "object"}}},
            "a2ui_events": a2ui_events,
        }
    }
    inp = RunAgentInput(
        thread_id=str(uuid.uuid4()),
        run_id="exec-1",
        messages=[UserMessage(id="m1", content="SP-GAO-25K")],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )

    emitted: list[object] = []
    async for ev in agent.run(inp):
        if a2ui_events and getattr(ev, "type", None) == EventType.RUN_FINISHED:
            while a2ui_events:
                emitted.append(a2ui_events.pop(0))
        emitted.append(ev)
        if a2ui_events and getattr(ev, "type", None) != EventType.RUN_FINISHED:
            while a2ui_events:
                emitted.append(a2ui_events.pop(0))
    while a2ui_events:
        emitted.append(a2ui_events.pop(0))

    step_names = {
        getattr(ev, "step_name", None)
        for ev in emitted
        if getattr(ev, "type", None) in (EventType.STEP_STARTED, EventType.STEP_FINISHED)
    }
    assert "subagent_llm" not in step_names
    assert "subagent_tools" not in step_names

    tool_call_names = [
        getattr(ev, "tool_call_name", None)
        for ev in emitted
        if getattr(ev, "type", None) == EventType.TOOL_CALL_START
    ]
    assert tool_call_names == [DEMAND_FORECAST_AGENT_NAME, "render_a2ui"]

    combined_text = "".join(
        str(getattr(ev, "delta", ""))
        for ev in emitted
        if getattr(ev, "type", None) == EventType.TEXT_MESSAGE_CONTENT
    )
    assert "INTERNAL_SUBAGENT_SUMMARY" not in combined_text
    assert "Final answer: 324.5 units." in combined_text

    activity_idx = next(
        i
        for i, ev in enumerate(emitted)
        if getattr(ev, "type", None) == EventType.ACTIVITY_SNAPSHOT
        and getattr(ev, "message_id", None) == "a2ui-surface-call_ui"
        and bool((getattr(ev, "content", None) or {}).get("a2ui_operations"))
    )
    result_idx = next(
        i
        for i, ev in enumerate(emitted)
        if getattr(ev, "type", None) == EventType.TOOL_CALL_RESULT
        and getattr(ev, "tool_call_id", None) == "call_ui"
    )
    assert activity_idx < result_idx

    messages_snapshots = [
        ev for ev in emitted if getattr(ev, "type", None) == EventType.MESSAGES_SNAPSHOT
    ]
    assert len(messages_snapshots) == 1
    assert getattr(emitted[-1], "type", None) == EventType.RUN_FINISHED
