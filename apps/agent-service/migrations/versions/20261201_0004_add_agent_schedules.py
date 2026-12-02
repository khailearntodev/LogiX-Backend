"""Add agent_schedules and agent_schedule_runs tables.

Revision ID: 20261201_0004
Revises: 20261120_0003
Create Date: 2026-12-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20261201_0004"
down_revision: str | Sequence[str] | None = "20261120_0003"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "agent_schedules",
        sa.Column("user_id", sa.UUID(), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("task_mode", sa.String(length=20), nullable=False),
        sa.Column("prompt", sa.Text(), nullable=False),
        sa.Column("schedule_type", sa.String(length=20), nullable=False),
        sa.Column("cron_expression", sa.String(length=100), nullable=True),
        sa.Column("run_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "timezone",
            sa.String(length=64),
            server_default=sa.text("'Asia/Ho_Chi_Minh'"),
            nullable=False,
        ),
        sa.Column(
            "status",
            sa.String(length=20),
            server_default=sa.text("'ACTIVE'"),
            nullable=False,
        ),
        sa.Column("next_run_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_run_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_run_status", sa.String(length=20), nullable=True),
        sa.Column("last_error_code", sa.String(length=100), nullable=True),
        sa.Column("run_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("max_runs", sa.Integer(), nullable=True),
        sa.Column(
            "consecutive_failures",
            sa.Integer(),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column("dedicated_thread_id", sa.String(length=200), nullable=True),
        sa.Column("locked_by", sa.String(length=100), nullable=True),
        sa.Column("locked_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("tenant_id", sa.UUID(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.Column("version", sa.BigInteger(), server_default=sa.text("1"), nullable=False),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "status IN ('ACTIVE', 'PAUSED', 'COMPLETED', 'DISABLED', 'CANCELED')",
            name=op.f("ck_agent_schedules_agent_schedule_status"),
        ),
        sa.CheckConstraint(
            "task_mode IN ('AGENT_PROMPT', 'REMINDER')",
            name=op.f("ck_agent_schedules_agent_schedule_task_mode"),
        ),
        sa.CheckConstraint(
            "schedule_type IN ('ONCE', 'CRON')",
            name=op.f("ck_agent_schedules_agent_schedule_type"),
        ),
        sa.CheckConstraint(
            "run_count >= 0",
            name=op.f("ck_agent_schedules_agent_schedule_run_count_nonneg"),
        ),
        sa.CheckConstraint(
            "consecutive_failures >= 0",
            name=op.f("ck_agent_schedules_agent_schedule_failures_nonneg"),
        ),
        sa.CheckConstraint(
            "max_runs IS NULL OR max_runs > 0",
            name=op.f("ck_agent_schedules_agent_schedule_max_runs_positive"),
        ),
        sa.CheckConstraint(
            "(schedule_type = 'CRON' AND cron_expression IS NOT NULL) "
            "OR (schedule_type = 'ONCE' AND run_at IS NOT NULL)",
            name=op.f("ck_agent_schedules_agent_schedule_trigger_fields"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_agent_schedules")),
        sa.UniqueConstraint("tenant_id", "id", name="uq_agent_schedules_tenant_id"),
        schema="agent",
    )
    op.create_index(
        "ix_agent_schedules_due",
        "agent_schedules",
        ["next_run_at", "id"],
        unique=False,
        schema="agent",
        postgresql_where=sa.text(
            "status = 'ACTIVE' AND deleted_at IS NULL AND next_run_at IS NOT NULL"
        ),
    )
    op.create_index(
        "ix_agent_schedules_tenant_user_status",
        "agent_schedules",
        ["tenant_id", "user_id", "status"],
        unique=False,
        schema="agent",
        postgresql_where=sa.text("deleted_at IS NULL"),
    )

    op.create_table(
        "agent_schedule_runs",
        sa.Column("schedule_id", sa.UUID(), nullable=False),
        sa.Column("user_id", sa.UUID(), nullable=False),
        sa.Column("scheduled_for", sa.DateTime(timezone=True), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("execution_id", sa.UUID(), nullable=True),
        sa.Column("thread_id", sa.String(length=200), nullable=True),
        sa.Column("output_summary", sa.Text(), nullable=True),
        sa.Column("error_code", sa.String(length=100), nullable=True),
        sa.Column("error_message_sanitized", sa.Text(), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("latency_ms", sa.Integer(), nullable=True),
        sa.Column("worker_id", sa.String(length=100), nullable=True),
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("tenant_id", sa.UUID(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.Column("version", sa.BigInteger(), server_default=sa.text("1"), nullable=False),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "status IN ('RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'SKIPPED')",
            name=op.f("ck_agent_schedule_runs_agent_schedule_run_status"),
        ),
        sa.CheckConstraint(
            "latency_ms IS NULL OR latency_ms >= 0",
            name=op.f("ck_agent_schedule_runs_agent_schedule_run_latency_nonneg"),
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "schedule_id"],
            ["agent.agent_schedules.tenant_id", "agent.agent_schedules.id"],
            name="fk_schedule_runs_tenant_schedule",
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_agent_schedule_runs")),
        sa.UniqueConstraint(
            "tenant_id",
            "schedule_id",
            "scheduled_for",
            name="ux_agent_schedule_run_dedup",
        ),
        schema="agent",
    )
    op.create_index(
        "ix_agent_schedule_runs_history",
        "agent_schedule_runs",
        ["tenant_id", "schedule_id", sa.literal_column("scheduled_for DESC")],
        unique=False,
        schema="agent",
    )
    op.create_index(
        "ix_agent_schedule_runs_running",
        "agent_schedule_runs",
        ["status", "started_at"],
        unique=False,
        schema="agent",
        postgresql_where=sa.text("status = 'RUNNING' AND deleted_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index(
        "ix_agent_schedule_runs_running",
        table_name="agent_schedule_runs",
        schema="agent",
    )
    op.drop_index(
        "ix_agent_schedule_runs_history",
        table_name="agent_schedule_runs",
        schema="agent",
    )
    op.drop_table("agent_schedule_runs", schema="agent")

    op.drop_index(
        "ix_agent_schedules_tenant_user_status",
        table_name="agent_schedules",
        schema="agent",
    )
    op.drop_index(
        "ix_agent_schedules_due",
        table_name="agent_schedules",
        schema="agent",
    )
    op.drop_table("agent_schedules", schema="agent")
