"""Schedule domain validation and persistence stores (InMemory and PostgreSQL)."""

from __future__ import annotations

import json
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from threading import Lock
from typing import Any, Literal, Protocol
from uuid import UUID, uuid4

from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from logix_agent.config import AgentSettings
from logix_agent.config import settings as default_settings
from logix_agent.modules.executions.ids import to_uuid
from logix_agent.modules.messaging.models import OutboxEvent
from logix_agent.modules.messaging.redactor import redact_audit_value
from logix_agent.modules.planner.prompts import sanitize_tenant_instructions
from logix_agent.modules.schedules.cron import (
    MAX_ONCE_DELAY_SECONDS,
    MIN_ONCE_LEAD_SECONDS,
    compute_next_run_at,
    parse_run_at,
    validate_cron_expression,
    validate_timezone,
)
from logix_agent.modules.schedules.errors import (
    ScheduleNotFoundError,
    ScheduleQuotaExceededError,
    ScheduleStateError,
    ScheduleValidationError,
)
from logix_agent.modules.schedules.models import (
    SCHEDULE_TASK_MODES,
    SCHEDULE_TYPES,
    AgentSchedule,
    AgentScheduleRun,
)

EVENT_AGENT_SCHEDULE_CREATED = "AgentScheduleCreated"
EVENT_AGENT_SCHEDULE_UPDATED = "AgentScheduleUpdated"
EVENT_AGENT_SCHEDULE_CANCELED = "AgentScheduleCanceled"
EVENT_AGENT_SCHEDULE_RUN_COMPLETED = "AgentScheduleRunCompleted"
EVENT_AGENT_SCHEDULE_RUN_FAILED = "AgentScheduleRunFailed"
AGGREGATE_AGENT_SCHEDULE = "AgentSchedule"


def _now() -> datetime:
    return datetime.now(UTC)


def _json_safe(data: dict[str, Any]) -> dict[str, Any]:
    redacted = redact_audit_value(data)
    return json.loads(json.dumps(redacted, default=str))


def make_dedicated_thread_id(schedule_id: UUID) -> str:
    return f"sched_{schedule_id.hex}"


@dataclass(frozen=True, slots=True)
class ScheduleRecord:
    id: UUID
    tenant_id: UUID
    user_id: UUID
    name: str
    task_mode: str
    prompt: str
    schedule_type: str
    cron_expression: str | None
    run_at: datetime | None
    timezone: str
    status: str
    next_run_at: datetime | None
    last_run_at: datetime | None
    last_run_status: str | None
    last_error_code: str | None
    run_count: int
    max_runs: int | None
    consecutive_failures: int
    dedicated_thread_id: str | None
    version: int
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True, slots=True)
class ScheduleRunRecord:
    id: UUID
    tenant_id: UUID
    schedule_id: UUID
    user_id: UUID
    scheduled_for: datetime
    status: str
    execution_id: UUID | None
    thread_id: str | None
    output_summary: str | None
    error_code: str | None
    error_message_sanitized: str | None
    started_at: datetime
    finished_at: datetime | None
    latency_ms: int | None


@dataclass(frozen=True, slots=True)
class ClaimedScheduleRun:
    run_id: UUID
    schedule: ScheduleRecord
    scheduled_for: datetime
    started_at: datetime
    worker_id: str


@dataclass(frozen=True, slots=True)
class CreateScheduleCommand:
    tenant_id: str | UUID
    user_id: str | UUID
    name: str
    task_mode: str
    prompt: str
    schedule_type: str
    cron_expression: str | None = None
    run_at: str | datetime | None = None
    delay_seconds: int | None = None
    timezone: str | None = None
    max_runs: int | None = None
    schedule_id: UUID | None = None
    correlation_id: str | None = None


@dataclass(frozen=True, slots=True)
class ValidatedScheduleSpec:
    name: str
    task_mode: str
    prompt: str
    schedule_type: str
    cron_expression: str | None
    run_at: datetime | None
    timezone: str
    next_run_at: datetime
    max_runs: int | None


def validate_create_command(
    cmd: CreateScheduleCommand,
    *,
    settings: AgentSettings,
    now_utc: datetime | None = None,
    min_lead_seconds: int = MIN_ONCE_LEAD_SECONDS,
) -> ValidatedScheduleSpec:
    """Validate and normalize a schedule creation command against platform policies."""
    now = now_utc or _now()
    if now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    else:
        now = now.astimezone(UTC)

    name = " ".join((cmd.name or "").split())
    if not name:
        raise ScheduleValidationError("INVALID_SCHEDULE_NAME", "Tên lịch không được để trống.")
    if len(name) > settings.scheduler_max_name_chars:
        raise ScheduleValidationError(
            "INVALID_SCHEDULE_NAME",
            f"Tên lịch không được vượt quá {settings.scheduler_max_name_chars} ký tự.",
        )

    if cmd.task_mode not in SCHEDULE_TASK_MODES:
        raise ScheduleValidationError(
            "INVALID_TASK_MODE",
            f"Chế độ tác vụ không hợp lệ: {cmd.task_mode}.",
        )
    if cmd.schedule_type not in SCHEDULE_TYPES:
        raise ScheduleValidationError(
            "INVALID_SCHEDULE_SPEC",
            f"Loại lịch không hợp lệ: {cmd.schedule_type}.",
        )

    raw_prompt = (cmd.prompt or "").strip()
    if not raw_prompt:
        raise ScheduleValidationError(
            "INVALID_PROMPT", "Nội dung tác vụ hoặc nhắc việc không được để trống."
        )
    if len(raw_prompt) > settings.scheduler_max_prompt_chars:
        raise ScheduleValidationError(
            "INVALID_PROMPT",
            f"Nội dung tác vụ không được vượt quá {settings.scheduler_max_prompt_chars} ký tự.",
        )
    cleaned_prompt = sanitize_tenant_instructions(
        raw_prompt, max_chars=settings.scheduler_max_prompt_chars
    )
    if not cleaned_prompt:
        raise ScheduleValidationError(
            "UNSAFE_PROMPT",
            "Nội dung tác vụ chứa chỉ dẫn không hợp lệ hoặc vi phạm quy tắc an toàn.",
        )

    timezone = (cmd.timezone or settings.default_timezone).strip()
    validate_timezone(timezone)

    if cmd.schedule_type == "ONCE":
        if cmd.cron_expression is not None and cmd.cron_expression.strip():
            raise ScheduleValidationError(
                "INVALID_SCHEDULE_SPEC",
                "Lịch chạy một lần (ONCE) không được truyền cron_expression.",
            )
        has_run_at = cmd.run_at is not None and (
            not isinstance(cmd.run_at, str) or bool(cmd.run_at.strip())
        )
        has_delay = cmd.delay_seconds is not None
        if has_run_at == has_delay:
            raise ScheduleValidationError(
                "INVALID_SCHEDULE_SPEC",
                "Lịch ONCE phải cung cấp đúng một trong hai trường: run_at hoặc delay_seconds.",
            )
        if has_delay:
            assert cmd.delay_seconds is not None
            if (
                cmd.delay_seconds < MIN_ONCE_LEAD_SECONDS
                or cmd.delay_seconds > MAX_ONCE_DELAY_SECONDS
            ):
                raise ScheduleValidationError(
                    "INVALID_DELAY_SECONDS",
                    f"delay_seconds phải nằm trong khoảng từ {MIN_ONCE_LEAD_SECONDS} đến {MAX_ONCE_DELAY_SECONDS} giây.",
                )
            resolved_run_at = now + timedelta(seconds=cmd.delay_seconds)
        else:
            assert cmd.run_at is not None
            parsed_run_at = parse_run_at(cmd.run_at, timezone)
            resolved_run_at = compute_next_run_at(
                schedule_type="ONCE",
                cron_expression=None,
                run_at=parsed_run_at,
                timezone=timezone,
                after_utc=now,
                min_lead_seconds=min_lead_seconds,
            )

        return ValidatedScheduleSpec(
            name=name,
            task_mode=cmd.task_mode,
            prompt=cleaned_prompt,
            schedule_type="ONCE",
            cron_expression=None,
            run_at=resolved_run_at,
            timezone=timezone,
            next_run_at=resolved_run_at,
            max_runs=1,
        )

    # CRON
    if cmd.delay_seconds is not None or (
        cmd.run_at is not None and (not isinstance(cmd.run_at, str) or bool(cmd.run_at.strip()))
    ):
        raise ScheduleValidationError(
            "INVALID_SCHEDULE_SPEC",
            "Lịch định kỳ (CRON) không được truyền run_at hoặc delay_seconds.",
        )
    if not cmd.cron_expression or not cmd.cron_expression.strip():
        raise ScheduleValidationError(
            "INVALID_SCHEDULE_SPEC",
            "Lịch định kỳ (CRON) bắt buộc phải có cron_expression.",
        )
    normalized_cron = validate_cron_expression(
        cmd.cron_expression,
        timezone,
        min_interval_seconds=settings.scheduler_min_interval_seconds,
        now_utc=now,
    )
    if cmd.max_runs is not None and (cmd.max_runs < 1 or cmd.max_runs > 1000):
        raise ScheduleValidationError(
            "INVALID_SCHEDULE_SPEC",
            "max_runs phải nằm trong khoảng từ 1 đến 1000.",
        )
    next_run_at = compute_next_run_at(
        schedule_type="CRON",
        cron_expression=normalized_cron,
        run_at=None,
        timezone=timezone,
        after_utc=now,
    )
    return ValidatedScheduleSpec(
        name=name,
        task_mode=cmd.task_mode,
        prompt=cleaned_prompt,
        schedule_type="CRON",
        cron_expression=normalized_cron,
        run_at=None,
        timezone=timezone,
        next_run_at=next_run_at,
        max_runs=cmd.max_runs,
    )


def _check_quotas(
    *,
    user_active_count: int,
    tenant_active_count: int,
    settings: AgentSettings,
) -> None:
    if user_active_count >= settings.scheduler_max_active_per_user:
        raise ScheduleQuotaExceededError(
            "USER_SCHEDULE_QUOTA_EXCEEDED",
            f"Bạn đã đạt giới hạn tối đa {settings.scheduler_max_active_per_user} lịch đang hoạt động.",
        )
    if tenant_active_count >= settings.scheduler_max_active_per_tenant:
        raise ScheduleQuotaExceededError(
            "TENANT_SCHEDULE_QUOTA_EXCEEDED",
            f"Tổ chức đã đạt giới hạn tối đa {settings.scheduler_max_active_per_tenant} lịch đang hoạt động.",
        )


def _check_expected_version(current_version: int, expected_version: int | None) -> None:
    if expected_version is not None and current_version != expected_version:
        raise ScheduleStateError(
            "VERSION_CONFLICT",
            "Lịch đã bị thay đổi trước đó (phiên bản không khớp). Vui lòng tải lại thông tin mới nhất.",
        )


class ScheduleStore(Protocol):
    settings: AgentSettings

    async def count_user_schedules(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        *,
        active_only: bool = False,
    ) -> int: ...

    async def count_tenant_active_schedules(self, tenant_id: str | UUID) -> int: ...

    async def create(
        self,
        cmd: CreateScheduleCommand,
        *,
        now_utc: datetime | None = None,
        min_lead_seconds: int = MIN_ONCE_LEAD_SECONDS,
    ) -> ScheduleRecord: ...

    async def get(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
    ) -> ScheduleRecord | None: ...

    async def list_for_user(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        *,
        status: str | None = None,
        limit: int = 50,
    ) -> list[ScheduleRecord]: ...

    async def pause(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        expected_version: int | None = None,
        correlation_id: str | None = None,
    ) -> ScheduleRecord: ...

    async def resume(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        expected_version: int | None = None,
        now_utc: datetime | None = None,
        correlation_id: str | None = None,
    ) -> ScheduleRecord: ...

    async def cancel(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        expected_version: int | None = None,
        correlation_id: str | None = None,
    ) -> ScheduleRecord: ...

    async def list_runs(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        limit: int = 20,
    ) -> list[ScheduleRunRecord]: ...

    async def claim_due_schedules(
        self,
        worker_id: str,
        *,
        batch_size: int = 5,
        lease_seconds: int = 120,
        now_utc: datetime | None = None,
    ) -> list[ClaimedScheduleRun]: ...

    async def finalize_run(
        self,
        claim: ClaimedScheduleRun,
        *,
        status: Literal["SUCCEEDED", "FAILED", "TIMED_OUT"],
        output_summary: str | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        execution_id: UUID | None = None,
        disable_schedule: bool = False,
        now_utc: datetime | None = None,
    ) -> None: ...


@dataclass
class _MemSchedule:
    record: ScheduleRecord
    locked_by: str | None = None
    locked_until: datetime | None = None


class InMemoryScheduleStore:
    def __init__(self, *, settings: AgentSettings | None = None) -> None:
        self.settings = settings or default_settings
        self._schedules: dict[tuple[UUID, UUID], _MemSchedule] = {}
        self._runs: dict[tuple[UUID, UUID], list[ScheduleRunRecord]] = {}
        self._lock = Lock()

    async def count_user_schedules(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        *,
        active_only: bool = False,
    ) -> int:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        with self._lock:
            return sum(
                1
                for item in self._schedules.values()
                if item.record.tenant_id == t_uuid
                and item.record.user_id == u_uuid
                and (not active_only or item.record.status == "ACTIVE")
            )

    async def count_tenant_active_schedules(self, tenant_id: str | UUID) -> int:
        t_uuid = to_uuid(tenant_id)
        with self._lock:
            return sum(
                1
                for item in self._schedules.values()
                if item.record.tenant_id == t_uuid and item.record.status == "ACTIVE"
            )

    async def create(
        self,
        cmd: CreateScheduleCommand,
        *,
        now_utc: datetime | None = None,
        min_lead_seconds: int = MIN_ONCE_LEAD_SECONDS,
    ) -> ScheduleRecord:
        t_uuid = to_uuid(cmd.tenant_id)
        u_uuid = to_uuid(cmd.user_id)
        now = now_utc or _now()
        schedule_id = cmd.schedule_id or uuid4()

        with self._lock:
            existing = self._schedules.get((t_uuid, schedule_id))
            if existing is not None:
                if existing.record.user_id != u_uuid:
                    raise ScheduleNotFoundError(
                        "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                    )
                return existing.record

        validated = validate_create_command(
            cmd, settings=self.settings, now_utc=now, min_lead_seconds=min_lead_seconds
        )

        with self._lock:
            existing = self._schedules.get((t_uuid, schedule_id))
            if existing is not None:
                if existing.record.user_id != u_uuid:
                    raise ScheduleNotFoundError(
                        "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                    )
                return existing.record

            user_active = sum(
                1
                for item in self._schedules.values()
                if item.record.tenant_id == t_uuid
                and item.record.user_id == u_uuid
                and item.record.status == "ACTIVE"
            )
            tenant_active = sum(
                1
                for item in self._schedules.values()
                if item.record.tenant_id == t_uuid and item.record.status == "ACTIVE"
            )
            _check_quotas(
                user_active_count=user_active,
                tenant_active_count=tenant_active,
                settings=self.settings,
            )

            record = ScheduleRecord(
                id=schedule_id,
                tenant_id=t_uuid,
                user_id=u_uuid,
                name=validated.name,
                task_mode=validated.task_mode,
                prompt=validated.prompt,
                schedule_type=validated.schedule_type,
                cron_expression=validated.cron_expression,
                run_at=validated.run_at,
                timezone=validated.timezone,
                status="ACTIVE",
                next_run_at=validated.next_run_at,
                last_run_at=None,
                last_run_status=None,
                last_error_code=None,
                run_count=0,
                max_runs=validated.max_runs,
                consecutive_failures=0,
                dedicated_thread_id=make_dedicated_thread_id(schedule_id),
                version=1,
                created_at=now,
                updated_at=now,
            )
            self._schedules[(t_uuid, schedule_id)] = _MemSchedule(record=record)
            return record

    async def get(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
    ) -> ScheduleRecord | None:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        with self._lock:
            item = self._schedules.get((t_uuid, schedule_id))
            if item is None or item.record.user_id != u_uuid:
                return None
            return item.record

    async def list_for_user(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        *,
        status: str | None = None,
        limit: int = 50,
    ) -> list[ScheduleRecord]:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        with self._lock:
            items = [
                item.record
                for item in self._schedules.values()
                if item.record.tenant_id == t_uuid
                and item.record.user_id == u_uuid
                and (status is None or item.record.status == status)
            ]
        items.sort(key=lambda r: (r.created_at, str(r.id)), reverse=True)
        return items[:limit]

    async def pause(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        expected_version: int | None = None,
        correlation_id: str | None = None,
    ) -> ScheduleRecord:
        del correlation_id
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        with self._lock:
            item = self._schedules.get((t_uuid, schedule_id))
            if item is None or item.record.user_id != u_uuid:
                raise ScheduleNotFoundError(
                    "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                )
            rec = item.record
            _check_expected_version(rec.version, expected_version)
            if rec.status != "ACTIVE":
                raise ScheduleStateError(
                    "INVALID_SCHEDULE_STATE",
                    f"Chỉ có thể tạm dừng lịch đang ACTIVE (trạng thái hiện tại: {rec.status}).",
                )
            now = _now()
            updated = replace(
                rec,
                status="PAUSED",
                next_run_at=None,
                version=rec.version + 1,
                updated_at=now,
            )
            item.record = updated
            return updated

    async def resume(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        expected_version: int | None = None,
        now_utc: datetime | None = None,
        correlation_id: str | None = None,
    ) -> ScheduleRecord:
        del correlation_id
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        now = now_utc or _now()
        with self._lock:
            item = self._schedules.get((t_uuid, schedule_id))
            if item is None or item.record.user_id != u_uuid:
                raise ScheduleNotFoundError(
                    "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                )
            rec = item.record
            _check_expected_version(rec.version, expected_version)
            if rec.status not in ("PAUSED", "DISABLED"):
                raise ScheduleStateError(
                    "INVALID_SCHEDULE_STATE",
                    f"Không thể kích hoạt lại lịch ở trạng thái {rec.status}.",
                )

            user_active = sum(
                1
                for other in self._schedules.values()
                if other.record.tenant_id == t_uuid
                and other.record.user_id == u_uuid
                and other.record.status == "ACTIVE"
            )
            tenant_active = sum(
                1
                for other in self._schedules.values()
                if other.record.tenant_id == t_uuid and other.record.status == "ACTIVE"
            )
            _check_quotas(
                user_active_count=user_active,
                tenant_active_count=tenant_active,
                settings=self.settings,
            )

            next_run_at = compute_next_run_at(
                schedule_type=rec.schedule_type,
                cron_expression=rec.cron_expression,
                run_at=rec.run_at,
                timezone=rec.timezone,
                after_utc=now,
                min_lead_seconds=0,
            )
            updated = replace(
                rec,
                status="ACTIVE",
                next_run_at=next_run_at,
                consecutive_failures=0,
                last_error_code=None,
                version=rec.version + 1,
                updated_at=now,
            )
            item.record = updated
            return updated

    async def cancel(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        expected_version: int | None = None,
        correlation_id: str | None = None,
    ) -> ScheduleRecord:
        del correlation_id
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        with self._lock:
            item = self._schedules.get((t_uuid, schedule_id))
            if item is None or item.record.user_id != u_uuid:
                raise ScheduleNotFoundError(
                    "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                )
            rec = item.record
            _check_expected_version(rec.version, expected_version)
            if rec.status in ("CANCELED", "COMPLETED"):
                raise ScheduleStateError(
                    "INVALID_SCHEDULE_STATE",
                    f"Lịch đã ở trạng thái kết thúc ({rec.status}).",
                )
            now = _now()
            updated = replace(
                rec,
                status="CANCELED",
                next_run_at=None,
                version=rec.version + 1,
                updated_at=now,
            )
            item.record = updated
            return updated

    async def list_runs(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        limit: int = 20,
    ) -> list[ScheduleRunRecord]:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        with self._lock:
            item = self._schedules.get((t_uuid, schedule_id))
            if item is None or item.record.user_id != u_uuid:
                raise ScheduleNotFoundError(
                    "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                )
            runs = list(self._runs.get((t_uuid, schedule_id), []))
        runs.sort(key=lambda r: r.scheduled_for, reverse=True)
        return runs[:limit]

    # Helper useful in tests to seed run history cleanly.
    def add_run_record(self, run: ScheduleRunRecord) -> None:
        with self._lock:
            key = (run.tenant_id, run.schedule_id)
            self._runs.setdefault(key, []).append(run)

    async def claim_due_schedules(
        self,
        worker_id: str,
        *,
        batch_size: int = 5,
        lease_seconds: int = 120,
        now_utc: datetime | None = None,
    ) -> list[ClaimedScheduleRun]:
        now = now_utc or _now()
        if now.tzinfo is None:
            now = now.replace(tzinfo=UTC)
        else:
            now = now.astimezone(UTC)
        lease_until = now + timedelta(seconds=lease_seconds)
        claimed: list[ClaimedScheduleRun] = []

        with self._lock:
            candidates = [
                item
                for item in self._schedules.values()
                if item.record.status == "ACTIVE"
                and item.record.next_run_at is not None
                and item.record.next_run_at <= now
                and (item.locked_until is None or item.locked_until <= now)
            ]
            candidates.sort(
                key=lambda item: (item.record.next_run_at or now, str(item.record.id))
            )

            for item in candidates[: max(0, batch_size)]:
                rec = item.record
                assert rec.next_run_at is not None
                scheduled_for = rec.next_run_at
                existing_runs = self._runs.get((rec.tenant_id, rec.id), [])
                if any(r.scheduled_for == scheduled_for for r in existing_runs):
                    continue

                item.locked_by = worker_id
                item.locked_until = lease_until
                run_id = uuid4()
                run = ScheduleRunRecord(
                    id=run_id,
                    tenant_id=rec.tenant_id,
                    schedule_id=rec.id,
                    user_id=rec.user_id,
                    scheduled_for=scheduled_for,
                    status="RUNNING",
                    execution_id=None,
                    thread_id=rec.dedicated_thread_id,
                    output_summary=None,
                    error_code=None,
                    error_message_sanitized=None,
                    started_at=now,
                    finished_at=None,
                    latency_ms=None,
                )
                self._runs.setdefault((rec.tenant_id, rec.id), []).append(run)
                claimed.append(
                    ClaimedScheduleRun(
                        run_id=run_id,
                        schedule=rec,
                        scheduled_for=scheduled_for,
                        started_at=now,
                        worker_id=worker_id,
                    )
                )
        return claimed

    async def finalize_run(
        self,
        claim: ClaimedScheduleRun,
        *,
        status: Literal["SUCCEEDED", "FAILED", "TIMED_OUT"],
        output_summary: str | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        execution_id: UUID | None = None,
        disable_schedule: bool = False,
        now_utc: datetime | None = None,
    ) -> None:
        now = now_utc or _now()
        if now.tzinfo is None:
            now = now.replace(tzinfo=UTC)
        else:
            now = now.astimezone(UTC)
        latency_ms = max(0, int((now - claim.started_at).total_seconds() * 1000))
        key = (claim.schedule.tenant_id, claim.schedule.id)

        with self._lock:
            runs = self._runs.get(key, [])
            for idx, r in enumerate(runs):
                if r.id == claim.run_id:
                    runs[idx] = replace(
                        r,
                        status=status,
                        execution_id=execution_id,
                        thread_id=claim.schedule.dedicated_thread_id,
                        output_summary=output_summary,
                        error_code=error_code,
                        error_message_sanitized=error_message,
                        finished_at=now,
                        latency_ms=latency_ms,
                    )
                    break

            item = self._schedules.get(key)
            if item is None:
                return
            item.locked_by = None
            item.locked_until = None
            rec = item.record
            new_run_count = rec.run_count + (1 if status == "SUCCEEDED" else 0)
            new_failures = 0 if status == "SUCCEEDED" else rec.consecutive_failures + 1

            if disable_schedule:
                new_status = "DISABLED"
                next_run_at = None
            elif rec.schedule_type == "ONCE" or (
                rec.max_runs is not None and new_run_count >= rec.max_runs
            ):
                new_status = "COMPLETED"
                next_run_at = None
            else:
                new_status = "ACTIVE"
                next_run_at = compute_next_run_at(
                    schedule_type="CRON",
                    cron_expression=rec.cron_expression,
                    run_at=None,
                    timezone=rec.timezone,
                    after_utc=now,
                )

            item.record = replace(
                rec,
                status=new_status,
                next_run_at=next_run_at,
                last_run_at=now,
                last_run_status=status,
                last_error_code=error_code if status != "SUCCEEDED" else None,
                run_count=new_run_count,
                consecutive_failures=new_failures,
                version=rec.version + 1,
                updated_at=now,
            )


def _to_schedule_record(row: AgentSchedule) -> ScheduleRecord:
    return ScheduleRecord(
        id=row.id,
        tenant_id=row.tenant_id,
        user_id=row.user_id,
        name=row.name,
        task_mode=row.task_mode,
        prompt=row.prompt,
        schedule_type=row.schedule_type,
        cron_expression=row.cron_expression,
        run_at=row.run_at,
        timezone=row.timezone,
        status=row.status,
        next_run_at=row.next_run_at,
        last_run_at=row.last_run_at,
        last_run_status=row.last_run_status,
        last_error_code=row.last_error_code,
        run_count=row.run_count,
        max_runs=row.max_runs,
        consecutive_failures=row.consecutive_failures,
        dedicated_thread_id=row.dedicated_thread_id,
        version=int(row.version),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _to_run_record(row: AgentScheduleRun) -> ScheduleRunRecord:
    return ScheduleRunRecord(
        id=row.id,
        tenant_id=row.tenant_id,
        schedule_id=row.schedule_id,
        user_id=row.user_id,
        scheduled_for=row.scheduled_for,
        status=row.status,
        execution_id=row.execution_id,
        thread_id=row.thread_id,
        output_summary=row.output_summary,
        error_code=row.error_code,
        error_message_sanitized=row.error_message_sanitized,
        started_at=row.started_at,
        finished_at=row.finished_at,
        latency_ms=row.latency_ms,
    )


def _outbox_event(
    *,
    tenant_id: UUID,
    user_id: UUID,
    schedule: AgentSchedule,
    event_type: str,
    correlation_id: str | None,
    occurred_at: datetime,
    extra_payload: dict[str, Any] | None = None,
) -> OutboxEvent:
    corr_uuid = to_uuid(correlation_id) if correlation_id else uuid4()
    payload: dict[str, Any] = {
        "actorId": str(user_id),
        "scheduleId": str(schedule.id),
        "userId": str(user_id),
        "name": schedule.name,
        "taskMode": schedule.task_mode,
        "scheduleType": schedule.schedule_type,
        "status": schedule.status,
        "timezone": schedule.timezone,
        "nextRunAt": schedule.next_run_at.isoformat() if schedule.next_run_at else None,
    }
    if extra_payload:
        payload.update(extra_payload)
    return OutboxEvent(
        id=uuid4(),
        tenant_id=tenant_id,
        event_type=event_type,
        event_version=1,
        aggregate_type=AGGREGATE_AGENT_SCHEDULE,
        aggregate_id=schedule.id,
        aggregate_version=int(schedule.version),
        correlation_id=corr_uuid,
        causation_id=corr_uuid,
        payload=_json_safe(payload),
        occurred_at=occurred_at,
        next_attempt_at=occurred_at,
    )


class SqlAlchemyScheduleStore:
    def __init__(
        self,
        session_factory: async_sessionmaker[AsyncSession],
        *,
        settings: AgentSettings | None = None,
    ) -> None:
        self._session_factory = session_factory
        self.settings = settings or default_settings

    async def count_user_schedules(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        *,
        active_only: bool = False,
    ) -> int:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        stmt = (
            select(func.count())
            .select_from(AgentSchedule)
            .where(
                AgentSchedule.tenant_id == t_uuid,
                AgentSchedule.user_id == u_uuid,
                AgentSchedule.deleted_at.is_(None),
            )
        )
        if active_only:
            stmt = stmt.where(AgentSchedule.status == "ACTIVE")
        async with self._session_factory() as session:
            result = await session.scalar(stmt)
            return int(result or 0)

    async def count_tenant_active_schedules(self, tenant_id: str | UUID) -> int:
        t_uuid = to_uuid(tenant_id)
        stmt = (
            select(func.count())
            .select_from(AgentSchedule)
            .where(
                AgentSchedule.tenant_id == t_uuid,
                AgentSchedule.status == "ACTIVE",
                AgentSchedule.deleted_at.is_(None),
            )
        )
        async with self._session_factory() as session:
            result = await session.scalar(stmt)
            return int(result or 0)

    async def create(
        self,
        cmd: CreateScheduleCommand,
        *,
        now_utc: datetime | None = None,
        min_lead_seconds: int = MIN_ONCE_LEAD_SECONDS,
    ) -> ScheduleRecord:
        t_uuid = to_uuid(cmd.tenant_id)
        u_uuid = to_uuid(cmd.user_id)
        now = now_utc or _now()
        schedule_id = cmd.schedule_id or uuid4()

        validated = validate_create_command(
            cmd, settings=self.settings, now_utc=now, min_lead_seconds=min_lead_seconds
        )

        async with self._session_factory() as session:
            async with session.begin():
                existing = await session.scalar(
                    select(AgentSchedule).where(
                        AgentSchedule.tenant_id == t_uuid,
                        AgentSchedule.id == schedule_id,
                        AgentSchedule.deleted_at.is_(None),
                    )
                )
                if existing is not None:
                    if existing.user_id != u_uuid:
                        raise ScheduleNotFoundError(
                            "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                        )
                    return _to_schedule_record(existing)

                user_active = int(
                    await session.scalar(
                        select(func.count())
                        .select_from(AgentSchedule)
                        .where(
                            AgentSchedule.tenant_id == t_uuid,
                            AgentSchedule.user_id == u_uuid,
                            AgentSchedule.status == "ACTIVE",
                            AgentSchedule.deleted_at.is_(None),
                        )
                    )
                    or 0
                )
                tenant_active = int(
                    await session.scalar(
                        select(func.count())
                        .select_from(AgentSchedule)
                        .where(
                            AgentSchedule.tenant_id == t_uuid,
                            AgentSchedule.status == "ACTIVE",
                            AgentSchedule.deleted_at.is_(None),
                        )
                    )
                    or 0
                )
                _check_quotas(
                    user_active_count=user_active,
                    tenant_active_count=tenant_active,
                    settings=self.settings,
                )

                row = AgentSchedule(
                    id=schedule_id,
                    tenant_id=t_uuid,
                    user_id=u_uuid,
                    name=validated.name,
                    task_mode=validated.task_mode,
                    prompt=validated.prompt,
                    schedule_type=validated.schedule_type,
                    cron_expression=validated.cron_expression,
                    run_at=validated.run_at,
                    timezone=validated.timezone,
                    status="ACTIVE",
                    next_run_at=validated.next_run_at,
                    run_count=0,
                    max_runs=validated.max_runs,
                    consecutive_failures=0,
                    dedicated_thread_id=make_dedicated_thread_id(schedule_id),
                    version=1,
                    created_at=now,
                    updated_at=now,
                )
                session.add(row)
                await session.flush()
                session.add(
                    _outbox_event(
                        tenant_id=t_uuid,
                        user_id=u_uuid,
                        schedule=row,
                        event_type=EVENT_AGENT_SCHEDULE_CREATED,
                        correlation_id=cmd.correlation_id,
                        occurred_at=now,
                    )
                )
            await session.refresh(row)
            return _to_schedule_record(row)

    async def get(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
    ) -> ScheduleRecord | None:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        stmt = select(AgentSchedule).where(
            AgentSchedule.tenant_id == t_uuid,
            AgentSchedule.user_id == u_uuid,
            AgentSchedule.id == schedule_id,
            AgentSchedule.deleted_at.is_(None),
        )
        async with self._session_factory() as session:
            row = await session.scalar(stmt)
            return _to_schedule_record(row) if row is not None else None

    async def list_for_user(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        *,
        status: str | None = None,
        limit: int = 50,
    ) -> list[ScheduleRecord]:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        stmt = select(AgentSchedule).where(
            AgentSchedule.tenant_id == t_uuid,
            AgentSchedule.user_id == u_uuid,
            AgentSchedule.deleted_at.is_(None),
        )
        if status is not None:
            stmt = stmt.where(AgentSchedule.status == status)
        stmt = stmt.order_by(AgentSchedule.created_at.desc(), AgentSchedule.id.desc()).limit(limit)
        async with self._session_factory() as session:
            rows = (await session.scalars(stmt)).all()
            return [_to_schedule_record(r) for r in rows]

    async def pause(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        expected_version: int | None = None,
        correlation_id: str | None = None,
    ) -> ScheduleRecord:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        now = _now()
        async with self._session_factory() as session:
            async with session.begin():
                row = await session.scalar(
                    select(AgentSchedule)
                    .where(
                        AgentSchedule.tenant_id == t_uuid,
                        AgentSchedule.user_id == u_uuid,
                        AgentSchedule.id == schedule_id,
                        AgentSchedule.deleted_at.is_(None),
                    )
                    .with_for_update()
                )
                if row is None:
                    raise ScheduleNotFoundError(
                        "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                    )
                _check_expected_version(int(row.version), expected_version)
                if row.status != "ACTIVE":
                    raise ScheduleStateError(
                        "INVALID_SCHEDULE_STATE",
                        f"Chỉ có thể tạm dừng lịch đang ACTIVE (trạng thái hiện tại: {row.status}).",
                    )
                row.status = "PAUSED"
                row.next_run_at = None
                row.updated_at = now
                row.version = int(row.version) + 1
                await session.flush()
                session.add(
                    _outbox_event(
                        tenant_id=t_uuid,
                        user_id=u_uuid,
                        schedule=row,
                        event_type=EVENT_AGENT_SCHEDULE_UPDATED,
                        correlation_id=correlation_id,
                        occurred_at=now,
                        extra_payload={"action": "PAUSE"},
                    )
                )
            await session.refresh(row)
            return _to_schedule_record(row)

    async def resume(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        expected_version: int | None = None,
        now_utc: datetime | None = None,
        correlation_id: str | None = None,
    ) -> ScheduleRecord:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        now = now_utc or _now()
        async with self._session_factory() as session:
            async with session.begin():
                row = await session.scalar(
                    select(AgentSchedule)
                    .where(
                        AgentSchedule.tenant_id == t_uuid,
                        AgentSchedule.user_id == u_uuid,
                        AgentSchedule.id == schedule_id,
                        AgentSchedule.deleted_at.is_(None),
                    )
                    .with_for_update()
                )
                if row is None:
                    raise ScheduleNotFoundError(
                        "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                    )
                _check_expected_version(int(row.version), expected_version)
                if row.status not in ("PAUSED", "DISABLED"):
                    raise ScheduleStateError(
                        "INVALID_SCHEDULE_STATE",
                        f"Không thể kích hoạt lại lịch ở trạng thái {row.status}.",
                    )

                user_active = int(
                    await session.scalar(
                        select(func.count())
                        .select_from(AgentSchedule)
                        .where(
                            AgentSchedule.tenant_id == t_uuid,
                            AgentSchedule.user_id == u_uuid,
                            AgentSchedule.status == "ACTIVE",
                            AgentSchedule.deleted_at.is_(None),
                        )
                    )
                    or 0
                )
                tenant_active = int(
                    await session.scalar(
                        select(func.count())
                        .select_from(AgentSchedule)
                        .where(
                            AgentSchedule.tenant_id == t_uuid,
                            AgentSchedule.status == "ACTIVE",
                            AgentSchedule.deleted_at.is_(None),
                        )
                    )
                    or 0
                )
                _check_quotas(
                    user_active_count=user_active,
                    tenant_active_count=tenant_active,
                    settings=self.settings,
                )

                next_run_at = compute_next_run_at(
                    schedule_type=row.schedule_type,
                    cron_expression=row.cron_expression,
                    run_at=row.run_at,
                    timezone=row.timezone,
                    after_utc=now,
                    min_lead_seconds=0,
                )
                row.status = "ACTIVE"
                row.next_run_at = next_run_at
                row.consecutive_failures = 0
                row.last_error_code = None
                row.updated_at = now
                row.version = int(row.version) + 1
                await session.flush()
                session.add(
                    _outbox_event(
                        tenant_id=t_uuid,
                        user_id=u_uuid,
                        schedule=row,
                        event_type=EVENT_AGENT_SCHEDULE_UPDATED,
                        correlation_id=correlation_id,
                        occurred_at=now,
                        extra_payload={"action": "RESUME"},
                    )
                )
            await session.refresh(row)
            return _to_schedule_record(row)

    async def cancel(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        expected_version: int | None = None,
        correlation_id: str | None = None,
    ) -> ScheduleRecord:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        now = _now()
        async with self._session_factory() as session:
            async with session.begin():
                row = await session.scalar(
                    select(AgentSchedule)
                    .where(
                        AgentSchedule.tenant_id == t_uuid,
                        AgentSchedule.user_id == u_uuid,
                        AgentSchedule.id == schedule_id,
                        AgentSchedule.deleted_at.is_(None),
                    )
                    .with_for_update()
                )
                if row is None:
                    raise ScheduleNotFoundError(
                        "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                    )
                _check_expected_version(int(row.version), expected_version)
                if row.status in ("CANCELED", "COMPLETED"):
                    raise ScheduleStateError(
                        "INVALID_SCHEDULE_STATE",
                        f"Lịch đã ở trạng thái kết thúc ({row.status}).",
                    )
                row.status = "CANCELED"
                row.next_run_at = None
                row.updated_at = now
                row.version = int(row.version) + 1
                await session.flush()
                session.add(
                    _outbox_event(
                        tenant_id=t_uuid,
                        user_id=u_uuid,
                        schedule=row,
                        event_type=EVENT_AGENT_SCHEDULE_CANCELED,
                        correlation_id=correlation_id,
                        occurred_at=now,
                    )
                )
            await session.refresh(row)
            return _to_schedule_record(row)

    async def list_runs(
        self,
        tenant_id: str | UUID,
        user_id: str | UUID,
        schedule_id: UUID,
        *,
        limit: int = 20,
    ) -> list[ScheduleRunRecord]:
        t_uuid, u_uuid = to_uuid(tenant_id), to_uuid(user_id)
        async with self._session_factory() as session:
            owner_check = await session.scalar(
                select(AgentSchedule.id).where(
                    AgentSchedule.tenant_id == t_uuid,
                    AgentSchedule.user_id == u_uuid,
                    AgentSchedule.id == schedule_id,
                    AgentSchedule.deleted_at.is_(None),
                )
            )
            if owner_check is None:
                raise ScheduleNotFoundError(
                    "SCHEDULE_NOT_FOUND", "Không tìm thấy lịch được yêu cầu."
                )
            stmt = (
                select(AgentScheduleRun)
                .where(
                    AgentScheduleRun.tenant_id == t_uuid,
                    AgentScheduleRun.schedule_id == schedule_id,
                    AgentScheduleRun.deleted_at.is_(None),
                )
                .order_by(AgentScheduleRun.scheduled_for.desc(), AgentScheduleRun.id.desc())
                .limit(limit)
            )
            rows = (await session.scalars(stmt)).all()
            return [_to_run_record(r) for r in rows]

    async def claim_due_schedules(
        self,
        worker_id: str,
        *,
        batch_size: int = 5,
        lease_seconds: int = 120,
        now_utc: datetime | None = None,
    ) -> list[ClaimedScheduleRun]:
        now = now_utc or _now()
        if now.tzinfo is None:
            now = now.replace(tzinfo=UTC)
        else:
            now = now.astimezone(UTC)
        lease_until = now + timedelta(seconds=lease_seconds)
        claimed: list[ClaimedScheduleRun] = []

        async with self._session_factory() as session:
            async with session.begin():
                stmt = (
                    select(AgentSchedule)
                    .where(
                        AgentSchedule.status == "ACTIVE",
                        AgentSchedule.deleted_at.is_(None),
                        AgentSchedule.next_run_at.is_not(None),
                        AgentSchedule.next_run_at <= now,
                        or_(
                            AgentSchedule.locked_until.is_(None),
                            AgentSchedule.locked_until <= now,
                        ),
                    )
                    .order_by(AgentSchedule.next_run_at.asc(), AgentSchedule.id.asc())
                    .limit(max(0, batch_size))
                    .with_for_update(skip_locked=True)
                )
                rows = (await session.scalars(stmt)).all()
                for row in rows:
                    assert row.next_run_at is not None
                    scheduled_for = row.next_run_at
                    run_id = uuid4()
                    try:
                        async with session.begin_nested():
                            session.add(
                                AgentScheduleRun(
                                    id=run_id,
                                    tenant_id=row.tenant_id,
                                    schedule_id=row.id,
                                    user_id=row.user_id,
                                    scheduled_for=scheduled_for,
                                    status="RUNNING",
                                    thread_id=row.dedicated_thread_id,
                                    started_at=now,
                                    worker_id=worker_id,
                                    created_at=now,
                                    updated_at=now,
                                )
                            )
                            await session.flush()
                    except IntegrityError:
                        continue

                    row.locked_by = worker_id
                    row.locked_until = lease_until
                    row.updated_at = now
                    claimed.append(
                        ClaimedScheduleRun(
                            run_id=run_id,
                            schedule=_to_schedule_record(row),
                            scheduled_for=scheduled_for,
                            started_at=now,
                            worker_id=worker_id,
                        )
                    )
        return claimed

    async def finalize_run(
        self,
        claim: ClaimedScheduleRun,
        *,
        status: Literal["SUCCEEDED", "FAILED", "TIMED_OUT"],
        output_summary: str | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        execution_id: UUID | None = None,
        disable_schedule: bool = False,
        now_utc: datetime | None = None,
    ) -> None:
        now = now_utc or _now()
        if now.tzinfo is None:
            now = now.replace(tzinfo=UTC)
        else:
            now = now.astimezone(UTC)
        latency_ms = max(0, int((now - claim.started_at).total_seconds() * 1000))
        t_uuid = claim.schedule.tenant_id
        s_id = claim.schedule.id

        async with self._session_factory() as session:
            async with session.begin():
                run_row = await session.scalar(
                    select(AgentScheduleRun).where(
                        AgentScheduleRun.tenant_id == t_uuid,
                        AgentScheduleRun.id == claim.run_id,
                    )
                )
                if run_row is not None:
                    run_row.status = status
                    run_row.execution_id = execution_id
                    run_row.thread_id = claim.schedule.dedicated_thread_id
                    run_row.output_summary = output_summary
                    run_row.error_code = error_code
                    run_row.error_message_sanitized = error_message
                    run_row.finished_at = now
                    run_row.latency_ms = latency_ms
                    run_row.updated_at = now

                row = await session.scalar(
                    select(AgentSchedule)
                    .where(
                        AgentSchedule.tenant_id == t_uuid,
                        AgentSchedule.id == s_id,
                        AgentSchedule.deleted_at.is_(None),
                    )
                    .with_for_update()
                )
                if row is None:
                    return

                new_run_count = row.run_count + (1 if status == "SUCCEEDED" else 0)
                new_failures = 0 if status == "SUCCEEDED" else row.consecutive_failures + 1

                if disable_schedule:
                    row.status = "DISABLED"
                    row.next_run_at = None
                elif row.schedule_type == "ONCE" or (
                    row.max_runs is not None and new_run_count >= row.max_runs
                ):
                    row.status = "COMPLETED"
                    row.next_run_at = None
                else:
                    row.status = "ACTIVE"
                    row.next_run_at = compute_next_run_at(
                        schedule_type="CRON",
                        cron_expression=row.cron_expression,
                        run_at=None,
                        timezone=row.timezone,
                        after_utc=now,
                    )

                row.locked_by = None
                row.locked_until = None
                row.last_run_at = now
                row.last_run_status = status
                row.last_error_code = error_code if status != "SUCCEEDED" else None
                row.run_count = new_run_count
                row.consecutive_failures = new_failures
                row.updated_at = now
                row.version = int(row.version) + 1
                await session.flush()

                event_type = (
                    EVENT_AGENT_SCHEDULE_RUN_COMPLETED
                    if status == "SUCCEEDED"
                    else EVENT_AGENT_SCHEDULE_RUN_FAILED
                )
                trimmed_summary = (
                    output_summary[:1000] if isinstance(output_summary, str) else None
                )
                session.add(
                    _outbox_event(
                        tenant_id=t_uuid,
                        user_id=row.user_id,
                        schedule=row,
                        event_type=event_type,
                        correlation_id=str(execution_id or claim.run_id),
                        occurred_at=now,
                        extra_payload={
                            "runId": str(claim.run_id),
                            "scheduleName": row.name,
                            "threadId": row.dedicated_thread_id,
                            "outputSummary": trimmed_summary,
                            "errorCode": error_code,
                            "scheduledFor": claim.scheduled_for.isoformat(),
                            "finishedAt": now.isoformat(),
                        },
                    )
                )
