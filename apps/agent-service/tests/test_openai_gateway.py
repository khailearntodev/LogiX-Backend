"""Unit tests for OpenAIModelGateway (pure provider adapter)."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import openai
import pytest

from logix_agent.config import AgentSettings
from logix_agent.modules.ai.adapters.openai_gateway import (
    GATEWAY_BACKEND,
    OpenAIModelGateway,
)
from logix_agent.modules.ai.contracts import (
    FinishReason,
    ModelRequest,
    ToolDefinition,
)
from logix_agent.modules.ai.errors import (
    ModelGatewayError,
    ModelRateLimitError,
    ModelTimeoutError,
    ModelUnavailableError,
)
from logix_agent.modules.ai.model_profiles import ConfigModelProfileRegistry


def _request(profile: str = "planner-default", **overrides) -> ModelRequest:
    payload = {
        "model_profile": profile,
        "tenant_id": "TENANT-01",
        "correlation_id": "01J-CORR",
        "messages": [{"role": "user", "content": "Help me plan"}],
    }
    payload.update(overrides)
    return ModelRequest(**payload)


def _make_profile_registry(**kwargs) -> ConfigModelProfileRegistry:
    defaults = {
        "planner_default_model": "openai/gpt-4o-mini",
        "llm_fallback_enabled": False,
    }
    defaults.update(kwargs)
    return ConfigModelProfileRegistry(AgentSettings(**defaults))


def _mock_client(create_impl) -> SimpleNamespace:
    return SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=create_impl),
        )
    )


def _mock_completion(
    *,
    content: str | None = "Here is the plan.",
    tool_calls: list | None = None,
    prompt_tokens: int = 100,
    completion_tokens: int = 25,
    total_tokens: int = 125,
    finish_reason: str = "stop",
    response_id: str = "chatcmpl-test-123",
) -> SimpleNamespace:
    message = SimpleNamespace(
        content=content,
        tool_calls=tool_calls,
        role="assistant",
    )
    choice = SimpleNamespace(
        message=message,
        finish_reason=finish_reason,
        index=0,
    )
    usage = SimpleNamespace(
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
    )
    return SimpleNamespace(
        choices=[choice],
        usage=usage,
        id=response_id,
        model="gpt-4o-mini",
    )


def _mock_tool_call(
    name: str = "get_order_status",
    arguments: dict | None = None,
    call_id: str = "call_abc123",
) -> SimpleNamespace:
    args = arguments if arguments is not None else {"order_id": "ORD-001"}
    return SimpleNamespace(
        id=call_id,
        type="function",
        function=SimpleNamespace(
            name=name,
            arguments=json.dumps(args),
        ),
    )


def _http_response(status_code: int) -> httpx.Response:
    req = httpx.Request("POST", "https://api.openai.com/v1/chat/completions")
    return httpx.Response(status_code, request=req)


@pytest.mark.asyncio
async def test_openai_gateway_success_text() -> None:
    registry = _make_profile_registry()
    create_mock = AsyncMock(return_value=_mock_completion())
    gateway = OpenAIModelGateway(
        profile_registry=registry,
        client=_mock_client(create_mock),
    )

    response = await gateway.generate(_request())

    assert response.provider == "openai"
    assert response.model == "gpt-4o-mini"
    assert response.model_profile == "planner-default"
    assert response.gateway_backend == GATEWAY_BACKEND
    assert response.content == "Here is the plan."
    assert response.finish_reason == FinishReason.STOP
    assert response.usage.input_tokens == 100
    assert response.usage.output_tokens == 25
    assert response.usage.total_tokens == 125
    assert response.provider_request_id == "chatcmpl-test-123"
    assert response.latency_ms is not None and response.latency_ms >= 0
    assert create_mock.call_args.kwargs["model"] == "gpt-4o-mini"


@pytest.mark.asyncio
async def test_openai_gateway_tool_calling_and_history_conversion() -> None:
    registry = _make_profile_registry()
    create_mock = AsyncMock(
        return_value=_mock_completion(
            content=None,
            tool_calls=[_mock_tool_call("check_inventory", {"sku": "SKU-9"}, "call_next")],
            finish_reason="tool_calls",
        )
    )
    gateway = OpenAIModelGateway(
        profile_registry=registry,
        client=_mock_client(create_mock),
    )

    req = _request(
        messages=[
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "Check order ORD-1"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "name": "get_order",
                        "arguments": {"order_id": "ORD-1"},
                        "id": "call_prev_1",
                        "thought_signature": "opaque-sig",
                    }
                ],
            },
            {
                "role": "tool",
                "name": "get_order",
                "tool_call_id": "call_prev_1",
                "content": '{"sku": "SKU-9"}',
            },
        ]
    )
    tools = [
        ToolDefinition(
            name="check_inventory",
            description="Check warehouse inventory",
            input_schema={
                "type": "object",
                "properties": {"sku": {"type": "string"}},
                "required": ["sku"],
            },
        )
    ]

    response = await gateway.generate(req, tools=tools)

    sent_kwargs = create_mock.call_args.kwargs
    sent_messages = sent_kwargs["messages"]
    assert sent_messages[2] == {
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {
                "id": "call_prev_1",
                "type": "function",
                "function": {
                    "name": "get_order",
                    "arguments": '{"order_id": "ORD-1"}',
                },
            }
        ],
    }
    assert "thought_signature" not in json.dumps(sent_messages[2])
    assert sent_messages[3] == {
        "role": "tool",
        "tool_call_id": "call_prev_1",
        "content": '{"sku": "SKU-9"}',
    }
    assert sent_kwargs["tool_choice"] == "auto"
    assert sent_kwargs["tools"][0]["function"]["name"] == "check_inventory"

    assert response.finish_reason == FinishReason.TOOL_CALL
    assert len(response.tool_calls) == 1
    assert response.tool_calls[0].id == "call_next"
    assert response.tool_calls[0].name == "check_inventory"
    assert response.tool_calls[0].arguments == {"sku": "SKU-9"}


@pytest.mark.asyncio
async def test_openai_gateway_structured_output_uses_non_strict_json_schema() -> None:
    registry = _make_profile_registry()
    create_mock = AsyncMock(return_value=_mock_completion(content='{"ok": true}'))
    gateway = OpenAIModelGateway(
        profile_registry=registry,
        client=_mock_client(create_mock),
    )

    schema = {"type": "object", "properties": {"ok": {"type": "boolean"}}}
    await gateway.generate(_request(structured_response_schema=schema))

    sent_format = create_mock.call_args.kwargs["response_format"]
    assert sent_format == {
        "type": "json_schema",
        "json_schema": {
            "name": "structured_response",
            "schema": schema,
            "strict": False,
        },
    }


@pytest.mark.asyncio
async def test_openai_gateway_missing_api_key_raises_non_retryable_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    registry = _make_profile_registry()
    gateway = OpenAIModelGateway(profile_registry=registry, api_key=None)

    with pytest.raises(ModelGatewayError) as exc_info:
        await gateway.generate(_request())

    assert exc_info.value.retryable is False
    assert "OPENAI_API_KEY" in str(exc_info.value)


@pytest.mark.asyncio
async def test_openai_gateway_stream_text_and_terminal_usage() -> None:
    registry = _make_profile_registry()

    async def fake_stream():
        yield SimpleNamespace(
            id="chatcmpl-stream-1",
            choices=[
                SimpleNamespace(
                    delta=SimpleNamespace(content="Hello ", tool_calls=None),
                    finish_reason=None,
                )
            ],
            usage=None,
        )
        yield SimpleNamespace(
            id="chatcmpl-stream-1",
            choices=[
                SimpleNamespace(
                    delta=SimpleNamespace(content="world!", tool_calls=None),
                    finish_reason="stop",
                )
            ],
            usage=None,
        )
        yield SimpleNamespace(
            id="chatcmpl-stream-1",
            choices=[],
            usage=SimpleNamespace(prompt_tokens=10, completion_tokens=5, total_tokens=15),
        )

    create_mock = AsyncMock(return_value=fake_stream())
    gateway = OpenAIModelGateway(
        profile_registry=registry,
        client=_mock_client(create_mock),
    )

    chunks = [chunk async for chunk in gateway.stream(_request())]

    assert create_mock.call_args.kwargs["stream"] is True
    assert create_mock.call_args.kwargs["stream_options"] == {"include_usage": True}
    assert [c.content_delta for c in chunks] == ["Hello ", "world!", ""]
    terminal = chunks[-1]
    assert terminal.finish_reason == FinishReason.STOP
    assert terminal.usage is not None
    assert terminal.usage.input_tokens == 10
    assert terminal.usage.output_tokens == 5
    assert terminal.usage.total_tokens == 15
    assert terminal.provider_request_id == "chatcmpl-stream-1"
    assert terminal.latency_ms is not None and terminal.latency_ms >= 0


@pytest.mark.asyncio
async def test_openai_gateway_stream_accumulates_tool_calls() -> None:
    registry = _make_profile_registry()

    async def fake_stream():
        yield SimpleNamespace(
            id="chatcmpl-tc-1",
            choices=[
                SimpleNamespace(
                    delta=SimpleNamespace(
                        content=None,
                        tool_calls=[
                            SimpleNamespace(
                                index=0,
                                id="call_1",
                                function=SimpleNamespace(name="get_order", arguments='{"order_'),
                            )
                        ],
                    ),
                    finish_reason=None,
                )
            ],
            usage=None,
        )
        yield SimpleNamespace(
            id="chatcmpl-tc-1",
            choices=[
                SimpleNamespace(
                    delta=SimpleNamespace(
                        content=None,
                        tool_calls=[
                            SimpleNamespace(
                                index=0,
                                id=None,
                                function=SimpleNamespace(name=None, arguments='id": "ORD-42"}'),
                            ),
                            SimpleNamespace(
                                index=1,
                                id="call_2",
                                function=SimpleNamespace(name="get_driver", arguments='{"id": 7}'),
                            ),
                        ],
                    ),
                    finish_reason="tool_calls",
                )
            ],
            usage=None,
        )

    create_mock = AsyncMock(return_value=fake_stream())
    gateway = OpenAIModelGateway(
        profile_registry=registry,
        client=_mock_client(create_mock),
    )

    chunks = [chunk async for chunk in gateway.stream(_request())]

    assert len(chunks) == 1
    terminal = chunks[0]
    assert terminal.finish_reason == FinishReason.TOOL_CALL
    assert [(tc.id, tc.name, tc.arguments) for tc in terminal.tool_calls] == [
        ("call_1", "get_order", {"order_id": "ORD-42"}),
        ("call_2", "get_driver", {"id": 7}),
    ]


@pytest.mark.asyncio
async def test_openai_gateway_timeout_in_generate_and_stream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry = _make_profile_registry()

    async def slow_create(**_kwargs):
        await asyncio.sleep(0.05)
        return _mock_completion()

    gateway = OpenAIModelGateway(
        profile_registry=registry,
        client=_mock_client(slow_create),
    )

    real_wait_for = asyncio.wait_for

    async def fast_wait_for(coro, timeout):
        assert timeout == 7
        return await real_wait_for(coro, timeout=0.001)

    monkeypatch.setattr(asyncio, "wait_for", fast_wait_for)
    with pytest.raises(ModelTimeoutError) as gen_exc:
        await gateway.generate(_request(timeout_override=7))
    assert gen_exc.value.retryable is True

    async def timeout_create(**_kwargs):
        raise TimeoutError("timed out")

    gateway_timeout = OpenAIModelGateway(
        profile_registry=registry,
        client=_mock_client(timeout_create),
    )
    with pytest.raises(ModelTimeoutError):
        async for _ in gateway_timeout.stream(_request()):
            pass


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("exc_factory", "expected_cls", "expected_retryable"),
    [
        (
            lambda: openai.RateLimitError("rate limit", response=_http_response(429), body=None),
            ModelRateLimitError,
            True,
        ),
        (
            lambda: openai.APITimeoutError(request=_http_response(408).request),
            ModelTimeoutError,
            True,
        ),
        (
            lambda: openai.APIConnectionError(request=_http_response(503).request),
            ModelUnavailableError,
            True,
        ),
        (
            lambda: openai.InternalServerError("server err", response=_http_response(500), body=None),
            ModelUnavailableError,
            True,
        ),
        (
            lambda: openai.AuthenticationError("bad key", response=_http_response(401), body=None),
            ModelGatewayError,
            False,
        ),
        (
            lambda: openai.BadRequestError("invalid", response=_http_response(400), body=None),
            ModelGatewayError,
            False,
        ),
        (
            lambda: openai.NotFoundError("not found", response=_http_response(404), body=None),
            ModelGatewayError,
            False,
        ),
        (
            lambda: openai.APIStatusError("bad gw", response=_http_response(502), body=None),
            ModelUnavailableError,
            True,
        ),
        (
            lambda: openai.APIStatusError("unprocessable", response=_http_response(422), body=None),
            ModelGatewayError,
            False,
        ),
        (
            lambda: RuntimeError("unexpected"),
            ModelGatewayError,
            False,
        ),
    ],
)
async def test_openai_gateway_error_mapping(
    exc_factory,
    expected_cls: type[ModelGatewayError],
    expected_retryable: bool,
) -> None:
    registry = _make_profile_registry()

    async def failing_create(**_kwargs):
        raise exc_factory()

    gateway = OpenAIModelGateway(
        profile_registry=registry,
        client=_mock_client(failing_create),
    )

    with pytest.raises(expected_cls) as exc_info:
        await gateway.generate(_request())

    assert exc_info.value.retryable is expected_retryable


def test_openai_gateway_get_client_base_url_resolution(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import logix_agent.modules.ai.adapters.openai_gateway as openai_mod

    captured_kwargs: list[dict] = []

    class _FakeAsyncOpenAI:
        def __init__(self, **kwargs) -> None:
            captured_kwargs.append(kwargs)

    monkeypatch.setattr(openai_mod, "AsyncOpenAI", _FakeAsyncOpenAI)
    registry = _make_profile_registry()

    # 1. Explicit base_url is trimmed and passed
    gw_explicit = OpenAIModelGateway(
        profile_registry=registry,
        api_key="sk-explicit",
        base_url="  https://proxy.example/v1  ",
    )
    gw_explicit._get_client()
    assert captured_kwargs[-1] == {
        "api_key": "sk-explicit",
        "base_url": "https://proxy.example/v1",
    }

    # 2. Falls back to OPENAI_BASE_URL env var when base_url=None
    monkeypatch.setenv("OPENAI_BASE_URL", " https://env-proxy.example/v1 ")
    gw_env = OpenAIModelGateway(profile_registry=registry, api_key="sk-env")
    gw_env._get_client()
    assert captured_kwargs[-1] == {
        "api_key": "sk-env",
        "base_url": "https://env-proxy.example/v1",
    }

    # 3. Omits base_url when both explicit and env are unset/blank
    monkeypatch.setenv("OPENAI_BASE_URL", "   ")
    gw_default = OpenAIModelGateway(profile_registry=registry, api_key="sk-default")
    gw_default._get_client()
    assert captured_kwargs[-1] == {"api_key": "sk-default"}
