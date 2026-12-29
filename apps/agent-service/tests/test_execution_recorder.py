"""Tests for execution / tool-call recording."""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy.dialects import postgresql

from logix_agent.modules.executions.ids import to_uuid
from logix_agent.modules.executions.service import (
    EXECUTION_FAILED,
    EXECUTION_RUNNING,
    TOOL_AWAITING_CONFIRMATION,
    TOOL_SUCCEEDED,
    InMemoryExecutionRecorder,
)


async def _execution(recorder: InMemoryExecutionRecorder, run_id: str = "run-1") -> uuid.UUID:
    return await recorder.ensure_execution(
        tenant_id="tenant-1",
        user_id="user-1",
        execution_id=run_id,
        thread_id="thread-12345",
        correlation_id="corr-1",
        prompt_policy_version="v1",
    )


async def _tool_call(recorder: InMemoryExecutionRecorder, run_id: str = "run-1") -> uuid.UUID:
    return await recorder.start_tool_call(
        tenant_id="tenant-1",
        execution_id=run_id,
        tool_name="confirm_order",
        tool_version="1",
        required_permission=None,
        risk_level="write",
        input_data={"order_id": uuid.uuid4()},  # not JSON-native on purpose
        target_service="order",
        status=TOOL_AWAITING_CONFIRMATION,
    )


def test_to_uuid_is_stable_for_non_uuid_strings():
    assert to_uuid("run-1") == to_uuid("run-1")
    assert to_uuid("run-1") != to_uuid("run-2")
    real = uuid.uuid4()
    assert to_uuid(str(real)) == real


async def test_ensure_execution_is_idempotent():
    recorder = InMemoryExecutionRecorder()
    first = await _execution(recorder)
    second = await _execution(recorder)
    assert first == second == to_uuid("run-1")
    assert len(recorder.executions) == 1


async def test_tool_calls_get_increasing_sequence_per_execution():
    recorder = InMemoryExecutionRecorder()
    await _execution(recorder, "run-1")
    await _execution(recorder, "run-2")
    a = await _tool_call(recorder, "run-1")
    b = await _tool_call(recorder, "run-1")
    c = await _tool_call(recorder, "run-2")
    sequences = {row.id: row.sequence for row in recorder.tool_calls.values()}
    assert (sequences[a], sequences[b], sequences[c]) == (1, 2, 1)


async def test_tool_call_requires_existing_execution():
    recorder = InMemoryExecutionRecorder()
    with pytest.raises(LookupError):
        await _tool_call(recorder)


async def test_tool_call_input_is_json_safe_and_outcome_recorded():
    recorder = InMemoryExecutionRecorder()
    await _execution(recorder)
    call_id = await _tool_call(recorder)
    row = recorder.tool_calls[(to_uuid("tenant-1"), call_id)]
    assert isinstance(row.input_data["order_id"], str)

    await recorder.finish_tool_call("tenant-1", call_id, TOOL_SUCCEEDED, latency_ms=12)
    assert row.status == TOOL_SUCCEEDED
    assert row.latency_ms == 12


async def test_terminal_status_sets_finished_at():
    recorder = InMemoryExecutionRecorder()
    await _execution(recorder)
    row = recorder.executions[(to_uuid("tenant-1"), to_uuid("run-1"))]
    assert row.status == EXECUTION_RUNNING and row.finished_at is None

    await recorder.set_execution_status("tenant-1", "run-1", EXECUTION_FAILED, error_code="X")
    assert row.status == EXECUTION_FAILED
    assert row.finished_at is not None


def test_sql_insert_is_conflict_safe_on_postgres():
    from sqlalchemy.dialects.postgresql import insert as pg_insert

    from logix_agent.modules.executions.models import AgentExecution

    stmt = (
        pg_insert(AgentExecution)
        .values(
            id=uuid.uuid4(),
            tenant_id=uuid.uuid4(),
            user_id=uuid.uuid4(),
            thread_id="thread-12345",
            agent_type="planner",
            status="RUNNING",
            prompt_policy_version="v1",
            correlation_id=uuid.uuid4(),
        )
        .on_conflict_do_nothing(index_elements=["id"])
    )
    sql = str(stmt.compile(dialect=postgresql.dialect()))
    assert "INSERT INTO agent.agent_executions" in sql
    assert "ON CONFLICT (id) DO NOTHING" in sql


async def test_record_model_call_increments_sequence_and_skips_missing_execution():
    recorder = InMemoryExecutionRecorder()
    missing = await recorder.record_model_call(
        tenant_id="tenant-1",
        execution_id="run-missing",
        model_profile="planner-default",
        gateway_backend="gemini_sdk",
        provider="gemini",
        model="gemini-2.5-flash",
        prompt_policy_version="v1",
        status="SUCCEEDED",
        input_tokens=100,
        output_tokens=20,
    )
    assert missing is None

    await _execution(recorder, "run-1")
    first_id = await recorder.record_model_call(
        tenant_id="tenant-1",
        execution_id="run-1",
        model_profile="planner-default",
        gateway_backend="gemini_sdk",
        provider="gemini",
        model="gemini-2.5-flash",
        prompt_policy_version="v1",
        status="SUCCEEDED",
        input_tokens=120,
        output_tokens=30,
        latency_ms=450,
    )
    second_id = await recorder.record_model_call(
        tenant_id="tenant-1",
        execution_id="run-1",
        model_profile="planner-default",
        gateway_backend="gemini_sdk",
        provider="gemini",
        model="gemini-2.5-flash",
        prompt_policy_version="v1",
        status="SUCCEEDED",
        input_tokens=200,
        output_tokens=50,
        latency_ms=610,
    )
    assert first_id is not None and second_id is not None
    tenant = to_uuid("tenant-1")
    first = recorder.model_calls[(tenant, first_id)]
    second = recorder.model_calls[(tenant, second_id)]
    assert (first.sequence, second.sequence) == (1, 2)
    assert (first.input_tokens, first.output_tokens, first.latency_ms) == (120, 30, 450)
    assert (second.input_tokens, second.output_tokens, second.latency_ms) == (200, 50, 610)
    assert first.provider == "gemini"
    assert first.model == "gemini-2.5-flash"


async def test_model_gateway_chat_model_records_tokens_on_ainvoke_and_astream():
    from langchain_core.messages import HumanMessage

    from logix_agent.modules.ai.contracts import (
        FinishReason,
        ModelResponse,
        ModelStreamChunk,
        ModelUsage,
    )
    from logix_agent.modules.ai.langchain_adapter import ModelGatewayChatModel

    class _StubGateway:
        async def generate(self, request, *, tools=()):  # noqa: ARG002
            return ModelResponse(
                provider="gemini",
                model="gemini-2.5-flash",
                model_profile=request.model_profile,
                gateway_backend="gemini_sdk",
                content="hello",
                finish_reason=FinishReason.STOP,
                usage=ModelUsage(input_tokens=150, output_tokens=40, total_tokens=190),
                latency_ms=320,
            )

        async def stream(self, request, *, tools=()):  # noqa: ARG002
            yield ModelStreamChunk(
                provider="gemini",
                model="gemini-2.5-flash",
                model_profile=request.model_profile,
                gateway_backend="gemini_sdk",
                content_delta="hi ",
            )
            yield ModelStreamChunk(
                provider="gemini",
                model="gemini-2.5-flash",
                model_profile=request.model_profile,
                gateway_backend="gemini_sdk",
                content_delta="",
                finish_reason=FinishReason.STOP,
                usage=ModelUsage(input_tokens=210, output_tokens=55, total_tokens=265),
                latency_ms=410,
            )

    recorder = InMemoryExecutionRecorder()
    await _execution(recorder, "run-tokens")
    model = ModelGatewayChatModel(
        gateway=_StubGateway(),
        system_policy_version="v1",
        execution_recorder=recorder,
    )

    await model.ainvoke(
        [HumanMessage(content="hi")],
        tenant_id="tenant-1",
        correlation_id="corr-1",
        execution_id="run-tokens",
    )
    chunks = [
        chunk
        async for chunk in model.astream(
            [HumanMessage(content="hi again")],
            tenant_id="tenant-1",
            correlation_id="corr-1",
            execution_id="run-tokens",
        )
    ]
    assert chunks

    calls = sorted(recorder.model_calls.values(), key=lambda c: c.sequence)
    assert len(calls) == 2
    assert (calls[0].input_tokens, calls[0].output_tokens, calls[0].latency_ms) == (150, 40, 320)
    assert (calls[1].input_tokens, calls[1].output_tokens, calls[1].latency_ms) == (210, 55, 410)
    assert calls[0].gateway_backend == "gemini_sdk"
    assert calls[1].gateway_backend == "gemini_sdk"

