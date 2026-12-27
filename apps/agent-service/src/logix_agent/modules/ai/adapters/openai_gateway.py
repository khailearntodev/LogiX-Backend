"""OpenAI adapter for the ModelGateway port.

This adapter implements the ``ModelGateway`` protocol using the official
OpenAI Python SDK (``openai.AsyncOpenAI`` Chat Completions API).
It is a *pure* provider adapter:

* Text generation and structured output
* Function / tool calling (non-streaming & streaming)
* Token usage tracking
* Profile lookup via ``ModelProfileRegistry``
* Mapping OpenAI SDK exceptions to LogiX ``ModelGatewayError`` hierarchy

Capability validation, bounded retry and fallback chaining are provider-agnostic
and live in ``logix_agent.modules.ai.policies``.

Design reference: ``ai-services-technical-design.md`` §8.5, §20.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from collections.abc import AsyncIterator, Sequence
from typing import Any
from urllib.parse import urlparse

import openai
from openai import AsyncOpenAI

from logix_agent.modules.ai.contracts import (
    FinishReason,
    ModelProfile,
    ModelRequest,
    ModelResponse,
    ModelStreamChunk,
    ModelToolCall,
    ModelUsage,
    ToolDefinition,
)
from logix_agent.modules.ai.errors import (
    ModelGatewayError,
    ModelRateLimitError,
    ModelTimeoutError,
    ModelUnavailableError,
)
from logix_agent.modules.ai.ports import ModelProfileRegistry

GATEWAY_BACKEND = "openai_sdk"


class OpenAIModelGateway:
    """Concrete ModelGateway that delegates to OpenAI Chat Completions API.

    Parameters
    ----------
    profile_registry:
        Registry for resolving logical profile names (e.g. ``planner-default``)
        to model configurations.
    client:
        Optional pre-configured ``AsyncOpenAI`` client for testing or custom wiring.
    api_key:
        Optional OpenAI API key. Falls back to ``OPENAI_API_KEY`` env var.
    base_url:
        Optional custom base URL for OpenAI-compatible endpoints.
    """

    def __init__(
        self,
        *,
        profile_registry: ModelProfileRegistry,
        client: AsyncOpenAI | None = None,
        api_key: str | None = None,
        base_url: str | None = None,
    ) -> None:
        self._profile_registry = profile_registry
        self._client = client
        self._api_key = api_key
        self._base_url = base_url

    def _get_client(self) -> AsyncOpenAI:
        """Return the AsyncOpenAI client, initializing lazily if needed."""
        if self._client is None:
            key = self._api_key or os.environ.get("OPENAI_API_KEY")
            if not key:
                raise ModelGatewayError(
                    "OpenAI API key is not configured. "
                    "Set OPENAI_API_KEY environment variable or settings.openai_api_key.",
                    retryable=False,
                )
            base_url = (self._base_url or os.environ.get("OPENAI_BASE_URL") or "").strip() or None
            client_kwargs: dict[str, Any] = {"api_key": key}
            if base_url:
                client_kwargs["base_url"] = base_url
                if (urlparse(base_url).hostname or "").lower().endswith(".azure.com"):
                    client_kwargs["default_headers"] = {"api-key": key}
            self._client = AsyncOpenAI(**client_kwargs)
        return self._client

    # ── ModelGateway protocol implementation ─────────────────────

    async def generate(
        self,
        request: ModelRequest,
        *,
        tools: Sequence[ToolDefinition] = (),
    ) -> ModelResponse:
        """Generate content or tool calls via OpenAI for the requested profile."""
        profile = self._profile_registry.require(request.model_profile)
        return await self._invoke_openai(profile, request, tools)

    async def stream(
        self,
        request: ModelRequest,
        *,
        tools: Sequence[ToolDefinition] = (),
    ) -> AsyncIterator[ModelStreamChunk]:
        """Stream incremental text deltas and tool calls via OpenAI."""
        profile = self._profile_registry.require(request.model_profile)
        call_kwargs, timeout_sec = self._build_call_kwargs(
            profile, request, tools, stream=True
        )
        model_name = call_kwargs["model"]
        start_time = time.monotonic()

        accumulated_tools: dict[int, dict[str, Any]] = {}
        latest_usage: ModelUsage | None = None
        last_raw_finish: str | None = None
        provider_request_id: str | None = None

        try:
            client = self._get_client()
            async with asyncio.timeout(timeout_sec):
                raw_stream = await client.chat.completions.create(**call_kwargs)
                async for raw_chunk in raw_stream:
                    req_id = getattr(raw_chunk, "id", None)
                    if req_id:
                        provider_request_id = req_id

                    chunk_usage = self._extract_usage(raw_chunk)
                    if chunk_usage is not None:
                        latest_usage = chunk_usage

                    choices = getattr(raw_chunk, "choices", None) or []
                    choice = choices[0] if choices else None
                    if not choice:
                        continue

                    raw_finish = getattr(choice, "finish_reason", None)
                    if raw_finish:
                        last_raw_finish = raw_finish

                    delta = getattr(choice, "delta", None)
                    if not delta:
                        continue

                    self._accumulate_delta_tools(accumulated_tools, delta)
                    delta_text = getattr(delta, "content", None)
                    if isinstance(delta_text, str) and delta_text:
                        yield ModelStreamChunk(
                            provider="openai",
                            model=model_name,
                            model_profile=profile.profile_name,
                            gateway_backend=GATEWAY_BACKEND,
                            content_delta=delta_text,
                            provider_request_id=provider_request_id,
                        )
        except TimeoutError as exc:
            raise ModelTimeoutError(
                f"OpenAI stream timed out after {timeout_sec}s for model '{model_name}'"
            ) from exc
        except ModelGatewayError:
            raise
        except Exception as exc:
            raise self._map_error(exc, model_name) from exc

        tool_calls = self._finalize_accumulated_tools(accumulated_tools)
        finish_reason = self._resolve_finish_reason(last_raw_finish, tool_calls)
        latency_ms = int((time.monotonic() - start_time) * 1000)

        yield ModelStreamChunk(
            provider="openai",
            model=model_name,
            model_profile=profile.profile_name,
            gateway_backend=GATEWAY_BACKEND,
            content_delta="",
            tool_calls=tool_calls,
            finish_reason=finish_reason,
            usage=latest_usage or ModelUsage(),
            latency_ms=latency_ms,
            provider_request_id=provider_request_id,
        )

    # ── Request preparation & invocation ─────────────────────────

    @staticmethod
    def _normalize_model_name(raw_model: str) -> str:
        """Strip ``openai/`` catalog prefix before sending to the OpenAI SDK."""
        return raw_model.strip().removeprefix("openai/").strip()

    @staticmethod
    def _build_messages(messages: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
        """Convert internal gateway message dicts to OpenAI Chat Completions format."""
        result: list[dict[str, Any]] = []
        for idx, msg in enumerate(messages):
            role = str(msg.get("role", "user"))
            raw_content = msg.get("content")
            content_str = (
                raw_content
                if isinstance(raw_content, str)
                else ("" if raw_content is None else json.dumps(raw_content, ensure_ascii=False))
            )

            if role == "assistant" and msg.get("tool_calls"):
                formatted_calls: list[dict[str, Any]] = []
                for tc_idx, tc in enumerate(msg.get("tool_calls") or []):
                    fn_obj = tc.get("function")
                    if isinstance(fn_obj, dict):
                        fn_name = str(fn_obj.get("name") or "")
                        raw_args = fn_obj.get("arguments")
                    else:
                        fn_name = str(tc.get("name") or "")
                        raw_args = tc.get("arguments")

                    if isinstance(raw_args, str):
                        args_str = raw_args
                    elif raw_args is None:
                        args_str = "{}"
                    else:
                        args_str = json.dumps(raw_args, ensure_ascii=False)

                    tc_id = tc.get("id") or f"call_{fn_name or 'tool'}_{idx}_{tc_idx}"
                    formatted_calls.append(
                        {
                            "id": str(tc_id),
                            "type": "function",
                            "function": {
                                "name": fn_name,
                                "arguments": args_str,
                            },
                        }
                    )

                out_msg: dict[str, Any] = {
                    "role": "assistant",
                    "content": content_str if content_str else None,
                    "tool_calls": formatted_calls,
                }
                result.append(out_msg)
            elif role in ("tool", "function"):
                tool_msg: dict[str, Any] = {
                    "role": "tool",
                    "content": content_str,
                }
                if msg.get("tool_call_id"):
                    tool_msg["tool_call_id"] = str(msg["tool_call_id"])
                result.append(tool_msg)
            else:
                result.append({"role": role, "content": content_str})

        return result

    @staticmethod
    def _build_tools(tools: Sequence[ToolDefinition]) -> list[dict[str, Any]] | None:
        """Convert ToolDefinition list to OpenAI Chat Completions tool dicts."""
        if not tools:
            return None

        return [
            {
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": (
                        t.input_schema
                        if t.input_schema
                        else {"type": "object", "properties": {}}
                    ),
                },
            }
            for t in tools
        ]

    @staticmethod
    def _build_response_format(schema: dict[str, Any] | None) -> dict[str, Any] | None:
        """Convert structured_response_schema into OpenAI response_format."""
        if not schema:
            return None
        return {
            "type": "json_schema",
            "json_schema": {
                "name": "structured_response",
                "schema": schema,
                "strict": False,
            },
        }

    def _build_call_kwargs(
        self,
        profile: ModelProfile,
        request: ModelRequest,
        tools: Sequence[ToolDefinition],
        *,
        stream: bool = False,
    ) -> tuple[dict[str, Any], int]:
        """Build kwargs for ``client.chat.completions.create()`` and timeout seconds."""
        model_name = self._normalize_model_name(profile.model)
        timeout_sec = request.timeout_override or profile.timeout_seconds

        call_kwargs: dict[str, Any] = {
            "model": model_name,
            "messages": self._build_messages(request.messages),
            "timeout": timeout_sec,
        }

        openai_tools = self._build_tools(tools)
        if openai_tools:
            call_kwargs["tools"] = openai_tools
            call_kwargs["tool_choice"] = "auto"

        response_format = self._build_response_format(request.structured_response_schema)
        if response_format:
            call_kwargs["response_format"] = response_format

        if stream:
            call_kwargs["stream"] = True
            call_kwargs["stream_options"] = {"include_usage": True}

        return call_kwargs, timeout_sec

    async def _invoke_openai(
        self,
        profile: ModelProfile,
        request: ModelRequest,
        tools: Sequence[ToolDefinition],
    ) -> ModelResponse:
        """Execute a non-streaming Chat Completions call and normalize the response."""
        call_kwargs, timeout_sec = self._build_call_kwargs(
            profile, request, tools, stream=False
        )
        model_name = call_kwargs["model"]

        start_time = time.monotonic()
        try:
            client = self._get_client()
            raw_response = await asyncio.wait_for(
                client.chat.completions.create(**call_kwargs),
                timeout=timeout_sec,
            )
        except TimeoutError as exc:
            raise ModelTimeoutError(
                f"OpenAI call timed out after {timeout_sec}s for model '{model_name}'"
            ) from exc
        except ModelGatewayError:
            raise
        except Exception as exc:
            raise self._map_error(exc, model_name) from exc

        latency_ms = int((time.monotonic() - start_time) * 1000)
        return self._normalize_response(
            raw=raw_response,
            model_name=model_name,
            profile_name=profile.profile_name,
            latency_ms=latency_ms,
        )

    # ── Response & stream parsing ────────────────────────────────

    @staticmethod
    def _parse_tool_arguments(args_raw: Any) -> dict[str, Any]:
        """Parse JSON tool arguments safely into a dictionary."""
        if isinstance(args_raw, str):
            try:
                args = json.loads(args_raw)
                return args if isinstance(args, dict) else {"value": args}
            except (json.JSONDecodeError, TypeError):
                return {"raw": args_raw}
        if isinstance(args_raw, dict):
            return args_raw
        return {}

    @staticmethod
    def _resolve_finish_reason(
        raw_finish: str | None,
        tool_calls: Sequence[ModelToolCall],
    ) -> FinishReason:
        """Map OpenAI finish_reason to internal FinishReason."""
        if tool_calls:
            return FinishReason.TOOL_CALL
        if raw_finish == "length":
            return FinishReason.LENGTH
        return FinishReason.STOP

    @staticmethod
    def _extract_usage(raw: Any) -> ModelUsage | None:
        """Extract token usage metadata from an OpenAI response or chunk."""
        raw_usage = getattr(raw, "usage", None)
        if not raw_usage:
            return None
        return ModelUsage(
            input_tokens=getattr(raw_usage, "prompt_tokens", None),
            output_tokens=getattr(raw_usage, "completion_tokens", None),
            total_tokens=getattr(raw_usage, "total_tokens", None),
        )

    @staticmethod
    def _accumulate_delta_tools(
        accumulated: dict[int, dict[str, Any]],
        delta: Any,
    ) -> None:
        """Accumulate streaming tool-call fragments keyed by choice delta index."""
        delta_tools = getattr(delta, "tool_calls", None)
        if not delta_tools:
            return
        for tc_delta in delta_tools:
            idx = getattr(tc_delta, "index", None)
            if idx is None:
                idx = len(accumulated)
            entry = accumulated.setdefault(
                idx,
                {"id": None, "name": "", "arguments_parts": [], "arguments_dict": None},
            )
            tc_id = getattr(tc_delta, "id", None)
            if tc_id:
                entry["id"] = tc_id
            fn = getattr(tc_delta, "function", None)
            if fn:
                fn_name = getattr(fn, "name", None)
                if fn_name:
                    entry["name"] += fn_name
                fn_args = getattr(fn, "arguments", None)
                if isinstance(fn_args, str) and fn_args:
                    entry["arguments_parts"].append(fn_args)
                elif isinstance(fn_args, dict):
                    entry["arguments_dict"] = fn_args

    @classmethod
    def _finalize_accumulated_tools(
        cls,
        accumulated: dict[int, dict[str, Any]],
    ) -> list[ModelToolCall]:
        """Convert accumulated delta tool fragments into normalized ModelToolCalls."""
        tool_calls: list[ModelToolCall] = []
        for idx in sorted(accumulated):
            entry = accumulated[idx]
            name = entry["name"] or f"tool_{idx}"
            if entry["arguments_dict"] is not None:
                args = entry["arguments_dict"]
            else:
                raw_args = "".join(entry["arguments_parts"])
                args = cls._parse_tool_arguments(raw_args) if raw_args else {}
            tool_calls.append(
                ModelToolCall(
                    id=entry["id"] or f"call_{name}_{len(tool_calls)}",
                    name=name,
                    arguments=args,
                )
            )
        return tool_calls

    def _normalize_response(
        self,
        *,
        raw: Any,
        model_name: str,
        profile_name: str,
        latency_ms: int,
    ) -> ModelResponse:
        """Map an OpenAI ChatCompletion response to normalized ModelResponse."""
        choices = getattr(raw, "choices", None) or []
        choice = choices[0] if choices else None
        message = getattr(choice, "message", None) if choice else None

        tool_calls: list[ModelToolCall] = []
        raw_tool_calls = getattr(message, "tool_calls", None) if message else None
        if raw_tool_calls:
            for tc in raw_tool_calls:
                fn = getattr(tc, "function", None)
                fn_name = getattr(fn, "name", "") if fn else ""
                fn_args = getattr(fn, "arguments", None) if fn else None
                args = self._parse_tool_arguments(fn_args)
                tool_calls.append(
                    ModelToolCall(
                        id=getattr(tc, "id", None) or f"call_{fn_name}_{len(tool_calls)}",
                        name=fn_name,
                        arguments=args,
                    )
                )

        raw_finish = getattr(choice, "finish_reason", None) if choice else None
        finish_reason = self._resolve_finish_reason(raw_finish, tool_calls)
        usage = self._extract_usage(raw) or ModelUsage()

        raw_content = getattr(message, "content", None) if message else None
        text_content = raw_content if isinstance(raw_content, str) and raw_content else None

        raw_id = getattr(raw, "id", None)
        provider_request_id = str(raw_id) if raw_id else None

        return ModelResponse(
            provider="openai",
            model=model_name,
            model_profile=profile_name,
            gateway_backend=GATEWAY_BACKEND,
            content=text_content,
            tool_calls=tool_calls,
            finish_reason=finish_reason,
            usage=usage,
            latency_ms=latency_ms,
            provider_request_id=provider_request_id,
        )

    # ── Error mapping ────────────────────────────────────────────

    @staticmethod
    def _map_error(exc: Exception, model_name: str) -> ModelGatewayError:
        """Map OpenAI SDK exceptions to the ModelGatewayError hierarchy."""
        msg = str(exc)

        if isinstance(exc, openai.RateLimitError):
            return ModelRateLimitError(
                f"OpenAI rate limit exceeded for model '{model_name}': {msg}"
            )

        # APITimeoutError subclasses APIConnectionError in openai SDK, so check it first.
        if isinstance(exc, openai.APITimeoutError):
            return ModelTimeoutError(
                f"OpenAI request timed out for model '{model_name}': {msg}"
            )

        if isinstance(exc, (openai.InternalServerError, openai.APIConnectionError)):
            return ModelUnavailableError(
                f"OpenAI unavailable for model '{model_name}': {msg}"
            )

        if isinstance(exc, (openai.AuthenticationError, openai.PermissionDeniedError)):
            return ModelGatewayError(
                f"OpenAI authentication/permission error for model '{model_name}': {msg}",
                retryable=False,
            )

        if isinstance(exc, openai.BadRequestError):
            return ModelGatewayError(
                f"OpenAI bad request for model '{model_name}': {msg}",
                retryable=False,
            )

        if isinstance(exc, openai.NotFoundError):
            return ModelGatewayError(
                f"OpenAI model not found '{model_name}': {msg}",
                retryable=False,
            )

        if isinstance(exc, openai.APIStatusError):
            status_code = getattr(exc, "status_code", None)
            if status_code is not None and status_code >= 500:
                return ModelUnavailableError(
                    f"OpenAI server error ({status_code}) for model '{model_name}': {msg}"
                )
            return ModelGatewayError(
                f"OpenAI API error ({status_code}) for model '{model_name}': {msg}",
                retryable=False,
            )

        return ModelGatewayError(
            f"OpenAI error for model '{model_name}': {msg}",
            retryable=False,
        )
