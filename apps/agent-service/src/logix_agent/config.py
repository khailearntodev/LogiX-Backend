from __future__ import annotations

import os
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

_SERVICE_DIR = Path(__file__).resolve().parent.parent.parent
_ENV_FILE = _SERVICE_DIR / ".env"


class AgentSettings(BaseSettings):
    service_name: str = "agent-service"
    port: int = 8001
    environment: str = "development"
    database_url: str | None = None
    db_pool_size: int = 5
    db_max_overflow: int = 5
    checkpointer_pool_max_size: int = 10
    store_pool_max_size: int = 5
    log_level: str = "INFO"

    # ── Auth ─────────────────────────────────────────────────────
    # Must equal identity-service JWT_SECRET; requests are rejected while unset.
    jwt_secret: str | None = None
    # Must equal identity-service INTERNAL_SERVICE_JWT_SECRET for scheduled background runs.
    internal_service_jwt_secret: str | None = None

    # ── Downstream services (tool calls) ─────────────────────────
    identity_service_url: str = "http://localhost:3001"
    order_service_url: str = "http://localhost:3002"
    master_data_service_url: str = "http://localhost:3003"
    inventory_service_url: str = "http://localhost:3004"
    fulfillment_service_url: str = "http://localhost:3005"
    transport_service_url: str = "http://localhost:3006"
    route_optimizer_service_url: str = "http://localhost:8003"
    forecast_service_url: str = "http://localhost:8002"
    tool_http_timeout_seconds: float = 10.0
    forecast_http_timeout_seconds: float = 45.0
    route_optimizer_http_timeout_seconds: float = 30.0
    tool_http_max_attempts: int = 2

    # ── Agent built on LangChain's create_agent (modules/agent) ──
    # "provider:model" string; the Gemini key below is the only one wired so far.
    agent_model: str = "google_genai:gemini-2.5-flash"

    # ── LLM Gateway ──────────────────────────────────────────────
    llm_gateway_backend: str = "gemini"  # "gemini" | "openai_sdk" | "litellm_sdk" | "fake"
    gemini_api_key: str | None = None
    planner_default_model: str = "gemini-2.5-flash"
    planner_fallback_model: str | None = None
    default_model_provider: str | None = None
    default_model_name: str | None = None
    gemini_allowed_models: str | None = None
    openai_allowed_models: str | None = None
    llm_timeout_seconds: int = 30
    llm_max_attempts: int = 2
    llm_fallback_enabled: bool = False

    # ── LiteLLM / OpenAI provider keys ───────────────────────────
    openai_api_key: str | None = None
    openai_base_url: str | None = None
    anthropic_api_key: str | None = None
    azure_api_key: str | None = None
    azure_api_base: str | None = None
    azure_api_version: str | None = None
    ollama_api_base: str | None = None

    # ── Context window management ────────────────────────────────
    planner_max_context_tokens: int = 12000
    planner_max_history_messages: int = 30

    # ── Long-term memory (LangGraph Store) ───────────────────────
    planner_memory_max_items: int = 15
    planner_memory_max_chars: int = 1500

    # ── Observability & OpenTelemetry ────────────────────────────
    otel_enabled: bool = False
    otel_service_name: str = "logix-agent-service"
    otel_exporter_otlp_endpoint: str = "http://localhost:4318/v1/traces"

    # ── Prompt policy ────────────────────────────────────────────
    prompt_policy_version: str = "v1"
    planner_tenant_instructions_max_chars: int = 2000
    planner_tenant_instructions_cache_ttl_seconds: int = 60

    # ── Kafka & Outbox Relay (Audit Events) ──────────────────────
    kafka_brokers: str | None = None
    kafka_client_id: str = "agent-service"
    kafka_agent_topic: str = "logix.agent.events.v1"
    kafka_producer_request_timeout_ms: int = 3000
    outbox_interval_ms: int = 1000
    outbox_batch_size: int = 20
    outbox_retry_base_ms: int = 1000
    outbox_retry_max_ms: int = 60000

    # ── Scheduled Tasks ──────────────────────────────────────────
    default_timezone: str = "Asia/Ho_Chi_Minh"
    scheduler_enabled: bool = True
    scheduler_poll_interval_ms: int = 5000
    scheduler_batch_size: int = 5
    scheduler_lease_seconds: int = 120
    scheduler_run_timeout_seconds: int = 60
    scheduler_min_interval_seconds: int = 300
    scheduler_max_active_per_user: int = 10
    scheduler_max_active_per_tenant: int = 50
    scheduler_max_prompt_chars: int = 1000
    scheduler_max_name_chars: int = 200
    scheduler_run_max_steps: int = 5


    model_config = SettingsConfigDict(
        env_file=(_ENV_FILE, ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )


settings = AgentSettings()

if settings.database_url:
    os.environ.setdefault("DATABASE_URL", settings.database_url)

if settings.gemini_api_key:
    os.environ.setdefault("GEMINI_API_KEY", settings.gemini_api_key)
    os.environ.setdefault("GOOGLE_API_KEY", settings.gemini_api_key)
