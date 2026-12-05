"""Tests for schedule tools, LangGraph confirmation flow, scheduled-mode blocking, and Gemini schemas."""

from __future__ import annotations

import uuid
from datetime import datetime

from google.genai import types as genai_types
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolCall
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command
from pydantic import Field

from logix_agent.config import AgentSettings
from logix_agent.modules.ai.adapters.gemini_gateway import _clean_schema_for_gemini
from logix_agent.modules.auth import Actor
from logix_agent.modules.confirmations.service import (
    ConfirmationService,
    InMemoryConfirmationStore,
)
from logix_agent.modules.executions.service import InMemoryExecutionRecorder
from logix_agent.modules.planner.graph import build_planner_graph
from logix_agent.modules.planner.prompts import (
    PLANNER_SYSTEM_PROMPT_V1,
    build_planner_system_prompt,
)
from logix_agent.modules.schedules.service import CreateScheduleCommand, InMemoryScheduleStore
from logix_agent.modules.tools.catalog import build_tool_registry
from logix_agent.modules.tools.http_client import ServiceClient


class _RecordingToolModel(GenericFakeChatModel):
    recorded_inputs: list[list[object]] = Field(default_factory=list)

    def __init__(self, responses: list[AIMessage]) -> None:
        super().__init__(messages=iter(responses))

    def bind_tools(self, tools, **kwargs):  # type: ignore[no-untyped-def]
        return self

    async def ainvoke(self, messages, config=None, **kwargs):  # type: ignore[no-untyped-def]
        self.recorded_inputs.append(list(messages))
        return await super().ainvoke(messages, config=config, **kwargs)


def _config(
    thread_id: str,
    *,
    tenant_id: str = "tenant-1",
    user_id: str = "user-1",
    execution_mode: str = "interactive",
    permissions: tuple[str, ...] = ("agent:schedule:read", "agent:schedule:manage"),
) -> dict[str, object]:
    actor = Actor(
        user_id=user_id,
        tenant_id=tenant_id,
        role="MEMBER",
        permissions=frozenset(permissions),
        access_token="tok",
    )
    return {
        "configurable": {
            "thread_id": thread_id,
            "tenant_id": tenant_id,
            "user_id": user_id,
            "role": "MEMBER",
            "permissions": list(permissions),
            "access_token": "tok",
            "actor": actor,
            "correlation_id": f"corr-{uuid.uuid4().hex[:8]}",
            "execution_id": str(uuid.uuid4()),
            "execution_mode": execution_mode,
        }
    }


def _build_graph(
    responses: list[AIMessage],
    schedule_store: InMemoryScheduleStore,
    confirmation_service: ConfirmationService | None = None,
):
    model = _RecordingToolModel(responses)
    client = ServiceClient(base_urls={}, backoff_seconds=0)
    registry = build_tool_registry(client, schedule_store=schedule_store)
    conf_svc = confirmation_service or ConfirmationService(InMemoryConfirmationStore())
    graph = build_planner_graph(
        registry,
        InMemorySaver(),
        model=model,
        confirmation_service=conf_svc,
        execution_recorder=InMemoryExecutionRecorder(),
    )
    return graph, model


async def test_create_schedule_hitl_preview_and_repeated_identical_approvals() -> None:
    schedule_store = InMemoryScheduleStore(
        settings=AgentSettings(environment="development")
    )
    conf_svc = ConfirmationService(InMemoryConfirmationStore())

    args = {
        "name": "Kiểm tra tồn kho hằng ngày",
        "task_mode": "AGENT_PROMPT",
        "prompt": "Kiểm tra các SKU sắp hết hàng ở kho HCM",
        "schedule_type": "CRON",
        "cron_expression": "0 8 * * *",
        "timezone": "Asia/Ho_Chi_Minh",
    }

    for idx in range(2):
        graph, _ = _build_graph(
            [
                AIMessage(
                    content="",
                    tool_calls=[ToolCall(name="create_schedule", args=args, id=f"call_{idx}")],
                ),
                AIMessage(content=f"Đã tạo lịch #{idx + 1} thành công."),
            ],
            schedule_store,
            conf_svc,
        )
        cfg = _config(f"sched-hitl-{idx}-{uuid.uuid4().hex[:6]}")
        interrupted = await graph.ainvoke(
            {"messages": [HumanMessage(content="Đặt lịch 8h sáng mỗi ngày kiểm tra kho")]},
            config=cfg,
        )
        assert "__interrupt__" in interrupted
        interrupt_payload = interrupted["__interrupt__"][0].value
        assert interrupt_payload["action"] == "create_schedule"
        assert len(interrupt_payload["preview"]["ui"]["table"]["rows"]) == 3

        resumed = await graph.ainvoke(
            Command(resume={"approved": True, "decision": "APPROVE"}),
            config=cfg,
        )
        assert "__interrupt__" not in resumed
        assert f"Đã tạo lịch #{idx + 1} thành công." in resumed["messages"][-1].content

    schedules = await schedule_store.list_for_user("tenant-1", "user-1")
    assert len(schedules) == 2


async def test_create_schedule_once_pins_previewed_run_at() -> None:
    schedule_store = InMemoryScheduleStore(settings=AgentSettings(environment="development"))
    graph, _ = _build_graph(
        [
            AIMessage(
                content="",
                tool_calls=[
                    ToolCall(
                        name="create_schedule",
                        args={
                            "name": "Nhắc kiểm tra đơn",
                            "task_mode": "REMINDER",
                            "prompt": "Kiểm tra đơn chưa duyệt",
                            "schedule_type": "ONCE",
                            "delay_seconds": 300,
                        },
                        id="call_once",
                    )
                ],
            ),
            AIMessage(content="Đã đặt nhắc việc."),
        ],
        schedule_store,
    )
    cfg = _config(f"sched-once-{uuid.uuid4().hex[:6]}")
    interrupted = await graph.ainvoke(
        {"messages": [HumanMessage(content="Nhắc tôi sau 5 phút")]},
        config=cfg,
    )
    preview_iso = interrupted["__interrupt__"][0].value["preview"]["nextRuns"][0]

    await graph.ainvoke(Command(resume={"approved": True}), config=cfg)
    schedules = await schedule_store.list_for_user("tenant-1", "user-1")
    assert len(schedules) == 1
    assert schedules[0].run_at is not None
    assert schedules[0].run_at == datetime.fromisoformat(preview_iso).astimezone(
        schedules[0].run_at.tzinfo
    )


async def test_cancel_schedule_hitl_approve_reject_and_version_conflict() -> None:
    schedule_store = InMemoryScheduleStore(settings=AgentSettings(environment="development"))
    rec = await schedule_store.create(
        CreateScheduleCommand(
            tenant_id="tenant-1",
            user_id="user-1",
            name="Lịch cần hủy",
            task_mode="REMINDER",
            prompt="Ping",
            schedule_type="ONCE",
            delay_seconds=600,
        )
    )

    graph_reject, _ = _build_graph(
        [
            AIMessage(
                content="",
                tool_calls=[
                    ToolCall(
                        name="cancel_schedule",
                        args={"schedule_id": str(rec.id)},
                        id="call_rej",
                    )
                ],
            ),
            AIMessage(content="Đã giữ nguyên lịch."),
        ],
        schedule_store,
    )
    cfg_rej = _config(f"sched-rej-{uuid.uuid4().hex[:6]}")
    interrupted = await graph_reject.ainvoke(
        {"messages": [HumanMessage(content="Hủy lịch")]}, config=cfg_rej
    )
    assert interrupted["__interrupt__"][0].value["action"] == "cancel_schedule"
    await graph_reject.ainvoke(Command(resume={"approved": False}), config=cfg_rej)
    assert (await schedule_store.get("tenant-1", "user-1", rec.id)).status == "ACTIVE"  # type: ignore[union-attr]

    graph_conflict, _ = _build_graph(
        [
            AIMessage(
                content="",
                tool_calls=[
                    ToolCall(
                        name="cancel_schedule",
                        args={"schedule_id": str(rec.id)},
                        id="call_conf",
                    )
                ],
            ),
            AIMessage(content="Phiên bản không khớp."),
        ],
        schedule_store,
    )
    cfg_conf = _config(f"sched-conf-{uuid.uuid4().hex[:6]}")
    await graph_conflict.ainvoke(
        {"messages": [HumanMessage(content="Hủy lịch")]}, config=cfg_conf
    )
    await schedule_store.pause("tenant-1", "user-1", rec.id)
    res_conf = await graph_conflict.ainvoke(
        Command(resume={"approved": True}), config=cfg_conf
    )
    assert "__interrupt__" not in res_conf
    assert (await schedule_store.get("tenant-1", "user-1", rec.id)).status == "PAUSED"  # type: ignore[union-attr]

    graph_ok, _ = _build_graph(
        [
            AIMessage(
                content="",
                tool_calls=[
                    ToolCall(
                        name="cancel_schedule",
                        args={"schedule_id": str(rec.id)},
                        id="call_ok",
                    )
                ],
            ),
            AIMessage(content="Đã hủy lịch."),
        ],
        schedule_store,
    )
    cfg_ok = _config(f"sched-ok-{uuid.uuid4().hex[:6]}")
    await graph_ok.ainvoke({"messages": [HumanMessage(content="Hủy lịch")]}, config=cfg_ok)
    await graph_ok.ainvoke(Command(resume={"approved": True}), config=cfg_ok)
    assert (await schedule_store.get("tenant-1", "user-1", rec.id)).status == "CANCELED"  # type: ignore[union-attr]


async def test_scheduled_execution_mode_blocks_create_schedule_without_interrupt() -> None:
    schedule_store = InMemoryScheduleStore(settings=AgentSettings(environment="development"))
    graph, _ = _build_graph(
        [
            AIMessage(
                content="",
                tool_calls=[
                    ToolCall(
                        name="create_schedule",
                        args={
                            "name": "Self-spawned",
                            "task_mode": "REMINDER",
                            "prompt": "Loop",
                            "schedule_type": "ONCE",
                            "delay_seconds": 300,
                        },
                        id="call_blocked",
                    )
                ],
            ),
            AIMessage(content="Không thể đặt lịch trong phiên tự động."),
        ],
        schedule_store,
    )
    cfg = _config(f"sched-bg-{uuid.uuid4().hex[:6]}", execution_mode="scheduled")
    res = await graph.ainvoke(
        {"messages": [HumanMessage(content="Chạy định kỳ")]},
        config=cfg,
    )
    assert "__interrupt__" not in res
    assert await schedule_store.list_for_user("tenant-1", "user-1") == []


async def test_runtime_time_context_injected_without_altering_base_prompt() -> None:
    assert build_planner_system_prompt("v1", tenant_instructions=None) == PLANNER_SYSTEM_PROMPT_V1

    schedule_store = InMemoryScheduleStore(settings=AgentSettings(environment="development"))
    graph, model = _build_graph([AIMessage(content="Xin chào")], schedule_store)
    cfg = _config(f"sched-clock-{uuid.uuid4().hex[:6]}")
    await graph.ainvoke({"messages": [HumanMessage(content="Mấy giờ rồi?")]}, config=cfg)

    sys_content = str(model.recorded_inputs[0][0].content)
    assert "[RUNTIME TIME CONTEXT]" in sys_content
    assert "Current UTC time:" in sys_content
    assert "Current local time (Asia/Ho_Chi_Minh):" in sys_content
    assert "[/RUNTIME TIME CONTEXT]" in sys_content


def test_schedule_tool_schemas_compatible_with_gemini_function_declaration() -> None:
    client = ServiceClient(base_urls={}, backoff_seconds=0)
    registry = build_tool_registry(client, schedule_store=InMemoryScheduleStore())
    for name in (
        "create_schedule",
        "list_my_schedules",
        "get_schedule_runs",
        "pause_schedule",
        "resume_schedule",
        "cancel_schedule",
    ):
        spec = registry.get(name)
        cleaned = _clean_schema_for_gemini(spec.input_model.model_json_schema())
        decl = genai_types.FunctionDeclaration(
            name=spec.name,
            description=spec.description,
            parameters=genai_types.Schema.model_validate(cleaned),
        )
        assert decl.name == name
