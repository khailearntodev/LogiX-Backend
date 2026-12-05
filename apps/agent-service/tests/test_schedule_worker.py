"""Tests for IdentityDelegationClient, AgentSchedulerWorker, and claim-lease execution."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import httpx
import jwt
import pytest
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, ToolCall
from langgraph.checkpoint.memory import InMemorySaver
from pydantic import Field

from logix_agent.config import AgentSettings
from logix_agent.modules.auth import Actor
from logix_agent.modules.conversations.service import InMemoryThreadStore
from logix_agent.modules.executions.service import InMemoryExecutionRecorder
from logix_agent.modules.planner.graph import build_planner_graph
from logix_agent.modules.registry import RiskLevel, ToolContext, ToolRegistry, ToolSpec
from logix_agent.modules.schedules.delegation import (
    INTERNAL_SERVICE_TOKEN_HEADER,
    DelegatedAccessRevokedError,
    IdentityDelegationClient,
)
from logix_agent.modules.schedules.service import CreateScheduleCommand, InMemoryScheduleStore
from logix_agent.modules.schedules.worker import AgentSchedulerWorker

INTERNAL_SECRET = "internal-test-secret-at-least-32-chars!"


class _RecordingToolModel(GenericFakeChatModel):
    bound_tool_names: list[list[str]] = Field(default_factory=list)

    def __init__(self, responses: list[AIMessage]) -> None:
        super().__init__(messages=iter(responses))

    def bind_tools(self, tools, **kwargs):  # type: ignore[no-untyped-def]
        self.bound_tool_names.append([t.name for t in tools])
        return self


class _FakeDelegationProvider:
    def __init__(self, *, actor: Actor | None = None, exc: Exception | None = None) -> None:
        self._actor = actor
        self._exc = exc

    async def get_actor(
        self, tenant_id: UUID, user_id: UUID, *, correlation_id: str
    ) -> Actor:
        del tenant_id, user_id, correlation_id
        if self._exc is not None:
            raise self._exc
        assert self._actor is not None
        return self._actor


async def test_identity_delegation_client_signs_internal_jwt_and_maps_errors() -> None:
    seen_tokens: list[dict[str, object]] = []
    tenant_id = uuid4()
    user_id = uuid4()

    def handler(request: httpx.Request) -> httpx.Response:
        token = request.headers.get(INTERNAL_SERVICE_TOKEN_HEADER)
        assert token is not None
        decoded = jwt.decode(
            token,
            INTERNAL_SECRET,
            algorithms=["HS256"],
            audience="identity-service",
            issuer="agent-service",
        )
        seen_tokens.append(decoded)
        if request.url.path.endswith("/token") and len(seen_tokens) == 1:
            return httpx.Response(
                200,
                json={
                    "accessToken": "short-lived-jwt",
                    "expiresInSeconds": 120,
                    "userId": str(user_id),
                    "tenantId": str(tenant_id),
                    "role": "ADMIN",
                    "isSuperAdmin": False,
                    "permissions": ["order:sales-order:read", "inventory:stock:read"],
                },
            )
        return httpx.Response(403, json={"message": "Forbidden"})

    client = IdentityDelegationClient(
        identity_service_url="http://identity.test",
        internal_secret=INTERNAL_SECRET,
        transport=httpx.MockTransport(handler),
    )
    try:
        actor = await client.get_actor(tenant_id, user_id, correlation_id="corr-1")
        assert actor.user_id == str(user_id)
        assert actor.tenant_id == str(tenant_id)
        assert actor.role == "ADMIN"
        assert actor.access_token == "short-lived-jwt"
        assert actor.permissions == frozenset({"order:sales-order:read", "inventory:stock:read"})
        assert seen_tokens[0]["typ"] == "internal-service"
        assert seen_tokens[0]["tenantId"] == str(tenant_id)

        with pytest.raises(DelegatedAccessRevokedError):
            await client.get_actor(tenant_id, user_id, correlation_id="corr-2")
    finally:
        await client.aclose()


async def test_claim_due_schedules_respects_lease_and_prevents_double_claim() -> None:
    store = InMemoryScheduleStore(settings=AgentSettings(environment="development"))
    past = datetime.now(UTC) - timedelta(minutes=2)
    rec = await store.create(
        CreateScheduleCommand(
            tenant_id=uuid4(),
            user_id=uuid4(),
            name="Due job",
            task_mode="REMINDER",
            prompt="Ping",
            schedule_type="ONCE",
            run_at=past + timedelta(minutes=5),
        ),
        now_utc=past,
    )
    due_at = rec.next_run_at
    assert due_at is not None

    first = await store.claim_due_schedules("worker-1", now_utc=due_at + timedelta(seconds=1))
    assert len(first) == 1
    second = await store.claim_due_schedules("worker-2", now_utc=due_at + timedelta(seconds=2))
    assert second == []


async def test_worker_executes_reminder_once_and_cron_without_llm() -> None:
    store = InMemoryScheduleStore(settings=AgentSettings(environment="development"))
    thread_store = InMemoryThreadStore()
    recorder = InMemoryExecutionRecorder()
    t0 = datetime.now(UTC) - timedelta(minutes=10)
    tenant_id = uuid4()
    user_id = uuid4()

    once_rec = await store.create(
        CreateScheduleCommand(
            tenant_id=tenant_id,
            user_id=user_id,
            name="Nhắc họp kho",
            task_mode="REMINDER",
            prompt="Kiểm tra biên bản kiểm kho",
            schedule_type="ONCE",
            delay_seconds=60,
        ),
        now_utc=t0,
    )
    cron_rec = await store.create(
        CreateScheduleCommand(
            tenant_id=tenant_id,
            user_id=user_id,
            name="Nhắc định kỳ",
            task_mode="REMINDER",
            prompt="Cập nhật tồn đầu ca",
            schedule_type="CRON",
            cron_expression="*/5 * * * *",
        ),
        now_utc=t0,
    )

    # Graph should never be called for REMINDER
    model = _RecordingToolModel([])
    graph = build_planner_graph(ToolRegistry(), InMemorySaver(), model=model)
    worker = AgentSchedulerWorker(
        schedule_store=store,
        graph=graph,
        thread_store=thread_store,
        execution_recorder=recorder,
        delegation_provider=None,
    )

    processed = await worker.process_once()
    assert processed == 2
    assert model.bound_tool_names == []

    updated_once = await store.get(tenant_id, user_id, once_rec.id)
    assert updated_once is not None
    assert updated_once.status == "COMPLETED"
    assert updated_once.run_count == 1
    assert updated_once.next_run_at is None

    updated_cron = await store.get(tenant_id, user_id, cron_rec.id)
    assert updated_cron is not None
    assert updated_cron.status == "ACTIVE"
    assert updated_cron.run_count == 1
    assert updated_cron.next_run_at is not None and updated_cron.next_run_at > datetime.now(UTC)

    runs = await store.list_runs(tenant_id, user_id, once_rec.id)
    assert len(runs) == 1 and runs[0].status == "SUCCEEDED"

    actor = Actor(user_id=str(user_id), tenant_id=str(tenant_id))
    assert once_rec.dedicated_thread_id is not None
    msgs = await thread_store.list_messages(once_rec.dedicated_thread_id, actor)
    assert len(msgs) == 1
    assert "Nhắc họp kho" in msgs[0].content


async def test_worker_executes_agent_prompt_in_scheduled_read_only_mode() -> None:
    from pydantic import BaseModel

    class EmptyIn(BaseModel):
        pass

    class ReadOut(BaseModel):
        low_stock_skus: int

    async def handle_read(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert ctx.execution_mode == "scheduled"
        return ReadOut(low_stock_skus=3)

    async def handle_write(ctx: ToolContext, args: BaseModel) -> BaseModel:
        raise AssertionError("Sensitive write tool must never run in scheduled mode")

    registry = ToolRegistry()
    registry.register(
        ToolSpec(
            name="read_low_stock",
            description="Read low stock summary",
            input_model=EmptyIn,
            output_model=ReadOut,
            handler=handle_read,
            required_permission="inventory:stock:read",
            risk_level=RiskLevel.READ,
            scheduled_allowed=True,
        )
    )
    registry.register(
        ToolSpec(
            name="dangerous_write",
            description="Mutate business data",
            input_model=EmptyIn,
            output_model=ReadOut,
            handler=handle_write,
            required_permission=None,
            risk_level=RiskLevel.WRITE,
            scheduled_allowed=False,
        )
    )

    store = InMemoryScheduleStore(settings=AgentSettings(environment="development"))
    thread_store = InMemoryThreadStore()
    recorder = InMemoryExecutionRecorder()
    t0 = datetime.now(UTC) - timedelta(minutes=10)
    tenant_id = uuid4()
    user_id = uuid4()

    rec = await store.create(
        CreateScheduleCommand(
            tenant_id=tenant_id,
            user_id=user_id,
            name="Kiểm tra tồn kho",
            task_mode="AGENT_PROMPT",
            prompt="Kiểm tra các SKU sắp hết hàng",
            schedule_type="ONCE",
            delay_seconds=60,
        ),
        now_utc=t0,
    )

    model = _RecordingToolModel(
        [
            AIMessage(
                content="",
                tool_calls=[ToolCall(name="read_low_stock", args={}, id="tc_1")],
            ),
            AIMessage(content="Hiện có 3 SKU sắp hết hàng cần nhập thêm."),
        ]
    )
    graph = build_planner_graph(
        registry, InMemorySaver(), model=model, execution_recorder=recorder
    )
    delegated_actor = Actor(
        user_id=str(user_id),
        tenant_id=str(tenant_id),
        role="ADMIN",
        permissions=frozenset({"inventory:stock:read"}),
        access_token="short-jwt",
    )
    worker = AgentSchedulerWorker(
        schedule_store=store,
        graph=graph,
        thread_store=thread_store,
        execution_recorder=recorder,
        delegation_provider=_FakeDelegationProvider(actor=delegated_actor),
    )

    processed = await worker.process_once()
    assert processed == 1
    assert model.bound_tool_names[0] == ["read_low_stock"]

    runs = await store.list_runs(tenant_id, user_id, rec.id)
    assert len(runs) == 1
    assert runs[0].status == "SUCCEEDED"
    assert runs[0].output_summary == "Hiện có 3 SKU sắp hết hàng cần nhập thêm."
    assert runs[0].execution_id is not None

    assert rec.dedicated_thread_id is not None
    msgs = await thread_store.list_messages(rec.dedicated_thread_id, delegated_actor)
    assert [m.role for m in msgs] == ["USER", "ASSISTANT"]
    assert msgs[1].content == "Hiện có 3 SKU sắp hết hàng cần nhập thêm."


async def test_worker_disables_schedule_when_access_revoked_and_handles_timeout() -> None:
    store = InMemoryScheduleStore(settings=AgentSettings(environment="development"))
    thread_store = InMemoryThreadStore()
    recorder = InMemoryExecutionRecorder()
    t0 = datetime.now(UTC) - timedelta(minutes=10)
    tenant_id = uuid4()
    user_id = uuid4()

    revoked_rec = await store.create(
        CreateScheduleCommand(
            tenant_id=tenant_id,
            user_id=user_id,
            name="Revoked job",
            task_mode="AGENT_PROMPT",
            prompt="Check orders",
            schedule_type="CRON",
            cron_expression="*/5 * * * *",
        ),
        now_utc=t0,
    )

    graph = build_planner_graph(
        ToolRegistry(), InMemorySaver(), model=_RecordingToolModel([])
    )
    worker = AgentSchedulerWorker(
        schedule_store=store,
        graph=graph,
        thread_store=thread_store,
        execution_recorder=recorder,
        delegation_provider=_FakeDelegationProvider(
            exc=DelegatedAccessRevokedError("User inactive")
        ),
    )
    assert await worker.process_once() == 1

    updated = await store.get(tenant_id, user_id, revoked_rec.id)
    assert updated is not None
    assert updated.status == "DISABLED"
    assert updated.last_error_code == "USER_ACCESS_REVOKED"
    assert updated.next_run_at is None

    # Timeout case
    class _SlowGraph:
        async def ainvoke(self, *_args, **_kwargs):
            await asyncio.sleep(0.2)
            return {}

    timeout_rec = await store.create(
        CreateScheduleCommand(
            tenant_id=tenant_id,
            user_id=user_id,
            name="Slow job",
            task_mode="AGENT_PROMPT",
            prompt="Check slow",
            schedule_type="ONCE",
            delay_seconds=60,
        ),
        now_utc=t0,
    )
    slow_worker = AgentSchedulerWorker(
        schedule_store=store,
        graph=_SlowGraph(),  # type: ignore[arg-type]
        thread_store=thread_store,
        execution_recorder=recorder,
        delegation_provider=_FakeDelegationProvider(
            actor=Actor(user_id=str(user_id), tenant_id=str(tenant_id), access_token="tok")
        ),
        run_timeout_seconds=1,
    )
    # Force short timeout for fast unit test
    slow_worker._run_timeout_seconds = 0.05  # type: ignore[assignment]
    assert await slow_worker.process_once() == 1
    timeout_runs = await store.list_runs(tenant_id, user_id, timeout_rec.id)
    assert timeout_runs[0].status == "TIMED_OUT"
    assert timeout_runs[0].error_code == "RUN_TIMEOUT"
