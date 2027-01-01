from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Annotated
from uuid import UUID

import jwt
from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from logix_forecast.config import settings
from logix_forecast.engine.schemas import DemandObservationIn
from logix_forecast.modules.forecasts.persistence import (
    try_load_demand_observations,
    try_load_forecast_run_by_id,
    try_load_warehouse_demand_series,
    try_save_forecast_run,
)
from logix_forecast.modules.forecasts.schemas import (
    ForecastMetricsComparisonOut,
    ForecastRunOut,
    ForecastRunRequest,
    StockoutRisksResponseOut,
)
from logix_forecast.modules.forecasts.service import ForecastEngineService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/forecast", tags=["Demand Forecasting"])
forecast_service = ForecastEngineService()
_bearer = HTTPBearer(auto_error=False)


@dataclass(frozen=True, slots=True)
class ForecastActor:
    user_id: str
    tenant_id: UUID
    role: str | None = None
    is_super_admin: bool = False
    permissions: frozenset[str] = frozenset()


def _unauthorized() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid or missing access token",
        headers={"WWW-Authenticate": "Bearer"},
    )


def get_forecast_actor(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> ForecastActor:
    if not settings.jwt_secret:
        logger.error("Forecast authentication rejected (503): JWT_SECRET is not configured")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication is not configured",
        )
    if credentials is None:
        raise _unauthorized()

    try:
        payload = jwt.decode(
            credentials.credentials,
            settings.jwt_secret,
            algorithms=["HS256"],
            options={"require": ["exp", "sub"]},
        )
    except jwt.PyJWTError:
        raise _unauthorized() from None

    # Refresh tokens carry jti and must never be accepted as access tokens.
    if "jti" in payload:
        raise _unauthorized()

    user_id = payload.get("sub")
    raw_tenant_id = payload.get("tenantId") or payload.get("tenant_id")
    if not isinstance(user_id, str) or not user_id:
        raise _unauthorized()
    if not isinstance(raw_tenant_id, str) or not raw_tenant_id:
        raise _unauthorized()
    try:
        tenant_uuid = UUID(raw_tenant_id)
    except ValueError:
        raise _unauthorized() from None

    role = payload.get("role") if isinstance(payload.get("role"), str) else None
    is_super_admin = payload.get("isSuperAdmin") is True
    raw_permissions = payload.get("permissions")
    has_permissions_claim = isinstance(raw_permissions, list)
    permissions = (
        frozenset(p for p in raw_permissions if isinstance(p, str))
        if has_permissions_claim
        else frozenset()
    )
    return ForecastActor(
        user_id=user_id,
        tenant_id=tenant_uuid,
        role=role,
        is_super_admin=is_super_admin,
        permissions=permissions,
    )


def require_forecast_permission(permission: str):
    def _dependency(actor: ForecastActor = Depends(get_forecast_actor)) -> ForecastActor:
        if actor.is_super_admin or actor.role in {"OWNER", "SUPER_ADMIN"}:
            return actor
        if "*" in actor.permissions or permission in actor.permissions:
            return actor
        if not actor.permissions and actor.role == "ADMIN":
            return actor
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="FORECAST_PERMISSION_REQUIRED",
        )

    return _dependency


async def _load_observations_from_db(
    tenant_id: UUID,
    warehouse_id: UUID,
    product_id: UUID,
) -> list[DemandObservationIn]:
    if not settings.database_url:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Forecast database is not configured",
        )
    try:
        from logix_forecast.main import get_session_factory

        session_factory = get_session_factory()
        async with session_factory() as session:
            return await try_load_demand_observations(
                session,
                tenant_id=tenant_id,
                warehouse_id=warehouse_id,
                product_id=product_id,
            )
    except Exception as exc:
        logger.warning("Could not query demand observations from DB: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Failed to load demand observations from database",
        ) from exc


async def _persist_run_if_configured(
    req: ForecastRunRequest,
    result: ForecastRunOut,
    *,
    tenant_id: UUID,
    latency_ms: int,
) -> None:
    if not settings.database_url:
        return
    try:
        from logix_forecast.main import get_session_factory

        session_factory = get_session_factory()
        async with session_factory() as session:
            await try_save_forecast_run(
                session,
                req,
                result,
                tenant_id=tenant_id,
                latency_ms=latency_ms,
            )
    except Exception as exc:
        logger.warning("Could not persist forecast run: %s", exc)


@router.post(
    "/runs",
    response_model=ForecastRunOut,
    status_code=status.HTTP_200_OK,
    summary="Trigger 7-day SKU-warehouse demand forecast run",
)
async def create_forecast_run(
    request: ForecastRunRequest,
    actor: ForecastActor = Depends(require_forecast_permission("forecast:run")),
) -> ForecastRunOut:
    tenant_uuid = actor.tenant_id
    scoped_request = request.model_copy(update={"tenant_id": tenant_uuid})
    start_ts = time.perf_counter()

    db_observations: list[DemandObservationIn] | None = None
    if scoped_request.observations is None:
        db_observations = await _load_observations_from_db(
            tenant_uuid, scoped_request.warehouse_id, scoped_request.product_id
        )

    result = await asyncio.to_thread(
        forecast_service.compute_forecast,
        scoped_request,
        db_observations=db_observations,
    )
    elapsed_ms = int((time.perf_counter() - start_ts) * 1000)

    if result.status == "SUCCEEDED":
        await _persist_run_if_configured(
            scoped_request, result, tenant_id=tenant_uuid, latency_ms=elapsed_ms
        )

    return result


@router.get(
    "/runs/{run_id}",
    response_model=ForecastRunOut,
    summary="Get forecast run by ID",
)
async def get_forecast_run(
    run_id: UUID,
    actor: ForecastActor = Depends(require_forecast_permission("forecast:read")),
) -> ForecastRunOut:
    tenant_uuid = actor.tenant_id

    if not settings.database_url:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Forecast database is not configured",
        )

    from logix_forecast.main import get_session_factory

    session_factory = get_session_factory()
    async with session_factory() as session:
        existing = await try_load_forecast_run_by_id(
            session, tenant_id=tenant_uuid, run_id=run_id
        )

    if existing is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Forecast run {run_id} not found",
        )
    return existing


@router.get(
    "/results",
    response_model=ForecastRunOut,
    summary="Get 7-day demand forecast and confidence bounds for a SKU-warehouse pair",
)
async def get_forecast_results(
    warehouse_id: UUID,
    product_id: UUID,
    horizon_days: Annotated[int, Query(ge=1, le=30)] = 7,
    available_stock: Annotated[float, Query(ge=0.0)] = 0.0,
    warehouse_name: str = "",
    sku_code: str = "",
    product_name: str = "",
    actor: ForecastActor = Depends(require_forecast_permission("forecast:read")),
) -> ForecastRunOut:
    tenant_uuid = actor.tenant_id
    req = ForecastRunRequest(
        tenant_id=tenant_uuid,
        warehouse_id=warehouse_id,
        product_id=product_id,
        warehouse_name=warehouse_name,
        sku_code=sku_code,
        product_name=product_name,
        horizon_days=horizon_days,
        available_stock=available_stock,
    )
    start_ts = time.perf_counter()
    db_observations = await _load_observations_from_db(
        tenant_uuid, warehouse_id, product_id
    )
    result = await asyncio.to_thread(
        forecast_service.compute_forecast,
        req,
        db_observations=db_observations,
    )
    elapsed_ms = int((time.perf_counter() - start_ts) * 1000)

    if result.status == "SUCCEEDED":
        await _persist_run_if_configured(
            req, result, tenant_id=tenant_uuid, latency_ms=elapsed_ms
        )
    return result


@router.get(
    "/metrics",
    response_model=ForecastMetricsComparisonOut,
    summary="Compare Meta Prophet vs Moving Average 7 and Naive baseline accuracy (RMSE, MAPE, MAE)",
)
async def get_forecast_metrics(
    warehouse_id: UUID,
    product_id: UUID,
    horizon_days: Annotated[int, Query(ge=1, le=30)] = 7,
    actor: ForecastActor = Depends(require_forecast_permission("forecast:read")),
) -> ForecastMetricsComparisonOut:
    tenant_uuid = actor.tenant_id
    req = ForecastRunRequest(
        tenant_id=tenant_uuid,
        warehouse_id=warehouse_id,
        product_id=product_id,
        horizon_days=horizon_days,
    )
    db_observations = await _load_observations_from_db(
        tenant_uuid, warehouse_id, product_id
    )
    run_out = await asyncio.to_thread(
        forecast_service.compute_forecast,
        req,
        db_observations=db_observations,
    )
    return forecast_service.build_metrics_comparison(run_out)


@router.get(
    "/stockout-risks",
    response_model=StockoutRisksResponseOut,
    summary="Evaluate 7-day stockout risks across warehouse SKUs",
)
async def get_stockout_risks(
    warehouse_id: UUID,
    horizon_days: Annotated[int, Query(ge=1, le=30)] = 7,
    actor: ForecastActor = Depends(require_forecast_permission("forecast:read")),
) -> StockoutRisksResponseOut:
    tenant_uuid = actor.tenant_id
    if not settings.database_url:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Forecast database is not configured",
        )

    try:
        from logix_forecast.main import get_session_factory

        session_factory = get_session_factory()
        async with session_factory() as session:
            db_series_by_product = await try_load_warehouse_demand_series(
                session,
                tenant_id=tenant_uuid,
                warehouse_id=warehouse_id,
            )
    except Exception as exc:
        logger.warning("Could not query warehouse demand series from DB: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Failed to load warehouse demand series from database",
        ) from exc

    return await asyncio.to_thread(
        forecast_service.evaluate_stockout_risks,
        warehouse_id=warehouse_id,
        horizon_days=horizon_days,
        db_series_by_product=db_series_by_product,
    )
