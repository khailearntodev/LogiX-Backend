"""Unit tests for cron parsing, timezone handling, interval guardrails, and misfire coalescing."""

from __future__ import annotations

from datetime import UTC, datetime
from zoneinfo import ZoneInfo

import pytest

from logix_agent.modules.schedules.cron import (
    compute_next_run_at,
    parse_run_at,
    preview_next_runs,
    validate_cron_expression,
    validate_timezone,
)
from logix_agent.modules.schedules.errors import ScheduleValidationError


def test_validate_timezone_accepts_valid_and_rejects_invalid() -> None:
    tz = validate_timezone("Asia/Ho_Chi_Minh")
    assert tz == ZoneInfo("Asia/Ho_Chi_Minh")
    assert validate_timezone("UTC") == ZoneInfo("UTC")

    with pytest.raises(ScheduleValidationError) as exc:
        validate_timezone("Mars/Olympus")
    assert exc.value.code == "INVALID_TIMEZONE"

    with pytest.raises(ScheduleValidationError) as empty_exc:
        validate_timezone("   ")
    assert empty_exc.value.code == "INVALID_TIMEZONE"


def test_validate_cron_expression_accepts_valid_5_field_and_rejects_invalid() -> None:
    now = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
    assert validate_cron_expression("  0   8  *  *  1  ", "Asia/Ho_Chi_Minh", now_utc=now) == "0 8 * * 1"
    assert validate_cron_expression("*/15 * * * *", "UTC", now_utc=now) == "*/15 * * * *"
    assert validate_cron_expression("*/5 * * * *", "Asia/Ho_Chi_Minh", now_utc=now) == "*/5 * * * *"

    for bad_expr in ("* * * * * *", "@daily", "61 * * * *", "not a cron", ""):
        with pytest.raises(ScheduleValidationError) as exc:
            validate_cron_expression(bad_expr, "Asia/Ho_Chi_Minh", now_utc=now)
        assert exc.value.code == "INVALID_CRON"


@pytest.mark.parametrize(
    "short_cron",
    [
        "* * * * *",
        "*/2 * * * *",
        "*/4 * * * *",
        "0,1 * * * *",  # 1-minute gap inside 5-sample lookahead
    ],
)
def test_validate_cron_expression_rejects_intervals_shorter_than_minimum(short_cron: str) -> None:
    now = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
    with pytest.raises(ScheduleValidationError) as exc:
        validate_cron_expression(
            short_cron,
            "Asia/Ho_Chi_Minh",
            min_interval_seconds=300,
            now_utc=now,
        )
    assert exc.value.code == "CRON_INTERVAL_TOO_SHORT"


def test_parse_run_at_and_compute_next_run_at_for_once() -> None:
    now = datetime(2026, 12, 1, 9, 0, 0, tzinfo=UTC)  # 16:00 +07:00
    parsed = parse_run_at("2026-12-01T16:30:00+07:00", "Asia/Ho_Chi_Minh")
    assert parsed == datetime(2026, 12, 1, 9, 30, 0, tzinfo=UTC)

    # Naive datetime uses provided timezone
    naive_parsed = parse_run_at("2026-12-01T17:00:00", "Asia/Ho_Chi_Minh")
    assert naive_parsed == datetime(2026, 12, 1, 10, 0, 0, tzinfo=UTC)

    next_run = compute_next_run_at(
        schedule_type="ONCE",
        cron_expression=None,
        run_at=parsed,
        timezone="Asia/Ho_Chi_Minh",
        after_utc=now,
    )
    assert next_run == parsed

    # Too close or in past is rejected
    with pytest.raises(ScheduleValidationError) as past_exc:
        compute_next_run_at(
            schedule_type="ONCE",
            cron_expression=None,
            run_at=datetime(2026, 12, 1, 9, 0, 10, tzinfo=UTC),
            timezone="UTC",
            after_utc=now,
            min_lead_seconds=30,
        )
    assert past_exc.value.code == "RUN_AT_IN_PAST"


def test_compute_next_run_at_coalesces_misfires_and_handles_timezone() -> None:
    # 08:00 Asia/Ho_Chi_Minh = 01:00 UTC. If current time is already 02:30 UTC (09:30 +07:00),
    # next_run_at must jump strictly to the next day (no backfill for 01:00 UTC).
    after_utc = datetime(2026, 12, 1, 2, 30, 0, tzinfo=UTC)
    next_run = compute_next_run_at(
        schedule_type="CRON",
        cron_expression="0 8 * * *",
        run_at=None,
        timezone="Asia/Ho_Chi_Minh",
        after_utc=after_utc,
    )
    assert next_run > after_utc
    assert next_run == datetime(2026, 12, 2, 1, 0, 0, tzinfo=UTC)


def test_preview_next_runs_respects_count_and_max_runs() -> None:
    after_utc = datetime(2026, 12, 1, 0, 0, 0, tzinfo=UTC)  # 07:00 +07:00
    previews = preview_next_runs(
        schedule_type="CRON",
        cron_expression="0 8 * * *",
        run_at=None,
        timezone="Asia/Ho_Chi_Minh",
        after_utc=after_utc,
        count=3,
    )
    assert len(previews) == 3
    assert [dt.day for dt in previews] == [1, 2, 3]
    assert all(dt.hour == 8 and dt.tzinfo == ZoneInfo("Asia/Ho_Chi_Minh") for dt in previews)

    capped = preview_next_runs(
        schedule_type="CRON",
        cron_expression="0 8 * * *",
        run_at=None,
        timezone="Asia/Ho_Chi_Minh",
        after_utc=after_utc,
        count=3,
        max_runs=2,
    )
    assert len(capped) == 2

    once_preview = preview_next_runs(
        schedule_type="ONCE",
        cron_expression=None,
        run_at=datetime(2026, 12, 1, 2, 0, 0, tzinfo=UTC),
        timezone="Asia/Ho_Chi_Minh",
        after_utc=after_utc,
        count=3,
    )
    assert len(once_preview) == 1
    assert once_preview[0].hour == 9
