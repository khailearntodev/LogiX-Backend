"""Cron parsing, timezone validation, interval guardrails, and next-run calculation."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from croniter import (
    CroniterBadCronError,
    CroniterBadDateError,
    CroniterNotAlphaError,
    CroniterUnsupportedSyntaxError,
    croniter,
)

_CRONITER_ERRORS = (
    CroniterBadCronError,
    CroniterBadDateError,
    CroniterNotAlphaError,
    CroniterUnsupportedSyntaxError,
    ValueError,
    KeyError,
    TypeError,
)

from logix_agent.modules.schedules.errors import ScheduleValidationError

MIN_ONCE_LEAD_SECONDS = 30
MAX_ONCE_DELAY_SECONDS = 30 * 24 * 3600  # 30 days
INTERVAL_CHECK_SAMPLES = 5


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def validate_timezone(tz_name: str) -> ZoneInfo:
    """Validate an IANA timezone name and return its ZoneInfo instance."""
    cleaned = (tz_name or "").strip()
    if not cleaned:
        raise ScheduleValidationError("INVALID_TIMEZONE", "Múi giờ không được để trống.")
    try:
        return ZoneInfo(cleaned)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ScheduleValidationError(
            "INVALID_TIMEZONE", f"Múi giờ không hợp lệ: {cleaned}."
        ) from exc


def validate_cron_expression(
    expr: str,
    tz_name: str,
    *,
    min_interval_seconds: int = 300,
    now_utc: datetime | None = None,
) -> str:
    """Validate a 5-field cron expression and enforce minimum interval between runs."""
    tz = validate_timezone(tz_name)
    normalized = " ".join((expr or "").split())
    parts = normalized.split(" ")
    if len(parts) != 5 or not croniter.is_valid(normalized):
        raise ScheduleValidationError(
            "INVALID_CRON",
            "Biểu thức cron phải gồm đúng 5 trường hợp lệ (phút giờ ngày tháng thứ).",
        )

    base_utc = _ensure_utc(now_utc or datetime.now(UTC))
    base_local = base_utc.astimezone(tz)
    try:
        it = croniter(normalized, base_local)
        fire_times: list[datetime] = []
        for _ in range(INTERVAL_CHECK_SAMPLES + 1):
            nxt = it.get_next(datetime)
            if nxt.tzinfo is None:
                nxt = nxt.replace(tzinfo=tz)
            fire_times.append(nxt.astimezone(UTC))
    except _CRONITER_ERRORS as exc:
        raise ScheduleValidationError(
            "INVALID_CRON", f"Biểu thức cron không hợp lệ: {normalized}."
        ) from exc

    for prev_dt, next_dt in zip(fire_times, fire_times[1:], strict=False):
        gap = (next_dt - prev_dt).total_seconds()
        if gap < min_interval_seconds:
            min_minutes = max(1, min_interval_seconds // 60)
            raise ScheduleValidationError(
                "CRON_INTERVAL_TOO_SHORT",
                f"Khoảng cách giữa hai lần chạy liên tiếp phải từ {min_minutes} phút trở lên.",
            )

    return normalized


def parse_run_at(raw_run_at: str | datetime, tz_name: str) -> datetime:
    """Parse an ISO-8601 string or datetime into a UTC-aware datetime."""
    tz = validate_timezone(tz_name)
    if isinstance(raw_run_at, datetime):
        dt = raw_run_at
    elif isinstance(raw_run_at, str):
        cleaned = raw_run_at.strip()
        if not cleaned:
            raise ScheduleValidationError("INVALID_RUN_AT", "Thời điểm chạy không được để trống.")
        if cleaned.endswith(("Z", "z")):
            cleaned = cleaned[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(cleaned)
        except ValueError as exc:
            raise ScheduleValidationError(
                "INVALID_RUN_AT",
                "Thời điểm chạy phải đúng định dạng ISO-8601 (ví dụ: 2026-12-01T16:00:00+07:00).",
            ) from exc
    else:
        raise ScheduleValidationError("INVALID_RUN_AT", "Thời điểm chạy không hợp lệ.")

    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=tz)
    return dt.astimezone(UTC)


def compute_next_run_at(
    *,
    schedule_type: str,
    cron_expression: str | None,
    run_at: datetime | None,
    timezone: str,
    after_utc: datetime,
    min_lead_seconds: int = MIN_ONCE_LEAD_SECONDS,
) -> datetime:
    """Compute the next UTC trigger timestamp strictly after ``after_utc`` (coalescing misfires)."""
    tz = validate_timezone(timezone)
    base_utc = _ensure_utc(after_utc)

    if schedule_type == "ONCE":
        if run_at is None:
            raise ScheduleValidationError(
                "INVALID_SCHEDULE_SPEC", "Lịch chạy một lần bắt buộc phải có thời điểm chạy."
            )
        run_utc = run_at.replace(tzinfo=tz).astimezone(UTC) if run_at.tzinfo is None else run_at.astimezone(UTC)
        if min_lead_seconds > 0:
            if run_utc < base_utc + timedelta(seconds=min_lead_seconds):
                raise ScheduleValidationError(
                    "RUN_AT_IN_PAST",
                    f"Thời điểm chạy phải ở tương lai tối thiểu {min_lead_seconds} giây.",
                )
        elif run_utc <= base_utc:
            raise ScheduleValidationError(
                "RUN_AT_IN_PAST",
                "Thời điểm chạy phải ở trong tương lai.",
            )
        return run_utc

    if schedule_type == "CRON":
        if not cron_expression:
            raise ScheduleValidationError(
                "INVALID_SCHEDULE_SPEC", "Lịch định kỳ bắt buộc phải có biểu thức cron."
            )
        normalized = " ".join(cron_expression.split())
        if len(normalized.split(" ")) != 5 or not croniter.is_valid(normalized):
            raise ScheduleValidationError(
                "INVALID_CRON",
                "Biểu thức cron phải gồm đúng 5 trường hợp lệ (phút giờ ngày tháng thứ).",
            )
        base_local = base_utc.astimezone(tz)
        try:
            it = croniter(normalized, base_local)
            nxt = it.get_next(datetime)
            if nxt.tzinfo is None:
                nxt = nxt.replace(tzinfo=tz)
            nxt_utc = nxt.astimezone(UTC)
            if nxt_utc <= base_utc:
                nxt2 = it.get_next(datetime)
                if nxt2.tzinfo is None:
                    nxt2 = nxt2.replace(tzinfo=tz)
                nxt_utc = nxt2.astimezone(UTC)
        except _CRONITER_ERRORS as exc:
            raise ScheduleValidationError(
                "INVALID_CRON", f"Biểu thức cron không hợp lệ: {normalized}."
            ) from exc
        return nxt_utc

    raise ScheduleValidationError("INVALID_SCHEDULE_SPEC", f"Loại lịch không hợp lệ: {schedule_type}.")


def preview_next_runs(
    *,
    schedule_type: str,
    cron_expression: str | None,
    run_at: datetime | None,
    timezone: str,
    after_utc: datetime,
    count: int = 3,
    max_runs: int | None = None,
) -> list[datetime]:
    """Return upcoming trigger datetimes in the schedule's local timezone."""
    tz = validate_timezone(timezone)
    limit = max(0, count)
    if max_runs is not None:
        limit = min(limit, max(0, max_runs))
    if limit == 0:
        return []

    base_utc = _ensure_utc(after_utc)
    if schedule_type == "ONCE":
        if run_at is None:
            return []
        run_utc = run_at.replace(tzinfo=tz).astimezone(UTC) if run_at.tzinfo is None else run_at.astimezone(UTC)
        return [run_utc.astimezone(tz)]

    if schedule_type == "CRON":
        if not cron_expression:
            return []
        normalized = " ".join(cron_expression.split())
        results: list[datetime] = []
        cursor_utc = base_utc
        for _ in range(limit):
            next_utc = compute_next_run_at(
                schedule_type="CRON",
                cron_expression=normalized,
                run_at=None,
                timezone=timezone,
                after_utc=cursor_utc,
            )
            results.append(next_utc.astimezone(tz))
            cursor_utc = next_utc
        return results

    raise ScheduleValidationError("INVALID_SCHEDULE_SPEC", f"Loại lịch không hợp lệ: {schedule_type}.")
