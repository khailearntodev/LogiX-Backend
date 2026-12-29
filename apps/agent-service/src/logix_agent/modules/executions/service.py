"""Recording of agent executions and tool calls.

``confirmation_requests`` references ``agent_executions`` and ``tool_calls`` by
foreign key, so a real row must exist in both before a confirmation is created.
The recorder is the single place that creates and finishes those rows.

Two implementations share one protocol, mirroring ``ConfirmationStore``:
``InMemoryExecutionRecorder`` (development / tests) and
``SqlAlchemyExecutionRecorder`` (PostgreSQL).
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any, Protocol
from uuid import UUID, uuid4

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from logix_agent.modules.executions.ids import to_uuid
from logix_agent.modules.executions.models import AgentExecution, AgentModelCall
from logix_agent.modules.messaging.models import OutboxEvent
from logix_agent.modules.messaging.redactor import redact_audit_value
from logix_agent.modules.tools.models import ToolCall

AGENT_TYPE_PLANNER = "planner"

EXECUTION_RUNNING = "RUNNING"
EXECUTION_WAITING_CONFIRMATION = "WAITING_CONFIRMATION"
EXECUTION_SUCCEEDED = "SUCCEEDED"
EXECUTION_FAILED = "FAILED"
_TERMINAL_EXECUTION_STATUSES = frozenset({"SUCCEEDED", "FAILED", "CANCELED", "TIMED_OUT"})

TOOL_AWAITING_CONFIRMATION = "AWAITING_CONFIRMATION"
TOOL_SUCCEEDED = "SUCCEEDED"
TOOL_FAILED = "FAILED"
TOOL_REJECTED = "REJECTED"
TOOL_STALE = "STALE"

MODEL_CALL_SUCCEEDED = "SUCCEEDED"
MODEL_CALL_FAILED = "FAILED"

EVENT_AGENT_TOOL_CALLED = "AgentToolCalled"
EVENT_AGENT_EXECUTION_COMPLETED = "AgentExecutionCompleted"

# ``tool_calls.required_permission`` is NOT NULL; this marks "authenticated user only".
NO_PERMISSION = "authenticated"


def _now() -> datetime:
    return datetime.now(UTC)


def _json_safe(data: dict[str, Any]) -> dict[str, Any]:
    """Round-trip through JSON after redacting sensitive fields/tokens."""
    redacted = redact_audit_value(data)
    return json.loads(json.dumps(redacted, default=str))


def _tool_status_to_outcome(status: str) -> str:
    if status == TOOL_SUCCEEDED:
        return "SUCCESS"
    if status == TOOL_REJECTED:
        return "DENIED"
    return "FAILED"


def _execution_status_to_outcome(status: str) -> str:
    if status == EXECUTION_SUCCEEDED:
        return "SUCCESS"
    return "FAILED"


class ExecutionRecorder(Protocol):
    async def ensure_execution(
        self,
        *,
        tenant_id: str | UUID,
        user_id: str | UUID,
        execution_id: str | UUID,
        thread_id: str,
        correlation_id: str,
        prompt_policy_version: str,
        agent_type: str = AGENT_TYPE_PLANNER,
        conversation_id: UUID | None = None,
        provider: str | None = None,
        model: str | None = None,
        model_version: str | None = None,
    ) -> UUID:
        """Create the execution if absent (idempotent) and return its UUID."""
        ...

    async def set_execution_status(
        self,
        tenant_id: str | UUID,
        execution_id: str | UUID,
        status: str,
        *,
        error_code: str | None = None,
    ) -> None: ...

    async def start_tool_call(
        self,
        *,
        tenant_id: str | UUID,
        execution_id: str | UUID,
        tool_name: str,
        tool_version: str,
        required_permission: str | None,
        risk_level: str,
        input_data: dict[str, Any],
        target_service: str | None,
        status: str,
    ) -> UUID:
        """Record a tool call with the next sequence number and return its UUID."""
        ...

    async def finish_tool_call(
        self,
        tenant_id: str | UUID,
        tool_call_id: str | UUID,
        status: str,
        *,
        error_code: str | None = None,
        latency_ms: int | None = None,
    ) -> None: ...

    async def record_model_call(
        self,
        *,
        tenant_id: str | UUID,
        execution_id: str | UUID,
        model_profile: str,
        gateway_backend: str,
        provider: str,
        model: str,
        prompt_policy_version: str,
        status: str,
        attempt_count: int = 1,
        input_tokens: int | None = None,
        output_tokens: int | None = None,
        cost_amount: Decimal | None = None,
        latency_ms: int | None = None,
        model_version: str | None = None,
        error_code: str | None = None,
        provider_request_id: str | None = None,
    ) -> UUID | None: ...


@dataclass
class _ExecutionRow:
    id: UUID
    tenant_id: UUID
    user_id: UUID
    thread_id: str
    status: str
    provider: str | None = None
    model: str | None = None
    model_version: str | None = None
    error_code: str | None = None
    finished_at: datetime | None = None


@dataclass
class _ToolCallRow:
    id: UUID
    tenant_id: UUID
    agent_execution_id: UUID
    sequence: int
    tool_name: str
    status: str
    input_data: dict[str, Any] = field(default_factory=dict)
    error_code: str | None = None
    latency_ms: int | None = None


@dataclass
class _ModelCallRow:
    id: UUID
    tenant_id: UUID
    agent_execution_id: UUID
    sequence: int
    model_profile: str
    gateway_backend: str
    provider: str
    model: str
    prompt_policy_version: str
    status: str
    attempt_count: int = 1
    input_tokens: int | None = None
    output_tokens: int | None = None
    cost_amount: Decimal | None = None
    latency_ms: int | None = None
    model_version: str | None = None
    error_code: str | None = None
    provider_request_id: str | None = None


class InMemoryExecutionRecorder:
    def __init__(self) -> None:
        self.executions: dict[tuple[UUID, UUID], _ExecutionRow] = {}
        self.tool_calls: dict[tuple[UUID, UUID], _ToolCallRow] = {}
        self.model_calls: dict[tuple[UUID, UUID], _ModelCallRow] = {}

    async def ensure_execution(
        self,
        *,
        tenant_id: str | UUID,
        user_id: str | UUID,
        execution_id: str | UUID,
        thread_id: str,
        correlation_id: str,
        prompt_policy_version: str,
        agent_type: str = AGENT_TYPE_PLANNER,
        conversation_id: UUID | None = None,
        provider: str | None = None,
        model: str | None = None,
        model_version: str | None = None,
    ) -> UUID:
        tenant, exec_id = to_uuid(tenant_id), to_uuid(execution_id)
        row = self.executions.get((tenant, exec_id))
        if row is None:
            self.executions[(tenant, exec_id)] = _ExecutionRow(
                id=exec_id,
                tenant_id=tenant,
                user_id=to_uuid(user_id),
                thread_id=thread_id,
                status=EXECUTION_RUNNING,
                provider=provider,
                model=model,
                model_version=model_version,
            )
        else:
            row.provider = provider or row.provider
            row.model = model or row.model
            row.model_version = model_version or row.model_version
        return exec_id

    async def set_execution_status(
        self,
        tenant_id: str | UUID,
        execution_id: str | UUID,
        status: str,
        *,
        error_code: str | None = None,
    ) -> None:
        row = self.executions.get((to_uuid(tenant_id), to_uuid(execution_id)))
        if row is None:
            return
        row.status = status
        row.error_code = error_code
        if status in _TERMINAL_EXECUTION_STATUSES:
            row.finished_at = _now()

    async def start_tool_call(
        self,
        *,
        tenant_id: str | UUID,
        execution_id: str | UUID,
        tool_name: str,
        tool_version: str,
        required_permission: str | None,
        risk_level: str,
        input_data: dict[str, Any],
        target_service: str | None,
        status: str,
    ) -> UUID:
        tenant, exec_id = to_uuid(tenant_id), to_uuid(execution_id)
        if (tenant, exec_id) not in self.executions:
            raise LookupError(f"Execution {exec_id} does not exist for this tenant")
        sequence = 1 + sum(
            1
            for row in self.tool_calls.values()
            if row.tenant_id == tenant and row.agent_execution_id == exec_id
        )
        row = _ToolCallRow(
            id=uuid4(),
            tenant_id=tenant,
            agent_execution_id=exec_id,
            sequence=sequence,
            tool_name=tool_name,
            status=status,
            input_data=_json_safe(input_data),
        )
        self.tool_calls[(tenant, row.id)] = row
        return row.id

    async def finish_tool_call(
        self,
        tenant_id: str | UUID,
        tool_call_id: str | UUID,
        status: str,
        *,
        error_code: str | None = None,
        latency_ms: int | None = None,
    ) -> None:
        row = self.tool_calls.get((to_uuid(tenant_id), to_uuid(tool_call_id)))
        if row is None:
            return
        row.status = status
        row.error_code = error_code
        row.latency_ms = latency_ms

    async def record_model_call(
        self,
        *,
        tenant_id: str | UUID,
        execution_id: str | UUID,
        model_profile: str,
        gateway_backend: str,
        provider: str,
        model: str,
        prompt_policy_version: str,
        status: str,
        attempt_count: int = 1,
        input_tokens: int | None = None,
        output_tokens: int | None = None,
        cost_amount: Decimal | None = None,
        latency_ms: int | None = None,
        model_version: str | None = None,
        error_code: str | None = None,
        provider_request_id: str | None = None,
    ) -> UUID | None:
        tenant, exec_id = to_uuid(tenant_id), to_uuid(execution_id)
        if (tenant, exec_id) not in self.executions:
            return None
        sequence = 1 + sum(
            1
            for row in self.model_calls.values()
            if row.tenant_id == tenant and row.agent_execution_id == exec_id
        )
        row = _ModelCallRow(
            id=uuid4(),
            tenant_id=tenant,
            agent_execution_id=exec_id,
            sequence=sequence,
            model_profile=(model_profile or "planner-default")[:100],
            gateway_backend=(gateway_backend or "unknown")[:50],
            provider=(provider or "unknown")[:100],
            model=(model or "unknown")[:200],
            prompt_policy_version=(prompt_policy_version or "v1")[:100],
            status=(status or MODEL_CALL_SUCCEEDED)[:30],
            attempt_count=max(1, attempt_count),
            input_tokens=max(0, input_tokens) if input_tokens is not None else None,
            output_tokens=max(0, output_tokens) if output_tokens is not None else None,
            cost_amount=cost_amount,
            latency_ms=max(0, latency_ms) if latency_ms is not None else None,
            model_version=model_version[:100] if model_version else None,
            error_code=error_code[:100] if error_code else None,
            provider_request_id=provider_request_id[:200] if provider_request_id else None,
        )
        self.model_calls[(tenant, row.id)] = row
        return row.id


class SqlAlchemyExecutionRecorder:
    def __init__(self, session_factory: async_sessionmaker[AsyncSession]) -> None:
        self._session_factory = session_factory

    async def ensure_execution(
        self,
        *,
        tenant_id: str | UUID,
        user_id: str | UUID,
        execution_id: str | UUID,
        thread_id: str,
        correlation_id: str,
        prompt_policy_version: str,
        agent_type: str = AGENT_TYPE_PLANNER,
        conversation_id: UUID | None = None,
        provider: str | None = None,
        model: str | None = None,
        model_version: str | None = None,
    ) -> UUID:
        exec_id = to_uuid(execution_id)
        stmt = (
            pg_insert(AgentExecution)
            .values(
                id=exec_id,
                tenant_id=to_uuid(tenant_id),
                user_id=to_uuid(user_id),
                conversation_id=conversation_id,
                thread_id=thread_id,
                agent_type=agent_type,
                status=EXECUTION_RUNNING,
                provider=provider,
                model=model,
                model_version=model_version,
                prompt_policy_version=prompt_policy_version,
                correlation_id=to_uuid(correlation_id),
                started_at=_now(),
            )
            .on_conflict_do_nothing(index_elements=["id"])
        )
        async with self._session_factory() as session:
            insert_result = await session.execute(stmt)
            if (
                insert_result.rowcount == 0
                and (provider is not None or model is not None or model_version is not None)
            ):
                metadata_update = {
                    "provider": provider,
                    "model": model,
                    "model_version": model_version,
                    "version": AgentExecution.version + 1,
                }
                await session.execute(
                    update(AgentExecution)
                    .where(
                        AgentExecution.tenant_id == to_uuid(tenant_id),
                        AgentExecution.id == exec_id,
                    )
                    .values(**metadata_update)
                )
            await session.commit()
        return exec_id

    async def set_execution_status(
        self,
        tenant_id: str | UUID,
        execution_id: str | UUID,
        status: str,
        *,
        error_code: str | None = None,
    ) -> None:
        tenant = to_uuid(tenant_id)
        exec_id = to_uuid(execution_id)
        finished_at = _now() if status in _TERMINAL_EXECUTION_STATUSES else None
        values: dict[str, Any] = {
            "status": status,
            "error_code": error_code,
            "version": AgentExecution.version + 1,
        }
        if finished_at is not None:
            values["finished_at"] = finished_at
        stmt = (
            update(AgentExecution)
            .where(
                AgentExecution.tenant_id == tenant,
                AgentExecution.id == exec_id,
            )
            .values(**values)
            .returning(AgentExecution)
        )
        async with self._session_factory() as session:
            execution = (await session.scalars(stmt)).first()
            if execution is not None and status in _TERMINAL_EXECUTION_STATUSES:
                tool_names = list(
                    (
                        await session.scalars(
                            select(ToolCall.tool_name)
                            .where(
                                ToolCall.tenant_id == tenant,
                                ToolCall.agent_execution_id == exec_id,
                            )
                            .order_by(ToolCall.sequence.asc())
                        )
                    ).all()
                )
                occurred_at = finished_at or _now()
                started_at = execution.started_at
                duration_ms = 0
                if started_at is not None:
                    start_utc = started_at if started_at.tzinfo else started_at.replace(tzinfo=UTC)
                    duration_ms = max(0, int((occurred_at - start_utc).total_seconds() * 1000))
                session.add(
                    OutboxEvent(
                        id=uuid4(),
                        tenant_id=tenant,
                        event_type=EVENT_AGENT_EXECUTION_COMPLETED,
                        event_version=1,
                        aggregate_type="AgentExecution",
                        aggregate_id=exec_id,
                        aggregate_version=int(execution.version),
                        correlation_id=execution.correlation_id,
                        causation_id=execution.correlation_id,
                        payload={
                            "agentExecutionId": str(exec_id),
                            "conversationId": str(execution.conversation_id)
                            if execution.conversation_id
                            else None,
                            "toolsUsed": tool_names,
                            "success": status == EXECUTION_SUCCEEDED,
                            "durationMs": duration_ms,
                            "status": status,
                            "outcome": _execution_status_to_outcome(status),
                            "errorCode": error_code,
                            "provider": execution.provider,
                            "model": execution.model,
                            "actorId": str(execution.user_id),
                        },
                        occurred_at=occurred_at,
                    )
                )
            await session.commit()

    async def start_tool_call(
        self,
        *,
        tenant_id: str | UUID,
        execution_id: str | UUID,
        tool_name: str,
        tool_version: str,
        required_permission: str | None,
        risk_level: str,
        input_data: dict[str, Any],
        target_service: str | None,
        status: str,
    ) -> UUID:
        tenant, exec_id = to_uuid(tenant_id), to_uuid(execution_id)
        async with self._session_factory() as session:
            next_sequence = await session.scalar(
                select(func.coalesce(func.max(ToolCall.sequence), 0) + 1).where(
                    ToolCall.tenant_id == tenant, ToolCall.agent_execution_id == exec_id
                )
            )
            row = ToolCall(
                id=uuid4(),
                tenant_id=tenant,
                agent_execution_id=exec_id,
                sequence=next_sequence,
                tool_name=tool_name,
                tool_version=tool_version,
                required_permission=required_permission or NO_PERMISSION,
                risk_level=risk_level,
                input_sanitized=_json_safe(input_data),
                status=status,
                started_at=_now(),
                target_service=target_service,
            )
            session.add(row)
            await session.commit()
            return row.id

    async def finish_tool_call(
        self,
        tenant_id: str | UUID,
        tool_call_id: str | UUID,
        status: str,
        *,
        error_code: str | None = None,
        latency_ms: int | None = None,
    ) -> None:
        tenant = to_uuid(tenant_id)
        tc_id = to_uuid(tool_call_id)
        finished_at = _now()
        stmt = (
            update(ToolCall)
            .where(
                ToolCall.tenant_id == tenant,
                ToolCall.id == tc_id,
            )
            .values(
                status=status,
                error_code=error_code,
                latency_ms=latency_ms,
                finished_at=finished_at,
                version=ToolCall.version + 1,
            )
            .returning(ToolCall)
        )
        async with self._session_factory() as session:
            tool_call = (await session.scalars(stmt)).first()
            if tool_call is not None:
                execution = await session.scalar(
                    select(AgentExecution).where(
                        AgentExecution.tenant_id == tenant,
                        AgentExecution.id == tool_call.agent_execution_id,
                    )
                )
                if execution is not None:
                    session.add(
                        OutboxEvent(
                            id=uuid4(),
                            tenant_id=tenant,
                            event_type=EVENT_AGENT_TOOL_CALLED,
                            event_version=1,
                            aggregate_type="ToolCall",
                            aggregate_id=tool_call.id,
                            aggregate_version=int(tool_call.version),
                            correlation_id=execution.correlation_id,
                            causation_id=execution.id,
                            payload={
                                "toolCallId": str(tool_call.id),
                                "agentExecutionId": str(tool_call.agent_execution_id),
                                "conversationId": str(execution.conversation_id)
                                if execution.conversation_id
                                else None,
                                "toolName": tool_call.tool_name,
                                "toolVersion": tool_call.tool_version,
                                "requiredPermission": tool_call.required_permission,
                                "riskLevel": tool_call.risk_level,
                                "targetService": tool_call.target_service,
                                "status": status,
                                "outcome": _tool_status_to_outcome(status),
                                "sanitizedInput": _json_safe(dict(tool_call.input_sanitized or {})),
                                "sanitizedOutputSummary": None,
                                "errorCode": error_code,
                                "latencyMs": latency_ms,
                                "actorId": str(execution.user_id),
                            },
                            occurred_at=finished_at,
                        )
                    )
            await session.commit()

    async def record_model_call(
        self,
        *,
        tenant_id: str | UUID,
        execution_id: str | UUID,
        model_profile: str,
        gateway_backend: str,
        provider: str,
        model: str,
        prompt_policy_version: str,
        status: str,
        attempt_count: int = 1,
        input_tokens: int | None = None,
        output_tokens: int | None = None,
        cost_amount: Decimal | None = None,
        latency_ms: int | None = None,
        model_version: str | None = None,
        error_code: str | None = None,
        provider_request_id: str | None = None,
    ) -> UUID | None:
        tenant, exec_id = to_uuid(tenant_id), to_uuid(execution_id)
        async with self._session_factory() as session:
            existing_exec = await session.scalar(
                select(AgentExecution.id).where(
                    AgentExecution.tenant_id == tenant,
                    AgentExecution.id == exec_id,
                )
            )
            if existing_exec is None:
                return None
            next_sequence = await session.scalar(
                select(func.coalesce(func.max(AgentModelCall.sequence), 0) + 1).where(
                    AgentModelCall.tenant_id == tenant,
                    AgentModelCall.agent_execution_id == exec_id,
                )
            )
            row = AgentModelCall(
                id=uuid4(),
                tenant_id=tenant,
                agent_execution_id=exec_id,
                sequence=int(next_sequence or 1),
                model_profile=(model_profile or "planner-default")[:100],
                gateway_backend=(gateway_backend or "unknown")[:50],
                provider=(provider or "unknown")[:100],
                model=(model or "unknown")[:200],
                model_version=model_version[:100] if model_version else None,
                prompt_policy_version=(prompt_policy_version or "v1")[:100],
                attempt_count=max(1, attempt_count),
                input_tokens=max(0, input_tokens) if input_tokens is not None else None,
                output_tokens=max(0, output_tokens) if output_tokens is not None else None,
                cost_amount=cost_amount,
                latency_ms=max(0, latency_ms) if latency_ms is not None else None,
                status=(status or MODEL_CALL_SUCCEEDED)[:30],
                error_code=error_code[:100] if error_code else None,
                provider_request_id=provider_request_id[:200] if provider_request_id else None,
            )
            session.add(row)
            await session.commit()
            return row.id

