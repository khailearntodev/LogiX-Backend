"""Agent tools for creating, listing, pausing, resuming, and canceling scheduled tasks."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, Field

from logix_agent.modules.registry import (
    PreviewResult,
    RiskLevel,
    ToolContext,
    ToolError,
    ToolRegistry,
    ToolSpec,
)
from logix_agent.modules.schedules.cron import preview_next_runs
from logix_agent.modules.schedules.errors import ScheduleError
from logix_agent.modules.schedules.service import (
    CreateScheduleCommand,
    ScheduleRecord,
    ScheduleStore,
    _check_quotas,
    validate_create_command,
)

TOOL_SCHEDULE_UNAVAILABLE = "SCHEDULE_UNAVAILABLE"


class CreateScheduleIn(BaseModel):
    name: str = Field(
        ...,
        min_length=1,
        max_length=200,
        description="Short descriptive name for the scheduled task or reminder.",
    )
    task_mode: Literal["AGENT_PROMPT", "REMINDER"] = Field(
        "AGENT_PROMPT",
        description=(
            "AGENT_PROMPT runs the read-only Copilot agent with the prompt at trigger time; "
            "REMINDER delivers the prompt text directly as a reminder notification without calling an LLM."
        ),
    )
    prompt: str = Field(
        ...,
        min_length=1,
        max_length=1000,
        description="Task instruction for the agent or reminder message text.",
    )
    schedule_type: Literal["ONCE", "CRON"] = Field(
        ...,
        description="ONCE for a single future trigger; CRON for a recurring 5-field cron schedule.",
    )
    delay_seconds: int | None = Field(
        None,
        ge=30,
        le=2592000,
        description=(
            "For ONCE schedules: relative delay in seconds from now (30s to 30 days) explicitly stated by the user "
            "(e.g. 'in 10 minutes' -> 600). NEVER invent a default delay if the user did not specify when."
        ),
    )
    run_at: str | None = Field(
        None,
        description=(
            "For ONCE schedules: ISO-8601 datetime with offset explicitly requested by the user "
            "(e.g. '2026-12-01T16:00:00+07:00'). NEVER guess a time if unspecified."
        ),
    )
    cron_expression: str | None = Field(
        None,
        max_length=100,
        description=(
            "For CRON schedules: standard 5-field cron expression (min 5 minutes apart) matching the user's "
            "explicitly stated cadence/time. NEVER invent a cron expression if the user did not state when/how often."
        ),
    )
    timezone: str = Field(
        "Asia/Ho_Chi_Minh",
        max_length=64,
        description="IANA timezone name for interpreting cron_expression or naive run_at.",
    )
    max_runs: int | None = Field(
        None,
        ge=1,
        le=1000,
        description="Optional maximum total executions for CRON schedules.",
    )


class ScheduleOut(BaseModel):
    schedule_id: UUID
    name: str
    task_mode: str
    schedule_type: str
    cron_expression: str | None = None
    timezone: str
    status: str
    next_run_at: str | None = None
    dedicated_thread_id: str | None = None
    version: int


class ScheduleSummaryOut(BaseModel):
    schedule_id: UUID
    name: str
    task_mode: str
    schedule_type: str
    cron_expression: str | None = None
    timezone: str
    status: str
    next_run_at: str | None = None
    last_run_at: str | None = None
    last_run_status: str | None = None
    run_count: int
    max_runs: int | None = None
    dedicated_thread_id: str | None = None
    version: int


class ListMySchedulesIn(BaseModel):
    status: Literal["ACTIVE", "PAUSED", "COMPLETED", "DISABLED", "CANCELED"] | None = Field(
        None,
        description="Optional status filter.",
    )
    limit: int = Field(20, ge=1, le=50, description="Maximum number of schedules to return.")


class ListMySchedulesOut(BaseModel):
    items: list[ScheduleSummaryOut]
    total: int


class ScheduleIdIn(BaseModel):
    schedule_id: UUID = Field(
        ...,
        description="UUID of the specific schedule explicitly identified by the user (by name or ID). Never auto-pick an unspecified schedule.",
    )


class GetScheduleRunsIn(BaseModel):
    schedule_id: UUID = Field(..., description="Target schedule UUID.")
    limit: int = Field(10, ge=1, le=30, description="Maximum number of runs to return.")


class ScheduleRunOut(BaseModel):
    run_id: UUID
    status: str
    scheduled_for: str
    started_at: str
    finished_at: str | None = None
    latency_ms: int | None = None
    output_summary: str | None = None
    error_code: str | None = None
    thread_id: str | None = None


class GetScheduleRunsOut(BaseModel):
    schedule_id: UUID
    schedule_name: str
    runs: list[ScheduleRunOut]
    total: int


class CancelScheduleIn(BaseModel):
    schedule_id: UUID = Field(
        ...,
        description=(
            "UUID of the specific schedule explicitly identified by the user (by name or ID) to permanently cancel. "
            "Never auto-select a schedule from list_my_schedules when the user did not specify which one."
        ),
    )
    expected_version: int | None = Field(
        None,
        description="Optional expected schedule version for optimistic concurrency control.",
    )


def _to_schedule_out(rec: ScheduleRecord) -> ScheduleOut:
    return ScheduleOut(
        schedule_id=rec.id,
        name=rec.name,
        task_mode=rec.task_mode,
        schedule_type=rec.schedule_type,
        cron_expression=rec.cron_expression,
        timezone=rec.timezone,
        status=rec.status,
        next_run_at=rec.next_run_at.isoformat() if rec.next_run_at else None,
        dedicated_thread_id=rec.dedicated_thread_id,
        version=rec.version,
    )


def _to_summary_out(rec: ScheduleRecord) -> ScheduleSummaryOut:
    return ScheduleSummaryOut(
        schedule_id=rec.id,
        name=rec.name,
        task_mode=rec.task_mode,
        schedule_type=rec.schedule_type,
        cron_expression=rec.cron_expression,
        timezone=rec.timezone,
        status=rec.status,
        next_run_at=rec.next_run_at.isoformat() if rec.next_run_at else None,
        last_run_at=rec.last_run_at.isoformat() if rec.last_run_at else None,
        last_run_status=rec.last_run_status,
        run_count=rec.run_count,
        max_runs=rec.max_runs,
        dedicated_thread_id=rec.dedicated_thread_id,
        version=rec.version,
    )


def register(registry: ToolRegistry, store: ScheduleStore | None = None) -> None:
    def _require_store() -> ScheduleStore:
        if store is None:
            raise ToolError(
                TOOL_SCHEDULE_UNAVAILABLE, "Tính năng đặt lịch hiện chưa được kích hoạt."
            )
        return store

    async def preview_create_schedule(ctx: ToolContext, args: BaseModel) -> PreviewResult:
        assert isinstance(args, CreateScheduleIn)
        active_store = _require_store()
        now = datetime.now(UTC)
        cmd = CreateScheduleCommand(
            tenant_id=ctx.actor.tenant_id,
            user_id=ctx.actor.user_id,
            name=args.name,
            task_mode=args.task_mode,
            prompt=args.prompt,
            schedule_type=args.schedule_type,
            cron_expression=args.cron_expression,
            run_at=args.run_at,
            delay_seconds=args.delay_seconds,
            timezone=args.timezone,
            max_runs=args.max_runs,
            correlation_id=ctx.correlation_id,
        )
        try:
            validated = validate_create_command(cmd, settings=active_store.settings, now_utc=now)
            user_active = await active_store.count_user_schedules(
                ctx.actor.tenant_id, ctx.actor.user_id, active_only=True
            )
            tenant_active = await active_store.count_tenant_active_schedules(ctx.actor.tenant_id)
            _check_quotas(
                user_active_count=user_active,
                tenant_active_count=tenant_active,
                settings=active_store.settings,
            )
            next_runs = preview_next_runs(
                schedule_type=validated.schedule_type,
                cron_expression=validated.cron_expression,
                run_at=validated.run_at,
                timezone=validated.timezone,
                after_utc=now,
                count=3,
                max_runs=validated.max_runs,
            )
        except ScheduleError as exc:
            raise ToolError(exc.code, exc.message) from None

        target_version = await active_store.count_user_schedules(
            ctx.actor.tenant_id, ctx.actor.user_id, active_only=False
        )
        draft_id = uuid4()

        schedule_desc = (
            validated.cron_expression
            if validated.schedule_type == "CRON"
            else next_runs[0].strftime("%H:%M:%S %d/%m/%Y (%z)") if next_runs else ""
        )
        mode_label = (
            "AI phân tích (chỉ đọc)" if validated.task_mode == "AGENT_PROMPT" else "Nhắc việc"
        )
        type_label = "Định kỳ (Cron)" if validated.schedule_type == "CRON" else "Một lần"

        attributes: list[dict[str, object]] = [
            {"label": "Loại lịch", "value": type_label},
            {"label": "Thời gian / Cron", "value": schedule_desc, "highlight": True},
            {"label": "Múi giờ", "value": validated.timezone},
            {"label": "Chế độ", "value": mode_label},
        ]
        if validated.max_runs is not None:
            attributes.append({"label": "Số lần chạy tối đa", "value": str(validated.max_runs)})

        ui = {
            "title": (
                "Tạo nhắc việc tự động"
                if validated.task_mode == "REMINDER"
                else "Tạo lịch chạy tự động cho Copilot"
            ),
            "subtitle": validated.name,
            "icon": "alert",
            "severity": "warning" if validated.schedule_type == "CRON" else "info",
            "impact_summary": (
                "Lịch sẽ tự động chạy nền ở chế độ chỉ đọc/phân tích và gửi thông báo kết quả "
                "cho bạn. Không tự ý thực hiện thao tác ghi dữ liệu nghiệp vụ."
            ),
            "attributes": attributes,
            "table": {
                "title": "Các mốc chạy kế tiếp dự kiến",
                "rows": [
                    {
                        "label": f"Lần {idx + 1}",
                        "value": dt.strftime("%H:%M %d/%m/%Y (%z)"),
                    }
                    for idx, dt in enumerate(next_runs)
                ],
            },
        }
        return PreviewResult(
            target_type="agent_schedule",
            target_id=str(draft_id),
            target_version=target_version,
            summary={
                "name": validated.name,
                "taskMode": validated.task_mode,
                "scheduleType": validated.schedule_type,
                "cronExpression": validated.cron_expression,
                "timezone": validated.timezone,
                "nextRuns": [dt.isoformat() for dt in next_runs],
                "ui": ui,
            },
            execution_binding={
                "schedule_id": str(draft_id),
                "resolved_run_at": validated.run_at.isoformat() if validated.run_at else None,
            },
        )

    async def handle_create_schedule(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, CreateScheduleIn)
        active_store = _require_store()
        binding = (ctx.approval.execution_binding if ctx.approval else None) or {}
        raw_schedule_id = binding.get("schedule_id") or (
            ctx.approval.target_id if ctx.approval else None
        )
        schedule_id = UUID(str(raw_schedule_id)) if raw_schedule_id else None

        pinned_run_at = binding.get("resolved_run_at")
        use_pinned_once = args.schedule_type == "ONCE" and isinstance(pinned_run_at, str)
        cmd = CreateScheduleCommand(
            tenant_id=ctx.actor.tenant_id,
            user_id=ctx.actor.user_id,
            name=args.name,
            task_mode=args.task_mode,
            prompt=args.prompt,
            schedule_type=args.schedule_type,
            cron_expression=args.cron_expression,
            run_at=pinned_run_at if use_pinned_once else args.run_at,
            delay_seconds=None if use_pinned_once else args.delay_seconds,
            timezone=args.timezone,
            max_runs=args.max_runs,
            schedule_id=schedule_id,
            correlation_id=ctx.correlation_id,
        )
        try:
            record = await active_store.create(
                cmd,
                min_lead_seconds=0 if use_pinned_once else 30,
            )
        except ScheduleError as exc:
            raise ToolError(exc.code, exc.message) from None
        return _to_schedule_out(record)

    async def handle_list_my_schedules(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, ListMySchedulesIn)
        active_store = _require_store()
        records = await active_store.list_for_user(
            ctx.actor.tenant_id,
            ctx.actor.user_id,
            status=args.status,
            limit=args.limit,
        )
        items = [_to_summary_out(r) for r in records]
        return ListMySchedulesOut(items=items, total=len(items))

    async def handle_get_schedule_runs(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, GetScheduleRunsIn)
        active_store = _require_store()
        schedule = await active_store.get(
            ctx.actor.tenant_id, ctx.actor.user_id, args.schedule_id
        )
        if schedule is None:
            raise ToolError("SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu.")
        try:
            runs = await active_store.list_runs(
                ctx.actor.tenant_id,
                ctx.actor.user_id,
                args.schedule_id,
                limit=args.limit,
            )
        except ScheduleError as exc:
            raise ToolError(exc.code, exc.message) from None
        out_runs = [
            ScheduleRunOut(
                run_id=r.id,
                status=r.status,
                scheduled_for=r.scheduled_for.isoformat(),
                started_at=r.started_at.isoformat(),
                finished_at=r.finished_at.isoformat() if r.finished_at else None,
                latency_ms=r.latency_ms,
                output_summary=r.output_summary,
                error_code=r.error_code,
                thread_id=r.thread_id,
            )
            for r in runs
        ]
        return GetScheduleRunsOut(
            schedule_id=schedule.id,
            schedule_name=schedule.name,
            runs=out_runs,
            total=len(out_runs),
        )

    async def handle_pause_schedule(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, ScheduleIdIn)
        active_store = _require_store()
        try:
            record = await active_store.pause(
                ctx.actor.tenant_id,
                ctx.actor.user_id,
                args.schedule_id,
                correlation_id=ctx.correlation_id,
            )
        except ScheduleError as exc:
            raise ToolError(exc.code, exc.message) from None
        return _to_schedule_out(record)

    async def handle_resume_schedule(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, ScheduleIdIn)
        active_store = _require_store()
        try:
            record = await active_store.resume(
                ctx.actor.tenant_id,
                ctx.actor.user_id,
                args.schedule_id,
                correlation_id=ctx.correlation_id,
            )
        except ScheduleError as exc:
            raise ToolError(exc.code, exc.message) from None
        return _to_schedule_out(record)

    async def preview_cancel_schedule(ctx: ToolContext, args: BaseModel) -> PreviewResult:
        assert isinstance(args, CancelScheduleIn)
        active_store = _require_store()
        record = await active_store.get(
            ctx.actor.tenant_id, ctx.actor.user_id, args.schedule_id
        )
        if record is None:
            raise ToolError("SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu.")
        if record.status in ("CANCELED", "COMPLETED"):
            raise ToolError(
                "INVALID_SCHEDULE_STATE",
                f"Lịch đã ở trạng thái kết thúc ({record.status}).",
            )
        if args.expected_version is not None and args.expected_version != record.version:
            raise ToolError(
                "VERSION_CONFLICT",
                "Lịch đã bị thay đổi trước đó (phiên bản không khớp).",
            )

        ui = {
            "title": "Hủy vĩnh viễn lịch tự động",
            "subtitle": record.name,
            "icon": "alert",
            "severity": "destructive",
            "impact_summary": "Lịch sẽ bị hủy vĩnh viễn và không thể kích hoạt lại sau khi xác nhận.",
            "attributes": [
                {"label": "Mã lịch", "value": str(record.id)[:16]},
                {"label": "Trạng thái hiện tại", "value": record.status},
                {"label": "Loại lịch", "value": record.schedule_type},
                {"label": "Phiên bản", "value": str(record.version)},
            ],
        }
        return PreviewResult(
            target_type="agent_schedule",
            target_id=str(record.id),
            target_version=record.version,
            summary={
                "scheduleId": str(record.id),
                "name": record.name,
                "status": record.status,
                "version": record.version,
                "ui": ui,
            },
        )

    async def handle_cancel_schedule(ctx: ToolContext, args: BaseModel) -> BaseModel:
        assert isinstance(args, CancelScheduleIn)
        active_store = _require_store()
        version = (
            args.expected_version
            if args.expected_version is not None
            else (ctx.approval.target_version if ctx.approval else None)
        )
        try:
            record = await active_store.cancel(
                ctx.actor.tenant_id,
                ctx.actor.user_id,
                args.schedule_id,
                expected_version=version,
                correlation_id=ctx.correlation_id,
            )
        except ScheduleError as exc:
            raise ToolError(exc.code, exc.message) from None
        return _to_schedule_out(record)

    registry.register(
        ToolSpec(
            name="create_schedule",
            description=(
                "Create a one-time or recurring cron scheduled task/reminder for the current user "
                "(requires Confirmation Gate preview). PRECONDITION: ONLY call when the user has explicitly "
                "stated WHEN or HOW OFTEN it should run (relative delay, exact time, or recurring frequency) "
                "and WHAT task/reminder to run. NEVER invent default timing — ask the user to clarify first."
            ),
            input_model=CreateScheduleIn,
            output_model=ScheduleOut,
            handler=handle_create_schedule,
            preview=preview_create_schedule,
            required_permission="agent:schedule:manage",
            risk_level=RiskLevel.WRITE,
            target_service="agent",
            scheduled_allowed=False,
        )
    )
    registry.register(
        ToolSpec(
            name="list_my_schedules",
            description="List the current user's scheduled tasks and reminders.",
            input_model=ListMySchedulesIn,
            output_model=ListMySchedulesOut,
            handler=handle_list_my_schedules,
            required_permission="agent:schedule:read",
            risk_level=RiskLevel.READ,
            target_service="agent",
            scheduled_allowed=False,
        )
    )
    registry.register(
        ToolSpec(
            name="get_schedule_runs",
            description="Get recent execution history runs for one of the current user's schedules.",
            input_model=GetScheduleRunsIn,
            output_model=GetScheduleRunsOut,
            handler=handle_get_schedule_runs,
            required_permission="agent:schedule:read",
            risk_level=RiskLevel.READ,
            target_service="agent",
            scheduled_allowed=False,
        )
    )
    registry.register(
        ToolSpec(
            name="pause_schedule",
            description=(
                "Pause a specific ACTIVE schedule explicitly identified by the user (by name or ID). "
                "Do NOT call if the user has not specified which schedule to pause."
            ),
            input_model=ScheduleIdIn,
            output_model=ScheduleOut,
            handler=handle_pause_schedule,
            required_permission="agent:schedule:manage",
            risk_level=RiskLevel.READ,
            target_service="agent",
            scheduled_allowed=False,
        )
    )
    registry.register(
        ToolSpec(
            name="resume_schedule",
            description=(
                "Resume a specific PAUSED or DISABLED schedule explicitly identified by the user (by name or ID). "
                "Do NOT call if the user has not specified which schedule to resume."
            ),
            input_model=ScheduleIdIn,
            output_model=ScheduleOut,
            handler=handle_resume_schedule,
            required_permission="agent:schedule:manage",
            risk_level=RiskLevel.READ,
            target_service="agent",
            scheduled_allowed=False,
        )
    )
    registry.register(
        ToolSpec(
            name="cancel_schedule",
            description=(
                "Permanently cancel a specific schedule explicitly identified by the user (by name or ID; "
                "requires Confirmation Gate preview). PRECONDITION: Do NOT auto-select a schedule from "
                "list_my_schedules if the user only said 'cancel that schedule' without naming which one — "
                "list their schedules and ask them to choose first."
            ),
            input_model=CancelScheduleIn,
            output_model=ScheduleOut,
            handler=handle_cancel_schedule,
            preview=preview_cancel_schedule,
            required_permission="agent:schedule:manage",
            risk_level=RiskLevel.WRITE,
            target_service="agent",
            scheduled_allowed=False,
        )
    )
