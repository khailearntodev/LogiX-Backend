import pytest

from logix_agent.config import AgentSettings
from logix_agent.modules.provider_configs.catalog import (
    ProviderCatalogError,
    configured_provider_specs,
    require_configured_provider,
    validate_model_for_provider,
)
from logix_agent.modules.provider_configs.model_catalog import (
    _is_usable_gemini_chat_model,
    _is_usable_openai_chat_model,
    _list_openai_models,
    _parse_google_models,
    _parse_openai_models,
)


def test_configured_provider_catalog_exposes_availability_without_secret_values():
    settings = AgentSettings(
        environment="test",
        gemini_api_key="gemini-secret",
        openai_api_key="openai-secret",
    )

    providers = configured_provider_specs(settings)

    assert {provider.provider for provider in providers} == {"gemini", "openai", "fake"}
    assert all(not hasattr(provider, "api_key") for provider in providers)
    assert all("secret" not in repr(provider) for provider in providers)


def test_provider_requires_service_level_key(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    settings = AgentSettings(_env_file=None, environment="test")

    with pytest.raises(ProviderCatalogError, match="not configured"):
        require_configured_provider("openai", settings)


def test_provider_model_prefix_is_validated_before_runtime():
    settings = AgentSettings(environment="test", openai_api_key="test-key")

    validate_model_for_provider("openai", "openai/gpt-4o-mini", settings)

    with pytest.raises(ProviderCatalogError, match="does not match provider"):
        validate_model_for_provider("openai", "claude-sonnet", settings)


def test_fake_provider_is_unavailable_outside_development():
    settings = AgentSettings(environment="production")

    with pytest.raises(ProviderCatalogError, match="not configured"):
        require_configured_provider("fake", settings)


def test_parse_google_models_filters_out_specialized_and_pinned_models():
    payload = {
        "models": [
            {
                "name": f"models/{model_id}",
                "displayName": model_id,
                "supportedGenerationMethods": ["generateContent"],
            }
            for model_id in [
                "gemini-2.5-flash",
                "gemini-2.5-flash-lite",
                "gemini-2.5-pro",
                "gemini-2.0-flash",
                "gemini-3-flash-preview",
                "gemini-3.1-pro-preview",
                # Should be filtered out
                "gemini-2.5-flash-image",
                "gemini-2.5-flash-preview-tts",
                "gemini-2.5-flash-native-audio-preview-12-2025",
                "gemini-2.5-computer-use-preview-10-2025",
                "gemini-robotics-er-1.5-preview",
                "gemini-2.0-flash-exp",
                "gemini-2.0-flash-thinking-exp-01-21",
                "gemini-2.0-flash-001",
                "gemini-2.5-flash-preview-05-20",
                "gemini-1.5-pro",
                "gemini-flash-latest",
                "gemini-embedding-001",
            ]
        ]
    }

    parsed = _parse_google_models(payload)
    ids = [entry["id"] for entry in parsed]

    assert ids == [
        "gemini-2.0-flash",
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite",
        "gemini-2.5-pro",
        "gemini-3-flash-preview",
        "gemini-3.1-pro-preview",
    ]
    assert _is_usable_gemini_chat_model("gemini-2.5-flash") is True
    assert _is_usable_gemini_chat_model("gemini-2.5-flash-image") is False


def test_parse_google_models_respects_explicit_allowlist():
    payload = {
        "models": [
            {
                "name": "models/gemini-2.5-flash",
                "displayName": "Gemini 2.5 Flash",
                "supportedGenerationMethods": ["generateContent"],
            },
            {
                "name": "models/gemini-2.0-flash-001",
                "displayName": "Gemini 2.0 Flash 001",
                "supportedGenerationMethods": ["generateContent"],
            },
        ]
    }

    parsed = _parse_google_models(payload, allowlist={"gemini-2.0-flash-001"})
    assert [entry["id"] for entry in parsed] == ["gemini-2.0-flash-001"]


def test_parse_openai_models_filters_non_chat_and_prefixes_openai():
    payload = {
        "data": [
            {"id": "gpt-4o-mini"},
            {"id": "deepseek-chat"},
            {"id": "openai/gpt-4o"},
            {"id": "anthropic/claude-3.5-sonnet"},
            {"id": "text-embedding-3-small"},
            {"id": "whisper-1"},
            {"id": "tts-1"},
            {"id": "dall-e-3"},
            {"id": "omni-moderation-latest"},
            {"id": "gpt-4o-realtime-preview"},
        ]
    }

    parsed = _parse_openai_models(payload)

    assert parsed == [
        {"id": "openai/anthropic/claude-3.5-sonnet", "display_name": "anthropic/claude-3.5-sonnet"},
        {"id": "openai/deepseek-chat", "display_name": "deepseek-chat"},
        {"id": "openai/gpt-4o-mini", "display_name": "gpt-4o-mini"},
        {"id": "openai/openai/gpt-4o", "display_name": "openai/gpt-4o"},
    ]
    assert _is_usable_openai_chat_model("deepseek-chat") is True
    assert _is_usable_openai_chat_model("text-embedding-3-large") is False


def test_parse_openai_models_respects_allowlist():
    payload = {
        "data": [
            {"id": "gpt-4o-mini"},
            {"id": "deepseek-chat"},
            {"id": "text-embedding-3-small"},
        ]
    }

    parsed = _parse_openai_models(payload, allowlist={"deepseek-chat", "openai/gpt-4o-mini"})
    assert [entry["id"] for entry in parsed] == ["openai/deepseek-chat", "openai/gpt-4o-mini"]


@pytest.mark.asyncio
async def test_list_openai_models_sends_azure_api_key_header(monkeypatch: pytest.MonkeyPatch):
    import httpx

    captured_headers: dict[str, str] = {}

    class _FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return {"data": [{"id": "gpt-4.1"}]}

    class _FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url: str, headers: dict[str, str] | None = None):
            captured_headers.update(headers or {})
            return _FakeResponse()

    monkeypatch.setattr(httpx, "AsyncClient", _FakeClient)

    settings = AgentSettings(
        _env_file=None,
        environment="production",
        openai_api_key="azure-foundry-secret",
        openai_base_url="https://demo.services.ai.azure.com/openai/v1",
    )
    models = await _list_openai_models(settings)
    assert models == [{"id": "openai/gpt-4.1", "display_name": "gpt-4.1"}]
    assert captured_headers["api-key"] == "azure-foundry-secret"
    assert captured_headers["Authorization"] == "Bearer azure-foundry-secret"


@pytest.mark.asyncio
async def test_list_openai_models_falls_back_to_allowlist_on_http_error(
    monkeypatch: pytest.MonkeyPatch,
):
    import httpx

    class _FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url: str, headers: dict[str, str] | None = None):
            req = httpx.Request("GET", url)
            resp = httpx.Response(404, request=req)
            raise httpx.HTTPStatusError("Not Found", request=req, response=resp)

    monkeypatch.setattr(httpx, "AsyncClient", _FakeClient)

    settings = AgentSettings(
        _env_file=None,
        environment="production",
        openai_api_key="azure-foundry-secret",
        openai_base_url="https://demo.services.ai.azure.com/openai/v1",
        openai_allowed_models="openai/gpt-4.1",
    )
    models = await _list_openai_models(settings)
    assert models == [{"id": "openai/gpt-4.1", "display_name": "gpt-4.1"}]

