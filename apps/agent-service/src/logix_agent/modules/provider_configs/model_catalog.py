"""Provider model catalogs loaded through server-side provider credentials."""

from __future__ import annotations

import re
from urllib.parse import urlparse

import httpx

from logix_agent.config import AgentSettings

GOOGLE_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"
MODEL_CATALOG_TIMEOUT_SECONDS = 10.0

_MODERN_GEMINI_PREFIX_RE = re.compile(r"^gemini-[2-9]\d*(?:\.\d+)?-")
_PINNED_SNAPSHOT_RE = re.compile(
    r"(?:-\d{3}|-\d{2}-\d{2}|-\d{2}-\d{4}|-\d{4}-\d{2})(?:-|$)"
)
_EXCLUDED_GEMINI_TOKENS = frozenset(
    {
        "image",
        "tts",
        "audio",
        "live",
        "dialog",
        "video",
        "veo",
        "imagen",
        "embedding",
        "robotics",
        "thinking",
        "vision",
        "exp",
        "latest",
        "customtools",
        "tuning",
        "aqa",
    }
)
_EXCLUDED_GEMINI_PHRASES = (
    "computer-use",
    "deep-research",
    "image-generation",
    "native-audio",
)
_EXCLUDED_OPENAI_TOKENS = frozenset(
    {
        "embedding",
        "whisper",
        "tts",
        "dall",
        "moderation",
        "realtime",
        "transcribe",
        "audio",
        "image",
        "sora",
        "babbage",
        "davinci",
    }
)


class ModelCatalogError(RuntimeError):
    """A provider model catalog could not be loaded safely."""

    code = "MODEL_CATALOG_UNAVAILABLE"


class ModelCatalogProviderNotConfiguredError(ModelCatalogError):
    code = "MODEL_CATALOG_PROVIDER_NOT_CONFIGURED"


class ModelCatalogProviderUnsupportedError(ModelCatalogError):
    code = "MODEL_CATALOG_PROVIDER_UNSUPPORTED"


def _is_usable_gemini_chat_model(model_id: str) -> bool:
    """Filter Google's /v1beta/models list to modern chat/tool-calling Gemini models."""
    lowered = model_id.strip().lower()
    if not _MODERN_GEMINI_PREFIX_RE.match(lowered):
        return False
    if any(phrase in lowered for phrase in _EXCLUDED_GEMINI_PHRASES):
        return False
    if _PINNED_SNAPSHOT_RE.search(lowered):
        return False
    tokens = set(lowered.split("-"))
    if tokens & _EXCLUDED_GEMINI_TOKENS:
        return False
    return True


def _is_usable_openai_chat_model(model_id: str) -> bool:
    """Filter OpenAI-compatible /models results to chat-capable model IDs."""
    lowered = model_id.strip().lower()
    if not lowered:
        return False
    tokens = {tok for tok in re.split(r"[-_/:.]", lowered) if tok}
    return not bool(tokens & _EXCLUDED_OPENAI_TOKENS)


def _parse_openai_models(
    payload: object,
    *,
    allowlist: set[str] | None = None,
) -> list[dict[str, str]]:
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
        raise ModelCatalogError

    by_id: dict[str, dict[str, str]] = {}
    for item in payload["data"]:
        if not isinstance(item, dict):
            continue
        raw_id = item.get("id")
        if not isinstance(raw_id, str) or not raw_id.strip():
            continue
        clean_id = raw_id.strip()
        prefixed_id = f"openai/{clean_id}"
        if allowlist:
            if clean_id not in allowlist and prefixed_id not in allowlist:
                continue
        elif not _is_usable_openai_chat_model(clean_id):
            continue
        by_id[prefixed_id] = {
            "id": prefixed_id,
            "display_name": clean_id,
        }
    return sorted(by_id.values(), key=lambda item: (item["display_name"].lower(), item["id"]))


def _parse_google_models(
    payload: object,
    *,
    allowlist: set[str] | None = None,
) -> list[dict[str, str]]:
    if not isinstance(payload, dict) or not isinstance(payload.get("models"), list):
        raise ModelCatalogError

    models: list[dict[str, str]] = []
    for item in payload["models"]:
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        methods = item.get("supportedGenerationMethods")
        display_name = item.get("displayName")
        if (
            not isinstance(name, str)
            or not name.startswith("models/")
            or not isinstance(methods, list)
            or "generateContent" not in methods
        ):
            continue
        model_id = name.removeprefix("models/").strip()
        if allowlist:
            if model_id not in allowlist:
                continue
        elif not _is_usable_gemini_chat_model(model_id):
            continue
        models.append(
            {
                "id": model_id,
                "display_name": display_name.strip() if isinstance(display_name, str) else model_id,
            }
        )
    return sorted(models, key=lambda item: item["id"])


async def _list_gemini_models(settings: AgentSettings) -> list[dict[str, str]]:
    if not settings.gemini_api_key:
        raise ModelCatalogProviderNotConfiguredError

    raw_allowlist = (settings.gemini_allowed_models or "").strip()
    allowlist = (
        {m.strip() for m in raw_allowlist.split(",") if m.strip()}
        if raw_allowlist
        else None
    )

    by_id: dict[str, dict[str, str]] = {}
    page_token: str | None = None
    try:
        async with httpx.AsyncClient(timeout=MODEL_CATALOG_TIMEOUT_SECONDS) as client:
            for _ in range(5):
                params = {"key": settings.gemini_api_key}
                if page_token:
                    params["pageToken"] = page_token
                response = await client.get(GOOGLE_MODELS_URL, params=params)
                response.raise_for_status()
                page = response.json()
                for entry in _parse_google_models(page, allowlist=allowlist):
                    by_id[entry["id"]] = entry
                page_token = page.get("nextPageToken") if isinstance(page, dict) else None
                if not isinstance(page_token, str) or not page_token:
                    break
    except (httpx.HTTPError, ValueError, TypeError) as exc:
        raise ModelCatalogError from exc
    return sorted(by_id.values(), key=lambda item: item["id"])


def _is_azure_openai_url(base_url: str) -> bool:
    """Detect Azure OpenAI / Microsoft Foundry endpoints that require api-key auth."""
    return (urlparse(base_url).hostname or "").lower().endswith(".azure.com")


def _models_from_allowlist(allowlist: set[str]) -> list[dict[str, str]]:
    """Build catalog options from an explicit allowlist when /models is unavailable."""
    by_id: dict[str, dict[str, str]] = {}
    for raw in allowlist:
        clean_id = raw.strip().removeprefix("openai/").strip()
        if not clean_id:
            continue
        prefixed_id = f"openai/{clean_id}"
        by_id[prefixed_id] = {
            "id": prefixed_id,
            "display_name": clean_id,
        }
    return sorted(by_id.values(), key=lambda item: (item["display_name"].lower(), item["id"]))


async def _list_openai_models(
    settings: AgentSettings,
    *,
    base_url: str | None = None,
) -> list[dict[str, str]]:
    if not settings.openai_api_key:
        raise ModelCatalogProviderNotConfiguredError

    effective_base = (
        base_url or settings.openai_base_url or DEFAULT_OPENAI_BASE_URL
    ).strip().rstrip("/")
    raw_allowlist = (settings.openai_allowed_models or "").strip()
    allowlist = (
        {m.strip() for m in raw_allowlist.split(",") if m.strip()}
        if raw_allowlist
        else None
    )

    headers = {"Authorization": f"Bearer {settings.openai_api_key}"}
    if _is_azure_openai_url(effective_base):
        headers["api-key"] = settings.openai_api_key

    try:
        async with httpx.AsyncClient(timeout=MODEL_CATALOG_TIMEOUT_SECONDS) as client:
            response = await client.get(
                f"{effective_base}/models",
                headers=headers,
            )
            response.raise_for_status()
            payload = response.json()
        models = _parse_openai_models(payload, allowlist=allowlist)
    except (httpx.HTTPError, ValueError, TypeError, ModelCatalogError) as exc:
        if allowlist:
            return _models_from_allowlist(allowlist)
        if isinstance(exc, ModelCatalogError):
            raise
        raise ModelCatalogError from exc

    if not models and allowlist:
        return _models_from_allowlist(allowlist)
    return models


async def list_provider_models(
    provider: str,
    *,
    settings: AgentSettings,
    base_url: str | None = None,
) -> list[dict[str, str]]:
    normalized = provider.strip().lower()
    if normalized == "gemini":
        return await _list_gemini_models(settings)
    if normalized == "openai":
        return await _list_openai_models(settings, base_url=base_url)
    raise ModelCatalogProviderUnsupportedError


__all__ = [
    "ModelCatalogError",
    "ModelCatalogProviderNotConfiguredError",
    "ModelCatalogProviderUnsupportedError",
    "_is_usable_gemini_chat_model",
    "_is_usable_openai_chat_model",
    "_parse_google_models",
    "_parse_openai_models",
    "list_provider_models",
]
