"""Internal service-to-service delegation client for short-lived scheduled Actor tokens."""

from __future__ import annotations

import time
from typing import Protocol
from uuid import UUID

import httpx
import jwt

from logix_agent.modules.auth import Actor

INTERNAL_SERVICE_TOKEN_HEADER = "x-internal-service-token"
AGENT_SERVICE_ID = "agent-service"
IDENTITY_SERVICE_ID = "identity-service"
INTERNAL_TOKEN_TYPE = "internal-service"


class DelegatedAccessRevokedError(Exception):
    """Caller's user account, tenant, or membership is no longer active."""


class DelegationError(Exception):
    """Transient or configuration error fetching a delegated user token."""


class DelegatedActorProvider(Protocol):
    async def get_actor(
        self,
        tenant_id: UUID,
        user_id: UUID,
        *,
        correlation_id: str,
    ) -> Actor: ...


def sign_internal_service_token(
    *,
    secret: str,
    tenant_id: UUID | str,
    ttl_seconds: int = 60,
    now_epoch: int | None = None,
) -> str:
    """Sign a short-lived HS256 internal service token accepted by identity-service."""
    if not secret or len(secret) < 32:
        raise DelegationError("INTERNAL_SERVICE_JWT_SECRET must be at least 32 characters")
    iat = int(now_epoch if now_epoch is not None else time.time())
    payload = {
        "typ": INTERNAL_TOKEN_TYPE,
        "iss": AGENT_SERVICE_ID,
        "aud": IDENTITY_SERVICE_ID,
        "tenantId": str(tenant_id),
        "iat": iat,
        "exp": iat + ttl_seconds,
    }
    return jwt.encode(payload, secret, algorithm="HS256")


class IdentityDelegationClient:
    """Fetches 120s user-scoped access tokens from identity-service using internal JWT."""

    def __init__(
        self,
        *,
        identity_service_url: str,
        internal_secret: str,
        timeout_seconds: float = 5.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._base_url = identity_service_url.rstrip("/")
        self._secret = internal_secret
        self._client = httpx.AsyncClient(timeout=timeout_seconds, transport=transport)

    async def aclose(self) -> None:
        await self._client.aclose()

    async def get_actor(
        self,
        tenant_id: UUID,
        user_id: UUID,
        *,
        correlation_id: str,
    ) -> Actor:
        internal_token = sign_internal_service_token(
            secret=self._secret,
            tenant_id=tenant_id,
        )
        headers = {
            INTERNAL_SERVICE_TOKEN_HEADER: internal_token,
            "X-Correlation-Id": correlation_id,
        }
        try:
            response = await self._client.post(
                f"{self._base_url}/api/v1/internal/agent-delegation/token",
                json={"userId": str(user_id)},
                headers=headers,
            )
        except httpx.HTTPError as exc:
            raise DelegationError(
                f"Failed to contact identity-service for delegation: {exc}"
            ) from exc

        if response.status_code in (403, 404):
            raise DelegatedAccessRevokedError(
                f"User {user_id} no longer has active access in tenant {tenant_id}"
            )
        if not response.is_success:
            raise DelegationError(
                f"identity-service returned {response.status_code} for delegated token"
            )

        data = response.json()
        access_token = data.get("accessToken")
        if not isinstance(access_token, str) or not access_token:
            raise DelegationError("identity-service returned empty accessToken")

        raw_perms = data.get("permissions")
        permissions = (
            frozenset(p for p in raw_perms if isinstance(p, str))
            if isinstance(raw_perms, list)
            else frozenset()
        )
        role = data.get("role")
        return Actor(
            user_id=str(data.get("userId") or user_id),
            tenant_id=str(data.get("tenantId") or tenant_id),
            role=role if isinstance(role, str) else None,
            is_super_admin=data.get("isSuperAdmin") is True,
            permissions=permissions,
            access_token=access_token,
        )
