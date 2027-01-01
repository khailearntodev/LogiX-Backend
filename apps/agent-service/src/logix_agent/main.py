from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from starlette.exceptions import HTTPException as StarletteHTTPException

from logix_agent.config import settings
from logix_agent.db import model_registry  # noqa: F401
from logix_agent.db.session import create_engine, create_session_factory
from logix_agent.modules.agui.router import build_agui_runtime
from logix_agent.modules.agui.router import router as agui_router
from logix_agent.modules.ai.factory import create_model_gateway
from logix_agent.modules.ai.ports import ModelGateway
from logix_agent.modules.confirmations.service import (
    ConfirmationService,
    InMemoryConfirmationStore,
    SqlAlchemyConfirmationStore,
)
from logix_agent.modules.conversations.admin_service import (
    InMemoryConversationAdminService,
    SqlAlchemyConversationAdminService,
)
from logix_agent.modules.conversations.router import router as conversations_router
from logix_agent.modules.conversations.service import (
    InMemoryThreadStore,
    SqlAlchemyThreadStore,
    ThreadStore,
)
from logix_agent.modules.executions.service import (
    ExecutionRecorder,
    InMemoryExecutionRecorder,
    SqlAlchemyExecutionRecorder,
)
from logix_agent.modules.messaging.outbox_relay import AgentOutboxRelay
from logix_agent.modules.planner.checkpointer import open_checkpointer
from logix_agent.modules.planner.store import open_store
from logix_agent.modules.provider_configs.router import router as provider_config_router
from logix_agent.modules.provider_configs.service import (
    ProviderConfigService,
    repository_from_session_factory,
)
from logix_agent.modules.provider_configs.tenant_gateway import TenantAwareModelGateway
from logix_agent.modules.schedules.delegation import IdentityDelegationClient
from logix_agent.modules.schedules.router import router as schedules_router
from logix_agent.modules.schedules.service import (
    InMemoryScheduleStore,
    ScheduleStore,
    SqlAlchemyScheduleStore,
)
from logix_agent.modules.schedules.worker import AgentSchedulerWorker
from logix_agent.modules.telemetry import setup_telemetry, shutdown_telemetry
from logix_agent.modules.tools.catalog import build_tool_registry
from logix_agent.modules.tools.http_client import create_service_client

app_engine: AsyncEngine | None = None
app_session_factory: async_sessionmaker[AsyncSession] | None = None
app_model_gateway: ModelGateway | None = None

# Third-party libraries stay at WARNING; only our own loggers follow LOG_LEVEL.
logging.basicConfig(
    level=logging.WARNING,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logging.getLogger("logix_agent").setLevel(settings.log_level.upper())
logger = logging.getLogger(__name__)


def get_engine() -> AsyncEngine:
    global app_engine
    if app_engine is None:
        app_engine = create_engine(settings.database_url)
    return app_engine


def get_session_factory() -> async_sessionmaker[AsyncSession]:
    global app_session_factory
    if app_session_factory is None:
        app_session_factory = create_session_factory(get_engine())
    return app_session_factory


def get_model_gateway() -> ModelGateway:
    global app_model_gateway
    if app_model_gateway is None:
        app_model_gateway = create_model_gateway(settings)
    return app_model_gateway


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    global app_engine, app_session_factory, app_model_gateway
    logger.info(
        "%s starting (env=%s, agent_model=%s, inventory=%s, master_data=%s)",
        settings.service_name,
        settings.environment,
        settings.agent_model,
        settings.inventory_service_url,
        settings.master_data_service_url,
    )
    setup_telemetry(settings, app)
    session_factory = None
    app.state.provider_config_repository = None
    app.state.provider_config_service = None
    app.state.model_config_resolver = None
    app.state.conversation_admin_service = None
    app.state.schedule_store = None
    try:
        session_factory = get_session_factory()
        async with session_factory() as session:
            await session.execute(text("SELECT 1"))
    except Exception as exc:
        logger.warning("Database connection warning on startup: %s", exc)

    if session_factory is not None:
        app.state.provider_config_repository = repository_from_session_factory(session_factory)
        app.state.provider_config_service = ProviderConfigService(
            app.state.provider_config_repository,
            settings=settings,
        )

    service_client = create_service_client(settings)

    # Fail fast outside development if Postgres checkpointing/store cannot start.
    checkpointer_stack = AsyncExitStack()
    checkpointer = await checkpointer_stack.enter_async_context(open_checkpointer(settings))
    store_stack = AsyncExitStack()
    try:
        store = await store_stack.enter_async_context(open_store(settings))
    except Exception:
        await checkpointer_stack.aclose()
        raise
    use_database = (
        session_factory is not None
        and bool(settings.database_url)
        and settings.environment != "development"
    )
    schedule_store: ScheduleStore
    if use_database:
        schedule_store = SqlAlchemyScheduleStore(session_factory, settings=settings)
        logger.info("Using SqlAlchemyScheduleStore with PostgreSQL persistence.")
    else:
        schedule_store = InMemoryScheduleStore(settings=settings)
    app.state.schedule_store = schedule_store
    app.state.tool_registry = build_tool_registry(service_client, schedule_store=schedule_store)
    execution_recorder: ExecutionRecorder
    if use_database:
        execution_recorder = SqlAlchemyExecutionRecorder(session_factory)
        logger.info("Using SqlAlchemyExecutionRecorder with PostgreSQL persistence.")
    else:
        execution_recorder = InMemoryExecutionRecorder()
    if use_database:
        try:
            confirmation_store = SqlAlchemyConfirmationStore(session_factory)
            logger.info("Using SqlAlchemyConfirmationStore with PostgreSQL persistence.")
        except Exception as exc:
            logger.warning("Failed to initialize SqlAlchemyConfirmationStore (%s), falling back to InMemory.", exc)
            confirmation_store = InMemoryConfirmationStore()
    else:
        confirmation_store = InMemoryConfirmationStore()
    app.state.confirmation_service = ConfirmationService(confirmation_store)
    thread_store: ThreadStore
    if use_database:
        thread_store = SqlAlchemyThreadStore(session_factory)
        app.state.conversation_admin_service = SqlAlchemyConversationAdminService(session_factory)
        logger.info("Using SqlAlchemyThreadStore with PostgreSQL persistence.")
    else:
        mem_thread_store = InMemoryThreadStore()
        thread_store = mem_thread_store
        app.state.conversation_admin_service = InMemoryConversationAdminService(mem_thread_store)

    try:
        if app.state.provider_config_repository is not None:
            tenant_gateway = TenantAwareModelGateway(
                app.state.provider_config_repository,
                settings=settings,
            )
            app_model_gateway = tenant_gateway
            app.state.model_config_resolver = tenant_gateway
            logger.info("Using tenant-aware model gateway")
        else:
            app_model_gateway = create_model_gateway(settings)
        app.state.agui_runtime = build_agui_runtime(
            app_model_gateway,
            registry=app.state.tool_registry,
            checkpointer=checkpointer,
            store=store,
            confirmation_service=app.state.confirmation_service,
            execution_recorder=execution_recorder,
            thread_store=thread_store,
            service_client=service_client,
            prompt_policy_version=settings.prompt_policy_version,
            model_config_resolver=app.state.model_config_resolver,
        )
    except Exception:
        logger.exception("Model gateway / agent runtime initialization failed")

    outbox_relay: AgentOutboxRelay | None = None
    if use_database and session_factory is not None and settings.kafka_brokers:
        outbox_relay = AgentOutboxRelay(
            session_factory,
            brokers=settings.kafka_brokers,
            client_id=settings.kafka_client_id,
            topic=settings.kafka_agent_topic,
            interval_ms=settings.outbox_interval_ms,
            batch_size=settings.outbox_batch_size,
            retry_base_ms=settings.outbox_retry_base_ms,
            retry_max_ms=settings.outbox_retry_max_ms,
            request_timeout_ms=settings.kafka_producer_request_timeout_ms,
        )
        try:
            await outbox_relay.start()
        except Exception as exc:
            logger.warning("AgentOutboxRelay failed to start (%s); audit relay disabled for this boot.", exc)
            outbox_relay = None

    scheduler_worker: AgentSchedulerWorker | None = None
    delegation_client: IdentityDelegationClient | None = None
    agui_runtime = getattr(app.state, "agui_runtime", None)
    if settings.scheduler_enabled and agui_runtime is not None:
        if settings.internal_service_jwt_secret:
            delegation_client = IdentityDelegationClient(
                identity_service_url=settings.identity_service_url,
                internal_secret=settings.internal_service_jwt_secret,
            )
        else:
            logger.warning(
                "INTERNAL_SERVICE_JWT_SECRET is unset; AGENT_PROMPT scheduled runs will fail while REMINDER runs continue."
            )
        scheduler_worker = AgentSchedulerWorker(
            schedule_store=schedule_store,
            graph=agui_runtime.agent.graph,
            thread_store=thread_store,
            execution_recorder=execution_recorder,
            delegation_provider=delegation_client,
            model_config_resolver=app.state.model_config_resolver,
            poll_interval_ms=settings.scheduler_poll_interval_ms,
            batch_size=settings.scheduler_batch_size,
            lease_seconds=settings.scheduler_lease_seconds,
            run_timeout_seconds=settings.scheduler_run_timeout_seconds,
            prompt_policy_version=settings.prompt_policy_version,
        )
        await scheduler_worker.start()

    yield

    if scheduler_worker is not None:
        await scheduler_worker.stop()
    if delegation_client is not None:
        await delegation_client.aclose()
    if outbox_relay is not None:
        await outbox_relay.stop()
    app.state.agui_runtime = None
    app.state.tool_registry = None
    app.state.confirmation_service = None
    app.state.provider_config_repository = None
    app.state.provider_config_service = None
    app.state.model_config_resolver = None
    app.state.conversation_admin_service = None
    app.state.schedule_store = None
    await service_client.aclose()
    await store_stack.aclose()
    await checkpointer_stack.aclose()
    if app_engine is not None:
        await app_engine.dispose()
        app_engine = None
        app_session_factory = None
    app_model_gateway = None
    shutdown_telemetry()


app = FastAPI(
    title="LogiX Agent Service",
    description="Agentic AI Service for LogiX B2B Logistics Platform",
    version="0.1.0",
    lifespan=lifespan,
)
app.include_router(agui_router)
app.include_router(provider_config_router)
app.include_router(conversations_router)
app.include_router(schedules_router)


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(_: Request, exc: StarletteHTTPException) -> JSONResponse:
    """Same error body shape as the NestJS services."""
    status_phrase = {
        400: "Bad Request",
        401: "Unauthorized",
        403: "Forbidden",
        404: "Not Found",
        422: "Unprocessable Entity",
        503: "Service Unavailable",
    }.get(exc.status_code, "Error")
    return JSONResponse(
        status_code=exc.status_code,
        content={
            "statusCode": exc.status_code,
            "message": exc.detail,
            "error": status_phrase,
        },
        headers=getattr(exc, "headers", None),
    )


@app.get("/", tags=["Info"])
async def root() -> dict[str, str]:
    return {
        "service": settings.service_name,
        "version": "0.1.0",
        "status": "running",
    }


@app.get("/health/live", tags=["Health"])
async def liveness() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/health/ready", tags=["Health"])
async def readiness() -> dict[str, str]:
    if settings.environment != "test" and getattr(app.state, "agui_runtime", None) is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Agent runtime is not initialized",
        )
    try:
        session_factory = get_session_factory()
        async with session_factory() as session:
            await session.execute(text("SELECT 1"))
        return {"status": "ready"}
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Database is not ready: {exc}",
        ) from exc


@app.get("/health/ai", tags=["Health"])
async def ai_health() -> dict[str, str | bool | None]:
    return {
        "status": "configured" if app_model_gateway is not None else "uninitialized",
        "backend": settings.llm_gateway_backend,
        "default_model": settings.planner_default_model,
        "fallback_enabled": settings.llm_fallback_enabled,
    }
