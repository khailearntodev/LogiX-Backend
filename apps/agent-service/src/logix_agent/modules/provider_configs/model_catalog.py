"""Provider model catalogs loaded through server-side provider credentials."""

from __future__ import annotations

import re

import httpx

from logix_agent.config import AgentSettings

GOOGLE_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models"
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


async def list_provider_models(
    provider: str,
    *,
    settings: AgentSettings,
) -> list[dict[str, str]]:
    normalized = provider.strip().lower()
    if normalized != "gemini":
        raise ModelCatalogProviderUnsupportedError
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


__all__ = [
    "ModelCatalogError",
    "ModelCatalogProviderNotConfiguredError",
    "ModelCatalogProviderUnsupportedError",
    "_is_usable_gemini_chat_model",
    "_parse_google_models",
    "list_provider_models",
]
