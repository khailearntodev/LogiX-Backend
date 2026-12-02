"""Domain exceptions for scheduled agent tasks."""

from __future__ import annotations


class ScheduleError(Exception):
    """Base error for schedule operations with a stable machine-readable code."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        self.message = message
        super().__init__(message)


class ScheduleValidationError(ScheduleError):
    """Invalid cron expression, timezone, run_at timestamp, or prompt content."""


class ScheduleQuotaExceededError(ScheduleError):
    """Active schedule limit exceeded for user or tenant."""


class ScheduleNotFoundError(ScheduleError):
    """Schedule does not exist or is not accessible to the caller."""


class ScheduleStateError(ScheduleError):
    """Invalid schedule state transition or optimistic version conflict."""
