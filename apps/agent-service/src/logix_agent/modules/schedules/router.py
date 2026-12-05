"""REST API router for user-owned scheduled tasks."""

from __future__ import annotations

from datetime import datetime
from typing import Literal, NoReturn
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from logix_agent.modules.auth import Actor, get_current_actor
from logix_agent.modules.schedules.errors import (
    ScheduleError,
    ScheduleNotFoundError,
    ScheduleQuotaExceededError,
    ScheduleStateError,
    ScheduleValidationError,
)
from logix_agent.modules.schedules.models import SCHEDULE_STATUSES
from logix_agent.modules.schedules.service import (
    CreateScheduleCommand,
    ScheduleRecord,
    ScheduleRunRecord,
    ScheduleStore,
)

router = APIRouter(prefix="/api/v1/agent/schedules", tags=["Agent schedules"])

SCHEDULE_READ_PERMISSION = "agent:schedule:read"
SCHEDULE_MANAGE_PERMISSION = "agent:schedule:manage"


def _can_read_schedules(actor: Actor) -> bool:
    return (
        actor.is_super_admin
        or actor.role == "OWNER"
        or "*" in actor.permissions
        or SCHEDULE_READ_PERMISSION in actor.permissions
        or SCHEDULE_MANAGE_PERMISSION in actor.permissions
    )


def _can_manage_schedules(actor: Actor) -> bool:
    return (
        actor.is_super_admin
        or actor.role == "OWNER"
        or "*" in actor.permissions
        or SCHEDULE_MANAGE_PERMISSION in actor.permissions
    )


def _require_schedule_read(actor: Actor) -> None:
    if not _can_read_schedules(actor):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn không có quyền xem danh sách lịch tự động.",
        )


def _require_schedule_manage(actor: Actor) -> None:
    if not _can_manage_schedules(actor):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn không có quyền quản lý lịch tự động.",
        )


class _CamelModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class CreateScheduleRequest(_CamelModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        extra="forbid",
    )

    name: str = Field(..., min_length=1, max_length=200)
    task_mode: Literal["AGENT_PROMPT", "REMINDER"] = "AGENT_PROMPT"
    prompt: str = Field(..., min_length=1, max_length=1000)
    schedule_type: Literal["ONCE", "CRON"]
    cron_expression: str | None = Field(default=None, max_length=100)
    run_at: str | None = None
    delay_seconds: int | None = Field(default=None, ge=30, le=2592000)
    timezone: str | None = Field(default=None, max_length=64)
    max_runs: int | None = Field(default=None, ge=1, le=1000)


class ScheduleActionRequest(_CamelModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        extra="forbid",
    )

    expected_version: int | None = Field(default=None, ge=1)


class ScheduleResponse(_CamelModel):
    schedule_id: str
    tenant_id: str
    user_id: str
    name: str
    task_mode: str
    prompt: str
    schedule_type: str
    cron_expression: str | None = None
    run_at: datetime | None = None
    timezone: str
    status: str
    next_run_at: datetime | None = None
    last_run_at: datetime | None = None
    last_run_status: str | None = None
    last_error_code: str | None = None
    run_count: int
    max_runs: int | None = None
    consecutive_failures: int
    dedicated_thread_id: str | None = None
    version: int
    created_at: datetime
    updated_at: datetime


class ScheduleListResponse(_CamelModel):
    items: list[ScheduleResponse]
    total: int


class ScheduleRunResponse(_CamelModel):
    id: str
    schedule_id: str
    scheduled_for: datetime
    status: str
    execution_id: str | None = None
    thread_id: str | None = None
    output_summary: str | None = None
    error_code: str | None = None
    error_message_sanitized: str | None = None
    started_at: datetime
    finished_at: datetime | None = None
    latency_ms: int | None = None


class ScheduleRunListResponse(_CamelModel):
    schedule_id: str
    items: list[ScheduleRunResponse]
    total: int


def get_schedule_store(request: Request) -> ScheduleStore:
    store: ScheduleStore | None = getattr(request.app.state, "schedule_store", None)
    if store is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Schedule store is not available",
        )
    return store


def _raise_http_for_schedule_error(exc: ScheduleError) -> NoReturn:
    if isinstance(exc, ScheduleValidationError):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={"code": exc.code, "message": exc.message},
        ) from None
    if isinstance(exc, ScheduleQuotaExceededError):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={"code": exc.code, "message": exc.message},
        ) from None
    if isinstance(exc, ScheduleNotFoundError):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=exc.message,
        ) from None
    if isinstance(exc, ScheduleStateError):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": exc.code, "message": exc.message},
        ) from None
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail={"code": exc.code, "message": exc.message},
    ) from None


def _to_schedule_response(rec: ScheduleRecord) -> ScheduleResponse:
    return ScheduleResponse(
        schedule_id=str(rec.id),
        tenant_id=str(rec.tenant_id),
        user_id=str(rec.user_id),
        name=rec.name,
        task_mode=rec.task_mode,
        prompt=rec.prompt,
        schedule_type=rec.schedule_type,
        cron_expression=rec.cron_expression,
        run_at=rec.run_at,
        timezone=rec.timezone,
        status=rec.status,
        next_run_at=rec.next_run_at,
        last_run_at=rec.last_run_at,
        last_run_status=rec.last_run_status,
        last_error_code=rec.last_error_code,
        run_count=rec.run_count,
        max_runs=rec.max_runs,
        consecutive_failures=rec.consecutive_failures,
        dedicated_thread_id=rec.dedicated_thread_id,
        version=rec.version,
        created_at=rec.created_at,
        updated_at=rec.updated_at,
    )


def _to_run_response(run: ScheduleRunRecord) -> ScheduleRunResponse:
    return ScheduleRunResponse(
        id=str(run.id),
        schedule_id=str(run.schedule_id),
        scheduled_for=run.scheduled_for,
        status=run.status,
        execution_id=str(run.execution_id) if run.execution_id else None,
        thread_id=run.thread_id,
        output_summary=run.output_summary,
        error_code=run.error_code,
        error_message_sanitized=run.error_message_sanitized,
        started_at=run.started_at,
        finished_at=run.finished_at,
        latency_ms=run.latency_ms,
    )


@router.get("", response_model=ScheduleListResponse)
async def list_schedules(
    status_filter: str | None = Query(default=None, alias="status"),
    limit: int = Query(default=50, ge=1, le=100),
    actor: Actor = Depends(get_current_actor),
    store: ScheduleStore = Depends(get_schedule_store),
) -> ScheduleListResponse:
    _require_schedule_read(actor)
    if status_filter is not None and status_filter not in SCHEDULE_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Invalid status filter: {status_filter}",
        )
    items = await store.list_for_user(
        actor.tenant_id,
        actor.user_id,
        status=status_filter,
        limit=limit,
    )
    return ScheduleListResponse(
        items=[_to_schedule_response(rec) for rec in items],
        total=len(items),
    )


@router.post("", response_model=ScheduleResponse, status_code=status.HTTP_201_CREATED)
async def create_schedule(
    body: CreateScheduleRequest,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    store: ScheduleStore = Depends(get_schedule_store),
) -> ScheduleResponse:
    _require_schedule_manage(actor)
    correlation_id = request.headers.get("x-correlation-id")
    cmd = CreateScheduleCommand(
        tenant_id=actor.tenant_id,
        user_id=actor.user_id,
        name=body.name,
        task_mode=body.task_mode,
        prompt=body.prompt,
        schedule_type=body.schedule_type,
        cron_expression=body.cron_expression,
        run_at=body.run_at,
        delay_seconds=body.delay_seconds,
        timezone=body.timezone,
        max_runs=body.max_runs,
        correlation_id=correlation_id,
    )
    try:
        record = await store.create(cmd)
    except ScheduleError as exc:
        _raise_http_for_schedule_error(exc)
    return _to_schedule_response(record)


@router.get("/{schedule_id}", response_model=ScheduleResponse)
async def get_schedule(
    schedule_id: UUID,
    actor: Actor = Depends(get_current_actor),
    store: ScheduleStore = Depends(get_schedule_store),
) -> ScheduleResponse:
    _require_schedule_read(actor)
    record = await store.get(actor.tenant_id, actor.user_id, schedule_id)
    if record is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy lịch được yêu cầu.",
        )
    return _to_schedule_response(record)


@router.post("/{schedule_id}/pause", response_model=ScheduleResponse)
async def pause_schedule(
    schedule_id: UUID,
    request: Request,
    body: ScheduleActionRequest | None = None,
    actor: Actor = Depends(get_current_actor),
    store: ScheduleStore = Depends(get_schedule_store),
) -> ScheduleResponse:
    _require_schedule_manage(actor)
    try:
        record = await store.pause(
            actor.tenant_id,
            actor.user_id,
            schedule_id,
            expected_version=body.expected_version if body else None,
            correlation_id=request.headers.get("x-correlation-id"),
        )
    except ScheduleError as exc:
        _raise_http_for_schedule_error(exc)
    return _to_schedule_response(record)


@router.post("/{schedule_id}/resume", response_model=ScheduleResponse)
async def resume_schedule(
    schedule_id: UUID,
    request: Request,
    body: ScheduleActionRequest | None = None,
    actor: Actor = Depends(get_current_actor),
    store: ScheduleStore = Depends(get_schedule_store),
) -> ScheduleResponse:
    _require_schedule_manage(actor)
    try:
        record = await store.resume(
            actor.tenant_id,
            actor.user_id,
            schedule_id,
            expected_version=body.expected_version if body else None,
            correlation_id=request.headers.get("x-correlation-id"),
        )
    except ScheduleError as exc:
        _raise_http_for_schedule_error(exc)
    return _to_schedule_response(record)


@router.delete("/{schedule_id}", response_model=ScheduleResponse)
async def cancel_schedule(
    schedule_id: UUID,
    request: Request,
    expected_version: int | None = Query(default=None, ge=1, alias="expectedVersion"),
    actor: Actor = Depends(get_current_actor),
    store: ScheduleStore = Depends(get_schedule_store),
) -> ScheduleResponse:
    _require_schedule_manage(actor)
    try:
        record = await store.cancel(
            actor.tenant_id,
            actor.user_id,
            schedule_id,
            expected_version=expected_version,
            correlation_id=request.headers.get("x-correlation-id"),
        )
    except ScheduleError as exc:
        _raise_http_for_schedule_error(exc)
    return _to_schedule_response(record)


@router.get("/{schedule_id}/runs", response_model=ScheduleRunListResponse)
async def list_schedule_runs(
    schedule_id: UUID,
    limit: int = Query(default=20, ge=1, le=100),
    actor: Actor = Depends(get_current_actor),
    store: ScheduleStore = Depends(get_schedule_store),
) -> ScheduleRunListResponse:
    _require_schedule_read(actor)
    try:
        runs = await store.list_runs(
            actor.tenant_id,
            actor.user_id,
            schedule_id,
            limit=limit,
        )
    except ScheduleError as exc:
        _raise_http_for_schedule_error(exc)
    return ScheduleRunListResponse(
        schedule_id=str(schedule_id),
        items=[_to_run_response(r) for r in runs],
        total=len(runs),
    )
