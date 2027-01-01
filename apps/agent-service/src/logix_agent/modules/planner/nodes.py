"""StateGraph nodes and routing logic for the planner agent."""

from __future__ import annotations

import json
import logging
import time
import uuid
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Optional

import httpx
from ag_ui.core import ActivitySnapshotEvent, EventType, ToolCallResultEvent
from ag_ui_a2ui_toolkit import A2UI_OPERATIONS_KEY
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from langgraph.graph import END
from langgraph.store.base import BaseStore
from langgraph.types import interrupt
from opentelemetry import trace
from pydantic import ValidationError

from logix_agent.config import settings
from logix_agent.modules.ai.errors import (
    FallbackExhaustedError,
    ModelGatewayError,
    ModelRateLimitError,
    ModelTimeoutError,
    ModelUnavailableError,
)
from logix_agent.modules.auth import Actor
from logix_agent.modules.confirmations.service import ConfirmationService
from logix_agent.modules.executions.service import (
    TOOL_AWAITING_CONFIRMATION,
    TOOL_FAILED,
    TOOL_REJECTED,
    TOOL_STALE,
    TOOL_SUCCEEDED,
    ExecutionRecorder,
)
from logix_agent.modules.planner.memory import inject_memory_context, load_memory_context_block
from logix_agent.modules.planner.prompts import (
    A2UI_VISUAL_RENDERING_PROMPT,
    build_planner_system_prompt,
    build_runtime_time_context_block,
    get_planner_system_prompt,
    load_tenant_custom_instructions,
)
from logix_agent.modules.planner.state import PlannerState
from logix_agent.modules.planner.trimming import trim_conversation_history
from logix_agent.modules.registry.errors import (
    ApprovalRequiredError,
    ToolError,
    ToolPermissionError,
    UnknownToolError,
)
from logix_agent.modules.registry.registry import ToolRegistry
from logix_agent.modules.registry.spec import ApprovedAction, ExecutionMode, ToolContext
from logix_agent.modules.telemetry import (
    LOGIX_ACTOR_ROLE,
    LOGIX_ACTOR_USER_ID,
    LOGIX_CORRELATION_ID,
    LOGIX_TENANT_ID,
    LOGIX_TOOL_NAME,
    get_tracer,
)
from logix_agent.modules.tools.a2ui_schema import format_a2ui_catalog_prompt
from logix_agent.modules.tools.langchain_adapter import tools_for_actor

if TYPE_CHECKING:
    from logix_agent.modules.tools.http_client import ServiceClient

logger = logging.getLogger(__name__)
tracer = get_tracer("logix_agent.planner")

SYSTEM_PROMPT = get_planner_system_prompt("v1")

# Kept in graph state but never shown to the client in the interrupt payload.
_INTERNAL_PENDING_KEYS = frozenset({"execution_binding", "tool_call_record_id"})

_STATUS_MESSAGES = {
    400: "Yêu cầu không hợp lệ. Vui lòng kiểm tra lại thông tin.",
    401: "Phiên đăng nhập không hợp lệ hoặc đã hết hạn.",
    403: "Bạn không có quyền thực hiện thao tác này.",
    404: "Không tìm thấy dữ liệu được yêu cầu.",
    409: "Xung đột dữ liệu hoặc trạng thái không hợp lệ.",
}


def _get_actor_from_config(config: RunnableConfig) -> Actor:
    configurable = config.get("configurable", {})
    actor = configurable.get("actor")
    if isinstance(actor, Actor):
        return actor
    return Actor(
        user_id=str(configurable.get("user_id", "")),
        tenant_id=str(configurable.get("tenant_id", "")),
        role=str(configurable.get("role", "MEMBER")),
        permissions=frozenset(configurable.get("permissions", ())),
        access_token=str(configurable.get("access_token", "")),
    )


def _get_tag(config: RunnableConfig, actor: Actor) -> str:
    configurable = config.get("configurable", {})
    run_id = configurable.get("run_id") or configurable.get("execution_id") or "unknown"
    return f"run={str(run_id)[:8]} tenant={actor.tenant_id}"


def _format_tool_error(exc: Exception) -> str:
    """Format exceptions into safe localized messages for the model."""
    if isinstance(exc, ToolPermissionError):
        return "Bạn không có quyền sử dụng công cụ này."
    if isinstance(exc, ApprovalRequiredError):
        return "Thao tác này bắt buộc phải có sự xác nhận của người dùng."
    if isinstance(exc, ToolError):
        return str(exc)
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        if status in _STATUS_MESSAGES:
            return _STATUS_MESSAGES[status]
        if status < 500:
            return "Yêu cầu không hợp lệ, hãy kiểm tra lại tham số."
        return "Dịch vụ nghiệp vụ hiện không khả dụng. Vui lòng thử lại sau."
    if isinstance(exc, httpx.TimeoutException):
        return "Dịch vụ nghiệp vụ phản hồi quá lâu. Vui lòng thử lại."
    if isinstance(exc, httpx.TransportError):
        return "Không kết nối được tới dịch vụ nghiệp vụ. Vui lòng thử lại sau."
    if isinstance(exc, ValidationError):
        details: list[str] = []
        for err in exc.errors()[:5]:
            loc = ".".join(str(part) for part in err.get("loc", ()))
            msg = err.get("msg", "invalid value")
            details.append(f"{loc}: {msg}" if loc else msg)
        summary = "; ".join(details) if details else "invalid arguments"
        return f"Tham số công cụ không hợp lệ ({summary}). Hãy sửa lại tham số và gọi lại."
    logger.error("Tool execution error", exc_info=exc)
    return "Công cụ gặp lỗi không mong muốn. Vui lòng thử lại sau."


MODEL_TIMEOUT = "MODEL_TIMEOUT"
MODEL_UNAVAILABLE = "MODEL_UNAVAILABLE"
INTERNAL = "INTERNAL"

PUBLIC_MESSAGES = {
    MODEL_TIMEOUT: "Mô hình AI phản hồi quá lâu. Vui lòng thử lại.",
    MODEL_UNAVAILABLE: "Mô hình AI hiện không khả dụng. Vui lòng thử lại sau.",
    INTERNAL: "Đã xảy ra lỗi khi xử lý yêu cầu.",
}


class ChatRunError(Exception):
    """Run failure carrying a stable code; ``str()`` is parsed by the AG-UI router."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(f"[{code}] {PUBLIC_MESSAGES[code]}")


def _classify(exc: ModelGatewayError) -> str:
    if isinstance(exc, ModelTimeoutError):
        return MODEL_TIMEOUT
    if isinstance(exc, (ModelRateLimitError, ModelUnavailableError, FallbackExhaustedError)):
        return MODEL_UNAVAILABLE
    return INTERNAL


def create_agent_node(
    model: Any,
    registry: ToolRegistry,
    max_steps: int = 10,
    *,
    service_client: ServiceClient | None = None,
):
    async def agent_node(
        state: PlannerState,
        config: RunnableConfig,
        *,
        # LangGraph 1.2 matches "Optional[BaseStore]" literally under PEP 563, not "BaseStore | None".
        store: Optional[BaseStore] = None,  # noqa: UP045
    ) -> dict[str, Any]:
        actor = _get_actor_from_config(config)
        tag = _get_tag(config, actor)
        configurable = config.get("configurable", {})
        raw_mode = configurable.get("execution_mode", "interactive")
        execution_mode: ExecutionMode = "scheduled" if raw_mode == "scheduled" else "interactive"
        raw_a2ui_catalog = configurable.get("a2ui_catalog")
        a2ui_catalog = (
            raw_a2ui_catalog
            if execution_mode == "interactive" and isinstance(raw_a2ui_catalog, dict)
            else None
        )
        tools = tools_for_actor(registry, actor, execution_mode=execution_mode)
        if a2ui_catalog is None:
            tools = [t for t in tools if t.name != "render_a2ui"]
        bound_model = model
        if tools and hasattr(model, "bind_tools"):
            try:
                bound_model = model.bind_tools(tools)
            except NotImplementedError:
                bound_model = model

        correlation_id = str(configurable.get("correlation_id", ""))
        prompt_version = str(
            configurable.get("prompt_policy_version", settings.prompt_policy_version)
        )

        if "tenant_custom_instructions" in configurable:
            raw_override = configurable.get("tenant_custom_instructions")
            tenant_instructions = str(raw_override) if raw_override is not None else ""
        else:
            tenant_instructions = await load_tenant_custom_instructions(
                store,
                actor,
                service_client=service_client,
                correlation_id=correlation_id,
                max_chars=settings.planner_tenant_instructions_max_chars,
                cache_ttl_seconds=settings.planner_tenant_instructions_cache_ttl_seconds,
            )

        active_prompt = build_planner_system_prompt(
            prompt_version,
            tenant_instructions=tenant_instructions,
            max_chars=settings.planner_tenant_instructions_max_chars,
        )
        time_block = build_runtime_time_context_block(
            datetime.now(UTC), settings.default_timezone
        )
        system_content = f"{active_prompt}\n\n{time_block}"
        if a2ui_catalog is not None:
            system_content = (
                f"{system_content}\n\n{A2UI_VISUAL_RENDERING_PROMPT}\n\n"
                f"{format_a2ui_catalog_prompt(a2ui_catalog)}"
            )
        if execution_mode == "scheduled":
            system_content = (
                f"{system_content}\n\n"
                "[SCHEDULED EXECUTION MODE]\n"
                "You are running inside an automated scheduled background task. "
                "Only read-only/analysis tools are permitted; write mutations and scheduling tools are disabled. "
                "Return a concise, actionable summary suitable for a user notification.\n"
                "[/SCHEDULED EXECUTION MODE]"
            )

        raw_history = list(state.get("messages", []))
        is_new_user_turn = bool(raw_history) and isinstance(raw_history[-1], HumanMessage)
        current_step = 0 if is_new_user_turn else state.get("step_count", 0)
        reached_step_limit = not is_new_user_turn and current_step >= max_steps

        # Always reconstruct the leading SystemMessage server-side (prevents stale prompts & spoofing).
        while raw_history and isinstance(raw_history[0], SystemMessage):
            raw_history.pop(0)
        history = [SystemMessage(content=system_content), *raw_history]

        if store is not None:
            try:
                memory_block = await load_memory_context_block(
                    store,
                    actor,
                    service_client=service_client,
                    correlation_id=correlation_id,
                    max_items=settings.planner_memory_max_items,
                    max_chars=settings.planner_memory_max_chars,
                )
                history = inject_memory_context(history, memory_block)
            except Exception as exc:
                logger.warning("%s [AGENT_NODE:MEMORY_WARN] failed to load long-term memory: %s", tag, exc)

        max_tokens = int(
            configurable.get("max_context_tokens", settings.planner_max_context_tokens)
        )
        max_messages = int(
            configurable.get("max_history_messages", settings.planner_max_history_messages)
        )
        trimmed_history = trim_conversation_history(
            history, max_tokens=max_tokens, max_messages=max_messages
        )
        if reached_step_limit and trimmed_history and isinstance(trimmed_history[0], SystemMessage):
            trimmed_history = [
                SystemMessage(
                    content=(
                        f"{trimmed_history[0].content}\n\n"
                        "You have reached the maximum tool call limit for this turn. "
                        "Do NOT call any tools. Reply concisely to the user summarizing "
                        "what succeeded or what prevented completion."
                    )
                ),
                *trimmed_history[1:],
            ]

        tool_names = [t.name for t in tools] if tools else []
        logger.info(
            "%s [AGENT_NODE:START] user=%s role=%s history=%d (trimmed=%d) tools=%d",
            tag,
            actor.user_id,
            actor.role,
            len(history),
            len(trimmed_history),
            len(tool_names),
        )

        tracer = get_tracer("logix_agent.planner")
        with tracer.start_as_current_span("planner.agent_node") as span:
            span.set_attribute(LOGIX_TENANT_ID, actor.tenant_id)
            span.set_attribute(LOGIX_ACTOR_USER_ID, actor.user_id)
            span.set_attribute(LOGIX_ACTOR_ROLE, actor.role)
            if correlation_id:
                span.set_attribute(LOGIX_CORRELATION_ID, correlation_id)

            execution_id = configurable.get("execution_id") or configurable.get("run_id")
            try:
                response = await bound_model.ainvoke(
                    trimmed_history,
                    config,
                    tenant_id=actor.tenant_id,
                    correlation_id=correlation_id,
                    execution_id=str(execution_id) if execution_id else None,
                )
            except ModelGatewayError as exc:
                span.record_exception(exc)
                span.set_status(trace.StatusCode.ERROR, str(exc))
                logger.warning("%s [AGENT_NODE:ERROR] Model call gateway error: %s", tag, exc)
                raise ChatRunError(_classify(exc)) from exc

            tool_calls = getattr(response, "tool_calls", []) or []
            usage = getattr(response, "usage_metadata", None) or {}
            tokens_info = (
                f" (tokens: in={usage.get('input_tokens')}, out={usage.get('output_tokens')}, total={usage.get('total_tokens')})"
                if usage.get("total_tokens") is not None
                else ""
            )
            if tool_calls:
                tc_summary = [f"{tc['name']}({tc.get('args', {})})" for tc in tool_calls]
                logger.info(
                    "%s [AGENT_NODE:RESPONSE]%s LLM returned %d tool call(s): %s",
                    tag,
                    tokens_info,
                    len(tool_calls),
                    "; ".join(tc_summary),
                )
            else:
                snippet = (response.content or "")[:120].replace("\n", " ")
                logger.info(
                    "%s [AGENT_NODE:RESPONSE]%s LLM returned text (no tool calls): %s%s",
                    tag,
                    tokens_info,
                    snippet,
                    "..." if len(response.content or "") > 120 else "",
                )

            if reached_step_limit and tool_calls:
                logger.warning(
                    "%s [AGENT_NODE:STEP_LIMIT] model returned tool calls at step_count=%d; returning fallback reply",
                    tag,
                    current_step,
                )
                fallback_text = (
                    response.content
                    if isinstance(response.content, str) and response.content.strip()
                    else "Đã đạt giới hạn số bước xử lý liên tiếp cho yêu cầu này mà chưa hoàn tất. Vui lòng kiểm tra lại dữ liệu hoặc thử lại."
                )
                response = AIMessage(content=fallback_text)

            update: dict[str, Any] = {"messages": [response]}
            if is_new_user_turn:
                update["step_count"] = 0
            return update

    return agent_node


def create_preview_node(
    registry: ToolRegistry,
    confirmation_service: ConfirmationService,
    execution_recorder: ExecutionRecorder,
    confirmation_ttl_seconds: int = 900,
):
    async def preview_node(state: PlannerState, config: RunnableConfig) -> dict[str, Any]:
        actor = _get_actor_from_config(config)
        tag = _get_tag(config, actor)
        configurable = config.get("configurable", {})
        correlation_id = str(configurable.get("correlation_id", ""))
        execution_id = (
            configurable.get("execution_id") or configurable.get("run_id") or str(uuid.uuid4())
        )

        last_message = state["messages"][-1]
        if not isinstance(last_message, AIMessage) or not last_message.tool_calls:
            logger.warning("%s [PREVIEW_NODE] No tool call found in last message", tag)
            return {}

        tool_calls = last_message.tool_calls
        selected_idx = 0
        for idx, tc in enumerate(tool_calls):
            try:
                if registry.get(tc["name"]).is_sensitive:
                    selected_idx = idx
                    break
            except UnknownToolError:
                continue

        tool_call = tool_calls[selected_idx]
        tool_name = tool_call["name"]
        tool_args = tool_call.get("args", {})
        call_id = tool_call.get("id") or "call_1"

        deferred_messages = [
            ToolMessage(
                content=(
                    "Thao tác này tạm hoãn vì cùng lượt có thao tác nhạy cảm cần phê duyệt trước. "
                    "Vui lòng yêu cầu lại sau khi hoàn tất phê duyệt."
                ),
                name=tc["name"],
                status="error",
                tool_call_id=tc.get("id") or f"call_{i + 1}",
            )
            for i, tc in enumerate(tool_calls)
            if i != selected_idx
        ]

        if configurable.get("execution_mode") == "scheduled":
            logger.warning(
                "%s [PREVIEW_NODE:BLOCKED_SCHEDULED] sensitive tool '%s' blocked in scheduled mode",
                tag,
                tool_name,
            )
            return {
                "messages": [
                    ToolMessage(
                        content="Không được phép thực hiện thao tác ghi dữ liệu hoặc yêu cầu xác nhận trong phiên chạy tự động.",
                        name=tool_name,
                        status="error",
                        tool_call_id=call_id,
                    ),
                    *deferred_messages,
                ],
                "step_count": state.get("step_count", 0) + 1,
            }

        logger.info(
            "%s [PREVIEW_NODE:START] generating preview for sensitive tool '%s' args=%s",
            tag,
            tool_name,
            str(tool_args)[:200],
        )

        context = ToolContext(actor=actor, correlation_id=correlation_id)

        try:
            preview = await registry.preview(tool_name, context, tool_args)
        except Exception as exc:
            logger.warning(
                "%s [PREVIEW_NODE:ERROR] preview failed for tool '%s': %s", tag, tool_name, exc
            )
            err_msg = _format_tool_error(exc)
            return {
                "messages": [
                    ToolMessage(
                        content=err_msg, name=tool_name, status="error", tool_call_id=call_id
                    ),
                    *deferred_messages,
                ],
                "step_count": state.get("step_count", 0) + 1,
            }

        expires_at = datetime.now(UTC) + timedelta(seconds=confirmation_ttl_seconds)

        # The confirmation row references both by foreign key, so they must exist first.
        await execution_recorder.ensure_execution(
            tenant_id=actor.tenant_id,
            user_id=actor.user_id,
            execution_id=execution_id,
            thread_id=str(configurable.get("thread_id") or execution_id),
            correlation_id=correlation_id,
            prompt_policy_version=str(configurable.get("prompt_policy_version", "v1")),
        )
        spec = registry.get(tool_name)
        tool_call_record_id = await execution_recorder.start_tool_call(
            tenant_id=actor.tenant_id,
            execution_id=execution_id,
            tool_name=tool_name,
            tool_version=spec.version,
            required_permission=spec.required_permission,
            risk_level=spec.risk_level.value,
            input_data=tool_args,
            target_service=spec.target_service,
            status=TOOL_AWAITING_CONFIRMATION,
        )

        record = await confirmation_service.create_request(
            tenant_id=actor.tenant_id,
            user_id=actor.user_id,
            agent_execution_id=execution_id,
            tool_call_id=tool_call_record_id,
            action_type=tool_name,
            target_type=preview.target_type,
            target_id=preview.target_id,
            expected_target_version=preview.target_version,
            preview_summary=dict(preview.summary),
            arguments=tool_args,
            expires_at=expires_at,
        )

        logger.info(
            "%s [PREVIEW_NODE:SUCCESS] created confirmation request approval_id=%s action='%s' target=%s:%s (version=%s)",
            tag,
            record.id,
            tool_name,
            preview.target_type,
            preview.target_id,
            preview.target_version,
        )

        result_payload: dict[str, Any] = {
            "pending_approval": {
                "execution_binding": preview.execution_binding,
                "approval_id": str(record.id),
                "tool_call_record_id": str(tool_call_record_id),
                "action": tool_name,
                "target_type": preview.target_type,
                "target_id": str(preview.target_id),
                "target_version": preview.target_version,
                "preview": preview.summary,
                "expires_at": expires_at.isoformat(),
                "tool_call": tool_call,
            }
        }
        if deferred_messages:
            result_payload["messages"] = deferred_messages
        return result_payload

    return preview_node


def create_confirm_node():
    def confirm_node(state: PlannerState) -> dict[str, Any]:
        pending = state.get("pending_approval")
        if not pending:
            return {}
        logger.info(
            "[CONFIRM_NODE:INTERRUPT] pausing execution for user confirmation: approval_id=%s action='%s'",
            pending.get("approval_id"),
            pending.get("action"),
        )
        resume_val = interrupt(
            {
                key: value
                for key, value in pending.items()
                if key not in _INTERNAL_PENDING_KEYS
            }
        )
        logger.info(
            "[CONFIRM_NODE:RESUMED] received user decision: %s for approval_id=%s",
            resume_val,
            pending.get("approval_id"),
        )
        return {"pending_decision": resume_val}

    return confirm_node


def _queue_tool_result(configurable: dict[str, Any], call_id: str, content: str) -> None:
    """Emit AG-UI TOOL_CALL_RESULT so downstream middleware clears outerCallId before the next tool call."""
    sink = configurable.get("a2ui_events")
    if isinstance(sink, list):
        sink.append(
            ToolCallResultEvent(
                type=EventType.TOOL_CALL_RESULT,
                message_id=f"tool-result-{call_id}",
                tool_call_id=call_id,
                content=content,
                role="tool",
            )
        )


def create_revalidate_and_execute_node(
    registry: ToolRegistry,
    confirmation_service: ConfirmationService,
    execution_recorder: ExecutionRecorder,
):
    async def revalidate_and_execute_node(
        state: PlannerState, config: RunnableConfig
    ) -> dict[str, Any]:
        pending = state.get("pending_approval")
        if not pending:
            return {"step_count": state.get("step_count", 0) + 1}

        actor = _get_actor_from_config(config)
        tag = _get_tag(config, actor)
        configurable = config.get("configurable", {})
        correlation_id = str(configurable.get("correlation_id", ""))
        context = ToolContext(actor=actor, correlation_id=correlation_id)

        async def finish_record(
            status: str, *, error_code: str | None = None, latency_ms: int | None = None
        ) -> None:
            # Bookkeeping only: it must never turn an executed action into a reported failure.
            record_id = pending.get("tool_call_record_id")
            if not record_id:
                return
            try:
                await execution_recorder.finish_tool_call(
                    actor.tenant_id,
                    record_id,
                    status,
                    error_code=error_code,
                    latency_ms=latency_ms,
                )
            except Exception:
                logger.exception("%s failed to record tool call outcome (%s)", tag, status)

        tool_call = pending["tool_call"]
        tool_name = tool_call["name"]
        tool_args = tool_call.get("args", {})
        call_id = tool_call.get("id") or "call_1"
        approval_id = pending["approval_id"]
        expected_version = pending["target_version"]

        decision_data = state.get("pending_decision")
        logger.info(
            "%s [REVALIDATE_AND_EXECUTE:START] checking decision for approval_id=%s action='%s': raw_decision=%s",
            tag,
            approval_id,
            tool_name,
            decision_data,
        )

        is_approved = False
        if isinstance(decision_data, str):
            is_approved = decision_data.strip().upper() == "APPROVE"
        elif isinstance(decision_data, dict):
            is_approved = (
                decision_data.get("approved") is True
                or str(decision_data.get("decision", "")).strip().upper() == "APPROVE"
            )

        if not is_approved:
            logger.warning(
                "%s [REVALIDATE_AND_EXECUTE:REJECTED] approval_id=%s action='%s' was rejected or cancelled",
                tag,
                approval_id,
                tool_name,
            )
            await finish_record(TOOL_REJECTED)
            reject_msg = "Thao tác xác nhận đã bị người dùng từ chối hoặc hủy bỏ."
            _queue_tool_result(configurable, call_id, reject_msg)
            return {
                "messages": [
                    ToolMessage(
                        content=reject_msg,
                        name=tool_name,
                        status="error",
                        tool_call_id=call_id,
                    )
                ],
                "pending_approval": None,
                "pending_decision": None,
                "step_count": state.get("step_count", 0) + 1,
            }

        # Revalidate target version
        try:
            logger.info(
                "%s [REVALIDATE_AND_EXECUTE:REVALIDATE] fetching fresh version for %s:%s (expected=%s)",
                tag,
                pending["target_type"],
                pending["target_id"],
                expected_version,
            )
            fresh_preview = await registry.preview(tool_name, context, tool_args)
            if fresh_preview.target_version != expected_version:
                logger.warning(
                    "%s [REVALIDATE_AND_EXECUTE:VERSION_CONFLICT] version mismatch for approval_id=%s (expected=%s, fresh=%s)",
                    tag,
                    approval_id,
                    expected_version,
                    fresh_preview.target_version,
                )
                await confirmation_service.mark_stale(actor.tenant_id, approval_id)
                await finish_record(TOOL_STALE, error_code="VERSION_CONFLICT")
                stale_msg = "Dữ liệu đối tượng đã bị thay đổi (phiên bản không khớp). Thao tác đã bị hủy để đảm bảo an toàn."
                _queue_tool_result(configurable, call_id, stale_msg)
                return {
                    "messages": [
                        ToolMessage(
                            content=stale_msg,
                            name=tool_name,
                            status="error",
                            tool_call_id=call_id,
                        )
                    ],
                    "pending_approval": None,
                    "pending_decision": None,
                    "step_count": state.get("step_count", 0) + 1,
                }

            approved_action = ApprovedAction(
                approval_id=approval_id,
                target_type=pending["target_type"],
                target_id=pending["target_id"],
                target_version=expected_version,
                execution_binding=pending.get("execution_binding"),
            )
            exec_context = ToolContext(
                actor=actor, correlation_id=correlation_id, approval=approved_action
            )
            t0 = time.monotonic()
            tracer = get_tracer("logix_agent.planner")
            with tracer.start_as_current_span(f"tool.{tool_name}") as span:
                span.set_attribute(LOGIX_TOOL_NAME, tool_name)
                span.set_attribute(LOGIX_TENANT_ID, actor.tenant_id)
                span.set_attribute(LOGIX_ACTOR_USER_ID, actor.user_id)
                if correlation_id:
                    span.set_attribute(LOGIX_CORRELATION_ID, correlation_id)
                try:
                    result = await registry.invoke(tool_name, exec_context, tool_args)
                except Exception as exc:
                    span.record_exception(exc)
                    span.set_status(trace.StatusCode.ERROR, str(exc))
                    raise
            elapsed = time.monotonic() - t0
            await confirmation_service.mark_consumed(actor.tenant_id, approval_id)
            await finish_record(TOOL_SUCCEEDED, latency_ms=int(elapsed * 1000))
            logger.info(
                "%s [REVALIDATE_AND_EXECUTE:SUCCESS] tool '%s' finished in %.2fs (approval_id=%s consumed)",
                tag,
                tool_name,
                elapsed,
                approval_id,
            )

            result_json = result.model_dump_json()
            _queue_tool_result(configurable, call_id, result_json)
            return {
                "messages": [
                    ToolMessage(
                        content=result_json, name=tool_name, tool_call_id=call_id
                    )
                ],
                "pending_approval": None,
                "pending_decision": None,
                "step_count": state.get("step_count", 0) + 1,
            }
        except Exception as exc:
            logger.warning(
                "%s [REVALIDATE_AND_EXECUTE:ERROR] tool '%s' failed: %s",
                tag,
                tool_name,
                exc,
            )
            err_msg = _format_tool_error(exc)
            await finish_record(TOOL_FAILED, error_code=type(exc).__name__[:100])
            _queue_tool_result(configurable, call_id, err_msg)
            return {
                "messages": [
                    ToolMessage(
                        content=err_msg, name=tool_name, status="error", tool_call_id=call_id
                    )
                ],
                "pending_approval": None,
                "pending_decision": None,
                "step_count": state.get("step_count", 0) + 1,
            }

    return revalidate_and_execute_node


def create_execute_tool_node(registry: ToolRegistry, *, model: Any = None):
    async def execute_tool_node(
        state: PlannerState,
        config: RunnableConfig,
        *,
        # LangGraph 1.2 matches "Optional[BaseStore]" literally under PEP 563, not "BaseStore | None".
        store: Optional[BaseStore] = None,  # noqa: UP045
    ) -> dict[str, Any]:
        actor = _get_actor_from_config(config)
        tag = _get_tag(config, actor)
        configurable = config.get("configurable", {})
        correlation_id = str(configurable.get("correlation_id", ""))
        raw_mode = configurable.get("execution_mode", "interactive")
        execution_mode: ExecutionMode = "scheduled" if raw_mode == "scheduled" else "interactive"
        execution_id = configurable.get("execution_id") or configurable.get("run_id")
        context = ToolContext(
            actor=actor,
            correlation_id=correlation_id,
            store=store,
            execution_mode=execution_mode,
            a2ui_catalog=configurable.get("a2ui_catalog"),
            model=model,
            execution_id=str(execution_id) if execution_id else None,
        )

        last_message = state["messages"][-1]
        if not isinstance(last_message, AIMessage) or not last_message.tool_calls:
            logger.warning("%s [EXECUTE_TOOL] No tool calls in last message to execute", tag)
            return {"step_count": state.get("step_count", 0) + 1}

        logger.debug(
            "%s [EXECUTE_TOOL:START] executing %d tool(s): %s",
            tag,
            len(last_message.tool_calls),
            ", ".join(tc["name"] for tc in last_message.tool_calls),
        )

        tool_messages: list[ToolMessage] = []
        tracer = get_tracer("logix_agent.planner")
        for tc in last_message.tool_calls:
            name = tc["name"]
            args = tc.get("args", {})
            call_id = tc.get("id") or "call_1"
            t0 = time.monotonic()
            logger.info("%s [EXECUTE_TOOL] invoking '%s' args=%s", tag, name, str(args)[:200])

            with tracer.start_as_current_span(f"tool.{name}") as span:
                span.set_attribute(LOGIX_TOOL_NAME, name)
                span.set_attribute(LOGIX_TENANT_ID, actor.tenant_id)
                span.set_attribute(LOGIX_ACTOR_USER_ID, actor.user_id)
                if correlation_id:
                    span.set_attribute(LOGIX_CORRELATION_ID, correlation_id)

                try:
                    result = await registry.invoke(name, context, args)
                    elapsed = time.monotonic() - t0
                    logger.info(
                        "%s [EXECUTE_TOOL:SUCCESS] tool '%s' finished in %.2fs", tag, name, elapsed
                    )
                    if name == "render_a2ui":
                        a2ui_sink = configurable.get("a2ui_events")
                        a2ui_ops = getattr(result, "a2ui_operations", None)
                        surface_id = str(getattr(result, "surfaceId", "surface"))
                        if isinstance(a2ui_sink, list) and isinstance(a2ui_ops, list) and a2ui_ops:
                            a2ui_sink.append(
                                ActivitySnapshotEvent(
                                    type=EventType.ACTIVITY_SNAPSHOT,
                                    # Match @ag-ui/a2ui-middleware's messageId so the rendered surface replaces the "building" skeleton in place.
                                    message_id=f"a2ui-surface-{call_id}",
                                    activity_type="a2ui-surface",
                                    content={A2UI_OPERATIONS_KEY: a2ui_ops},
                                    replace=True,
                                )
                            )
                        # Omit a2ui_operations here so A2UIMiddleware closes the call without emitting a duplicate snapshot.
                        _queue_tool_result(
                            configurable,
                            call_id,
                            json.dumps({"status": "rendered", "surfaceId": surface_id}),
                        )
                        tool_messages.append(
                            ToolMessage(
                                content=json.dumps(
                                    {
                                        "status": "rendered",
                                        "surfaceId": surface_id,
                                        "note": (
                                            "The A2UI visual card is already displayed to the user with all KPIs, tables, and details. "
                                            "Do NOT repeat the figures, tables, bullet lists, or full sub-agent report in your text reply; "
                                            "respond with ONLY 1-2 concise sentences (key takeaway and optional next-step question)."
                                        ),
                                    }
                                ),
                                name=name,
                                tool_call_id=call_id,
                            )
                        )
                    else:
                        _queue_tool_result(configurable, call_id, result.model_dump_json())
                        tool_messages.append(
                            ToolMessage(content=result.model_dump_json(), name=name, tool_call_id=call_id)
                        )
                except Exception as exc:
                    elapsed = time.monotonic() - t0
                    span.record_exception(exc)
                    span.set_status(trace.StatusCode.ERROR, str(exc))
                    logger.warning(
                        "%s [EXECUTE_TOOL:ERROR] tool '%s' failed after %.2fs: %s",
                        tag,
                        name,
                        elapsed,
                        exc,
                    )
                    err_msg = _format_tool_error(exc)
                    if name == "render_a2ui":
                        a2ui_sink = configurable.get("a2ui_events")
                        if isinstance(a2ui_sink, list):
                            msgs = state.get("messages", [])
                            last_human_idx = max(
                                (i for i, m in enumerate(msgs) if isinstance(m, HumanMessage)),
                                default=-1,
                            )
                            prior_a2ui_errors = sum(
                                1
                                for m in msgs[last_human_idx + 1 :]
                                if isinstance(m, ToolMessage)
                                and m.name == "render_a2ui"
                                and getattr(m, "status", None) == "error"
                            )
                            if (
                                isinstance(exc, ToolError)
                                and exc.code == "INVALID_A2UI_SPEC"
                                and prior_a2ui_errors == 0
                            ):
                                activity_content: dict[str, Any] = {
                                    "status": "retrying",
                                    "attempt": 1,
                                    "maxAttempts": 2,
                                }
                            else:
                                activity_content = {"status": "failed", "error": err_msg}
                            a2ui_sink.append(
                                ActivitySnapshotEvent(
                                    type=EventType.ACTIVITY_SNAPSHOT,
                                    message_id=f"a2ui-surface-{call_id}",
                                    activity_type="a2ui-surface",
                                    content=activity_content,
                                    replace=True,
                                )
                            )
                    _queue_tool_result(configurable, call_id, err_msg)
                    tool_messages.append(
                        ToolMessage(content=err_msg, name=name, status="error", tool_call_id=call_id)
                    )

        return {
            "messages": tool_messages,
            "step_count": state.get("step_count", 0) + 1,
        }

    return execute_tool_node


def create_route_after_agent(registry: ToolRegistry):
    def route_after_agent(state: PlannerState) -> str:
        messages = state.get("messages", [])
        if not messages:
            logger.debug("[ROUTING:AFTER_AGENT] messages empty -> END")
            return END
        last_message = messages[-1]
        if not isinstance(last_message, AIMessage) or not last_message.tool_calls:
            logger.debug("[ROUTING:AFTER_AGENT] no tool calls -> END")
            return END

        for call in last_message.tool_calls:
            tool_name = call["name"]
            try:
                spec = registry.get(tool_name)
                if spec.is_sensitive:
                    logger.debug(
                        "[ROUTING:AFTER_AGENT] tool '%s' is sensitive -> preview", tool_name
                    )
                    return "preview"
            except UnknownToolError:
                pass
        first_name = last_message.tool_calls[0]["name"]
        logger.debug("[ROUTING:AFTER_AGENT] tool '%s' -> execute_tool", first_name)
        return "execute_tool"

    return route_after_agent


def create_route_after_preview():
    def route_after_preview(state: PlannerState) -> str:
        if state.get("pending_approval"):
            logger.debug("[ROUTING:AFTER_PREVIEW] pending_approval present -> confirm")
            return "confirm"
        logger.debug("[ROUTING:AFTER_PREVIEW] no pending_approval -> agent")
        return "agent"

    return route_after_preview


def create_route_after_tool(max_steps: int = 10):
    def route_after_tool(state: PlannerState) -> str:
        step_count = state.get("step_count", 0)
        if step_count > max_steps:
            logger.warning(
                "[ROUTING:AFTER_TOOL] step_count=%d exceeded max_steps=%d -> END",
                step_count,
                max_steps,
            )
            return END
        logger.debug(
            "[ROUTING:AFTER_TOOL] step_count=%d <= max_steps=%d -> loop back to agent",
            step_count,
            max_steps,
        )
        return "agent"

    return route_after_tool
