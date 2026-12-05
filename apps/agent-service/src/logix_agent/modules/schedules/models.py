"""SQLAlchemy ORM models for agent schedules and schedule execution runs."""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import UUID as PG_UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from logix_agent.db.base import SCHEMA, Base, TenantMutableMixin

SCHEDULE_STATUSES = ("ACTIVE", "PAUSED", "COMPLETED", "DISABLED", "CANCELED")
SCHEDULE_TASK_MODES = ("AGENT_PROMPT", "REMINDER")
SCHEDULE_TYPES = ("ONCE", "CRON")
SCHEDULE_RUN_STATUSES = ("RUNNING", "SUCCEEDED", "FAILED", "TIMED_OUT", "SKIPPED")


class AgentSchedule(TenantMutableMixin, Base):
    __tablename__ = "agent_schedules"
    __table_args__ = (
        CheckConstraint(
            "status IN ('ACTIVE', 'PAUSED', 'COMPLETED', 'DISABLED', 'CANCELED')",
            name="agent_schedule_status",
        ),
        CheckConstraint(
            "task_mode IN ('AGENT_PROMPT', 'REMINDER')",
            name="agent_schedule_task_mode",
        ),
        CheckConstraint(
            "schedule_type IN ('ONCE', 'CRON')",
            name="agent_schedule_type",
        ),
        CheckConstraint("run_count >= 0", name="agent_schedule_run_count_nonneg"),
        CheckConstraint(
            "consecutive_failures >= 0", name="agent_schedule_failures_nonneg"
        ),
        CheckConstraint(
            "max_runs IS NULL OR max_runs > 0", name="agent_schedule_max_runs_positive"
        ),
        CheckConstraint(
            "(schedule_type = 'CRON' AND cron_expression IS NOT NULL) "
            "OR (schedule_type = 'ONCE' AND run_at IS NOT NULL)",
            name="agent_schedule_trigger_fields",
        ),
        UniqueConstraint("tenant_id", "id", name="uq_agent_schedules_tenant_id"),
        Index(
            "ix_agent_schedules_due",
            "next_run_at",
            "id",
            postgresql_where=text(
                "status = 'ACTIVE' AND deleted_at IS NULL AND next_run_at IS NOT NULL"
            ),
        ),
        Index(
            "ix_agent_schedules_tenant_user_status",
            "tenant_id",
            "user_id",
            "status",
            postgresql_where=text("deleted_at IS NULL"),
        ),
        {"schema": SCHEMA},
    )

    user_id: Mapped[UUID] = mapped_column(PG_UUID(as_uuid=True), nullable=False)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    task_mode: Mapped[str] = mapped_column(String(20), nullable=False)
    prompt: Mapped[str] = mapped_column(Text, nullable=False)
    schedule_type: Mapped[str] = mapped_column(String(20), nullable=False)
    cron_expression: Mapped[str | None] = mapped_column(String(100), nullable=True)
    run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    timezone: Mapped[str] = mapped_column(
        String(64),
        nullable=False,
        default="Asia/Ho_Chi_Minh",
        server_default=text("'Asia/Ho_Chi_Minh'"),
    )
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="ACTIVE", server_default=text("'ACTIVE'")
    )
    next_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_run_status: Mapped[str | None] = mapped_column(String(20), nullable=True)
    last_error_code: Mapped[str | None] = mapped_column(String(100), nullable=True)
    run_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default=text("0")
    )
    max_runs: Mapped[int | None] = mapped_column(Integer, nullable=True)
    consecutive_failures: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default=text("0")
    )
    dedicated_thread_id: Mapped[str | None] = mapped_column(String(200), nullable=True)
    locked_by: Mapped[str | None] = mapped_column(String(100), nullable=True)
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    runs: Mapped[list[AgentScheduleRun]] = relationship(
        back_populates="schedule", cascade="save-update, merge"
    )


class AgentScheduleRun(TenantMutableMixin, Base):
    __tablename__ = "agent_schedule_runs"
    __table_args__ = (
        CheckConstraint(
            "status IN ('RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'SKIPPED')",
            name="agent_schedule_run_status",
        ),
        CheckConstraint(
            "latency_ms IS NULL OR latency_ms >= 0",
            name="agent_schedule_run_latency_nonneg",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "schedule_id"],
            [f"{SCHEMA}.agent_schedules.tenant_id", f"{SCHEMA}.agent_schedules.id"],
            name="fk_schedule_runs_tenant_schedule",
            ondelete="RESTRICT",
        ),
        UniqueConstraint(
            "tenant_id",
            "schedule_id",
            "scheduled_for",
            name="ux_agent_schedule_run_dedup",
        ),
        Index(
            "ix_agent_schedule_runs_history",
            "tenant_id",
            "schedule_id",
            text("scheduled_for DESC"),
        ),
        Index(
            "ix_agent_schedule_runs_running",
            "status",
            "started_at",
            postgresql_where=text("status = 'RUNNING' AND deleted_at IS NULL"),
        ),
        {"schema": SCHEMA},
    )

    schedule_id: Mapped[UUID] = mapped_column(PG_UUID(as_uuid=True), nullable=False)
    user_id: Mapped[UUID] = mapped_column(PG_UUID(as_uuid=True), nullable=False)
    scheduled_for: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False)
    execution_id: Mapped[UUID | None] = mapped_column(PG_UUID(as_uuid=True), nullable=True)
    thread_id: Mapped[str | None] = mapped_column(String(200), nullable=True)
    output_summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    error_code: Mapped[str | None] = mapped_column(String(100), nullable=True)
    error_message_sanitized: Mapped[str | None] = mapped_column(Text, nullable=True)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    latency_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    worker_id: Mapped[str | None] = mapped_column(String(100), nullable=True)

    schedule: Mapped[AgentSchedule] = relationship(back_populates="runs")
