"""REST API tests for /api/v1/agent/schedules (auth, CRUD, isolation, validation, quotas)."""

from __future__ import annotations

import time
from collections.abc import Iterator
from datetime import UTC, datetime
from uuid import UUID, uuid4

import jwt
import pytest
from httpx import ASGITransport, AsyncClient

from logix_agent.config import settings
from logix_agent.main import app
from logix_agent.modules.schedules.service import InMemoryScheduleStore, ScheduleRunRecord

SECRET = "test-secret-for-schedules-api-32b"


def _token(
    *,
    user: str = "user-1",
    tenant: str = "tenant-1",
    role: str = "MEMBER",
    permissions: list[str] | None = None,
    is_super_admin: bool = False,
) -> str:
    effective_permissions = (
        ["agent:schedule:read", "agent:schedule:manage"] if permissions is None else permissions
    )
    return jwt.encode(
        {
            "sub": user,
            "tenantId": tenant,
            "role": role,
            "permissions": effective_permissions,
            "isSuperAdmin": is_super_admin,
            "exp": int(time.time()) + 300,
        },
        SECRET,
        algorithm="HS256",
    )


@pytest.fixture(autouse=True)
def _setup_store(monkeypatch: pytest.MonkeyPatch) -> Iterator[InMemoryScheduleStore]:
    monkeypatch.setattr(settings, "jwt_secret", SECRET)
    store = InMemoryScheduleStore(
        settings=settings.model_copy(
            update={"scheduler_max_active_per_user": 2, "scheduler_max_active_per_tenant": 4}
        )
    )
    app.state.schedule_store = store
    yield store
    app.state.schedule_store = None


async def test_schedules_api_requires_auth() -> None:
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.get("/api/v1/agent/schedules")
    assert resp.status_code == 401


async def test_schedules_api_enforces_rbac_and_super_admin() -> None:
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        no_perm_headers = {"Authorization": f"Bearer {_token(permissions=[])}"}
        resp_list_denied = await client.get("/api/v1/agent/schedules", headers=no_perm_headers)
        assert resp_list_denied.status_code == 403

        read_only_headers = {
            "Authorization": f"Bearer {_token(permissions=['agent:schedule:read'])}"
        }
        resp_list_ok = await client.get("/api/v1/agent/schedules", headers=read_only_headers)
        assert resp_list_ok.status_code == 200
        resp_create_denied = await client.post(
            "/api/v1/agent/schedules",
            headers=read_only_headers,
            json={
                "name": "Blocked",
                "taskMode": "REMINDER",
                "prompt": "Nhắc tôi",
                "scheduleType": "ONCE",
                "delaySeconds": 60,
            },
        )
        assert resp_create_denied.status_code == 403

        sa_headers = {
            "Authorization": f"Bearer {_token(permissions=[], is_super_admin=True)}"
        }
        resp_sa_ok = await client.get("/api/v1/agent/schedules", headers=sa_headers)
        assert resp_sa_ok.status_code == 200


async def test_schedules_api_crud_lifecycle_and_runs(
    _setup_store: InMemoryScheduleStore,
) -> None:
    tok = _token(user="user-1", tenant="tenant-1")
    headers = {"Authorization": f"Bearer {tok}"}
    transport = ASGITransport(app=app)

    async with AsyncClient(transport=transport, base_url="http://test") as client:
        create_resp = await client.post(
            "/api/v1/agent/schedules",
            headers=headers,
            json={
                "name": "Kiểm tra tồn kho",
                "taskMode": "AGENT_PROMPT",
                "prompt": "Kiểm tra các mặt hàng tồn thấp",
                "scheduleType": "CRON",
                "cronExpression": "0 8 * * *",
                "timezone": "Asia/Ho_Chi_Minh",
            },
        )
        assert create_resp.status_code == 201
        created = create_resp.json()
        sid = created["scheduleId"]
        assert created["status"] == "ACTIVE"
        assert created["taskMode"] == "AGENT_PROMPT"
        assert created["nextRunAt"] is not None

        list_resp = await client.get("/api/v1/agent/schedules", headers=headers)
        assert list_resp.status_code == 200
        assert list_resp.json()["total"] == 1

        get_resp = await client.get(f"/api/v1/agent/schedules/{sid}", headers=headers)
        assert get_resp.status_code == 200
        assert get_resp.json()["scheduleId"] == sid

        pause_resp = await client.post(f"/api/v1/agent/schedules/{sid}/pause", headers=headers)
        assert pause_resp.status_code == 200
        assert pause_resp.json()["status"] == "PAUSED"

        resume_resp = await client.post(f"/api/v1/agent/schedules/{sid}/resume", headers=headers)
        assert resume_resp.status_code == 200
        assert resume_resp.json()["status"] == "ACTIVE"

        now = datetime.now(UTC)
        rec = await _setup_store.get("tenant-1", "user-1", UUID(sid))
        assert rec is not None
        _setup_store.add_run_record(
            ScheduleRunRecord(
                id=uuid4(),
                tenant_id=rec.tenant_id,
                schedule_id=rec.id,
                user_id=rec.user_id,
                scheduled_for=now,
                status="SUCCEEDED",
                execution_id=None,
                thread_id=rec.dedicated_thread_id,
                output_summary="Hoàn tất kiểm tra",
                error_code=None,
                error_message_sanitized=None,
                started_at=now,
                finished_at=now,
                latency_ms=42,
            )
        )
        runs_resp = await client.get(f"/api/v1/agent/schedules/{sid}/runs", headers=headers)
        assert runs_resp.status_code == 200
        assert runs_resp.json()["total"] == 1
        assert runs_resp.json()["items"][0]["outputSummary"] == "Hoàn tất kiểm tra"

        del_resp = await client.delete(f"/api/v1/agent/schedules/{sid}", headers=headers)
        assert del_resp.status_code == 200
        assert del_resp.json()["status"] == "CANCELED"


async def test_schedules_api_isolation_validation_and_quota() -> None:
    tok_u1_t1 = _token(user="user-1", tenant="tenant-1")
    tok_u2_t1 = _token(user="user-2", tenant="tenant-1")
    tok_u1_t2 = _token(user="user-1", tenant="tenant-2")
    transport = ASGITransport(app=app)

    async with AsyncClient(transport=transport, base_url="http://test") as client:
        bad_resp = await client.post(
            "/api/v1/agent/schedules",
            headers={"Authorization": f"Bearer {tok_u1_t1}"},
            json={
                "name": "Too fast",
                "taskMode": "REMINDER",
                "prompt": "Ping",
                "scheduleType": "CRON",
                "cronExpression": "* * * * *",
            },
        )
        assert bad_resp.status_code == 422

        sids: list[str] = []
        for idx in range(2):
            ok_resp = await client.post(
                "/api/v1/agent/schedules",
                headers={"Authorization": f"Bearer {tok_u1_t1}"},
                json={
                    "name": f"Valid {idx}",
                    "taskMode": "REMINDER",
                    "prompt": "Ping",
                    "scheduleType": "ONCE",
                    "delaySeconds": 300,
                },
            )
            assert ok_resp.status_code == 201
            sids.append(ok_resp.json()["scheduleId"])

        quota_resp = await client.post(
            "/api/v1/agent/schedules",
            headers={"Authorization": f"Bearer {tok_u1_t1}"},
            json={
                "name": "Over quota",
                "taskMode": "REMINDER",
                "prompt": "Ping",
                "scheduleType": "ONCE",
                "delaySeconds": 300,
            },
        )
        assert quota_resp.status_code == 429

        for other_tok in (tok_u2_t1, tok_u1_t2):
            other_headers = {"Authorization": f"Bearer {other_tok}"}
            assert (
                await client.get(f"/api/v1/agent/schedules/{sids[0]}", headers=other_headers)
            ).status_code == 404
            assert (
                await client.post(
                    f"/api/v1/agent/schedules/{sids[0]}/pause", headers=other_headers
                )
            ).status_code == 404
            assert (
                await client.delete(
                    f"/api/v1/agent/schedules/{sids[0]}", headers=other_headers
                )
            ).status_code == 404
            assert (
                await client.get(
                    f"/api/v1/agent/schedules/{sids[0]}/runs", headers=other_headers
                )
            ).status_code == 404
