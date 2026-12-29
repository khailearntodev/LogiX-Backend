"""Minimal, stateless LangGraph Sub-Agent-as-Tool runtime."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from typing import Any

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.runnables.config import var_child_runnable_config
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.graph.state import CompiledStateGraph
from opentelemetry import trace
from pydantic import Field

from logix_agent.modules.ai.errors import ModelGatewayError
from logix_agent.modules.auth import Actor
from logix_agent.modules.planner.nodes import _format_tool_error
from logix_agent.modules.registry.errors import ToolError
from logix_agent.modules.registry.registry import ToolRegistry
from logix_agent.modules.registry.spec import ExecutionMode, ToolContext
from logix_agent.modules.telemetry import (
    LOGIX_ACTOR_ROLE,
    LOGIX_ACTOR_USER_ID,
    LOGIX_CORRELATION_ID,
    LOGIX_TENANT_ID,
    LOGIX_TOOL_NAME,
    get_tracer,
)
from logix_agent.modules.tools.catalog._base import View
from logix_agent.modules.tools.langchain_adapter import spec_to_langchain_tool

logger = logging.getLogger(__name__)


class SubAgentState(MessagesState):
    """Isolated stateless state for one sub-agent call."""

    step_count: int = 0


class SubAgentResult(View):
    """Structured output returned from a sub-agent back to the Planner."""

    agent_name: str
    summary: str
    inner_tools_called: list[str] = Field(default_factory=list)
    tool_outputs: list[dict[str, Any]] = Field(default_factory=list)
    llm_steps: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0


@dataclass(frozen=True, slots=True)
class SubAgentConfig:
    """Declarative config for a bounded, domain-scoped sub-agent."""

    name: str
    system_prompt: str
    allowed_tools: frozenset[str]
    max_steps: int = 4


def _extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            block if isinstance(block, str) else str(block.get("text", ""))
            for block in content
            if isinstance(block, str) or (isinstance(block, dict) and block.get("type") == "text")
        )
    return ""


def _summarize_run(
    agent_name: str,
    messages: list[BaseMessage],
    tool_trace: list[str],
) -> tuple[str, int, int, int, int]:
    """Extract final summary text, LLM step count, and token totals."""
    llm_steps = in_tokens = out_tokens = total_tokens = 0
    summary = ""
    for msg in messages:
        if not isinstance(msg, AIMessage):
            continue
        llm_steps += 1
        usage = getattr(msg, "usage_metadata", None) or {}
        in_tokens += int(usage.get("input_tokens") or 0)
        out_tokens += int(usage.get("output_tokens") or 0)
        total_tokens += int(usage.get("total_tokens") or 0)
        if text := _extract_text(msg.content).strip():
            summary = text

    if not summary:
        summary = (
            f"{agent_name} đã hoàn tất thực thi các công cụ: {', '.join(tool_trace)}."
            if tool_trace
            else f"{agent_name} chưa thu thập được dữ liệu phù hợp để trả lời."
        )
    return summary, llm_steps, in_tokens, out_tokens, total_tokens


def scoped_tools_for_subagent(
    registry: ToolRegistry,
    actor: Actor,
    allowed_tools: frozenset[str],
    *,
    execution_mode: ExecutionMode = "interactive",
) -> list[Any]:
    """Return non-sensitive tools allowed by both actor RBAC and sub-agent scope."""
    specs = [
        spec
        for spec in registry.list_for(actor, execution_mode=execution_mode)
        if spec.name in allowed_tools and not spec.is_sensitive
    ]
    return [spec_to_langchain_tool(spec, registry) for spec in specs]


def build_subagent_graph(
    config: SubAgentConfig,
    registry: ToolRegistry,
    model: Any,
    ctx: ToolContext,
    *,
    tool_trace: list[str] | None = None,
    tool_outputs: list[dict[str, Any]] | None = None,
) -> CompiledStateGraph:
    """Build a stateless 2-node LangGraph ReAct loop: subagent_llm <-> subagent_tools."""
    subagent_cfg = config
    trace_log = tool_trace if tool_trace is not None else []
    outputs_log = tool_outputs if tool_outputs is not None else []
    tools = scoped_tools_for_subagent(
        registry, ctx.actor, subagent_cfg.allowed_tools, execution_mode=ctx.execution_mode
    )

    bound_model = model
    if tools and hasattr(model, "bind_tools"):
        try:
            bound_model = model.bind_tools(tools)
        except NotImplementedError:
            bound_model = model

    # Strip approval and model so sub-agents cannot mutate sensitive data or recurse.
    inner_ctx = ToolContext(
        actor=ctx.actor,
        correlation_id=ctx.correlation_id,
        store=ctx.store,
        execution_mode=ctx.execution_mode,
    )

    async def subagent_llm(state: SubAgentState, config: RunnableConfig) -> dict[str, Any]:
        messages = list(state.get("messages", []))
        reached_limit = int(state.get("step_count", 0)) >= subagent_cfg.max_steps
        if reached_limit and messages and isinstance(messages[0], SystemMessage):
            messages[0] = SystemMessage(
                content=(
                    f"{messages[0].content}\n\n"
                    "You have reached the maximum tool call limit. Do NOT call any more tools; "
                    "summarize the verified tool outputs gathered so far."
                )
            )
        try:
            response = await bound_model.ainvoke(
                messages,
                config,
                tenant_id=ctx.actor.tenant_id,
                correlation_id=ctx.correlation_id,
                execution_id=ctx.execution_id,
            )
        except ModelGatewayError as exc:
            raise ToolError("SUBAGENT_MODEL_ERROR", str(exc)) from exc

        if reached_limit and (getattr(response, "tool_calls", None) or []):
            text = _extract_text(response.content).strip() or (
                "Đã đạt giới hạn bước xử lý của sub-agent. "
                "Vui lòng kiểm tra lại dữ liệu hoặc thu hẹp phạm vi yêu cầu."
            )
            response = AIMessage(content=text, usage_metadata=getattr(response, "usage_metadata", None))
        return {"messages": [response]}

    async def subagent_tools(state: SubAgentState) -> dict[str, Any]:
        last = state["messages"][-1]
        if not isinstance(last, AIMessage) or not last.tool_calls:
            return {"step_count": int(state.get("step_count", 0)) + 1}

        tool_messages: list[ToolMessage] = []
        tracer = get_tracer("logix_agent.subagents")
        for tc in last.tool_calls:
            name, args = tc["name"], tc.get("args") or {}
            call_id = tc.get("id") or f"{subagent_cfg.name}_call_1"
            if name not in subagent_cfg.allowed_tools:
                msg = f"Công cụ '{name}' không thuộc phạm vi cho phép của {subagent_cfg.name}."
                tool_messages.append(ToolMessage(content=msg, name=name, status="error", tool_call_id=call_id))
                continue

            t0 = time.monotonic()
            with tracer.start_as_current_span(f"subagent.{subagent_cfg.name}.tool.{name}") as span:
                span.set_attribute(LOGIX_TOOL_NAME, name)
                span.set_attribute(LOGIX_TENANT_ID, ctx.actor.tenant_id)
                span.set_attribute(LOGIX_ACTOR_USER_ID, ctx.actor.user_id)
                if ctx.correlation_id:
                    span.set_attribute(LOGIX_CORRELATION_ID, ctx.correlation_id)
                try:
                    result = await registry.invoke(name, inner_ctx, args)
                    logger.info("[SUBAGENT:%s] %s ok in %.2fs", subagent_cfg.name, name, time.monotonic() - t0)
                    trace_log.append(name)
                    outputs_log.append({"tool": name, "output": result.model_dump(mode="json")})
                    tool_messages.append(ToolMessage(content=result.model_dump_json(), name=name, tool_call_id=call_id))
                except Exception as exc:
                    span.record_exception(exc)
                    span.set_status(trace.StatusCode.ERROR, str(exc))
                    logger.warning("[SUBAGENT:%s] %s failed: %s", subagent_cfg.name, name, exc)
                    trace_log.append(name)
                    err_msg = _format_tool_error(exc)
                    outputs_log.append({"tool": name, "error": err_msg})
                    tool_messages.append(ToolMessage(content=err_msg, name=name, status="error", tool_call_id=call_id))

        return {"messages": tool_messages, "step_count": int(state.get("step_count", 0)) + 1}

    def route_after_llm(state: SubAgentState) -> str:
        last = state["messages"][-1] if state.get("messages") else None
        has_calls = isinstance(last, AIMessage) and bool(last.tool_calls)
        return "subagent_tools" if has_calls and int(state.get("step_count", 0)) < subagent_cfg.max_steps else END

    graph = StateGraph(SubAgentState)
    graph.add_node("subagent_llm", subagent_llm)
    graph.add_node("subagent_tools", subagent_tools)
    graph.add_edge(START, "subagent_llm")
    graph.add_conditional_edges("subagent_llm", route_after_llm, {"subagent_tools": "subagent_tools", END: END})
    graph.add_edge("subagent_tools", "subagent_llm")
    return graph.compile()


async def run_subagent(
    config: SubAgentConfig,
    registry: ToolRegistry,
    ctx: ToolContext,
    user_task: str,
) -> SubAgentResult:
    """Run a sub-agent in an isolated callback context and return structured results."""
    if ctx.model is None:
        raise ToolError("SUBAGENT_MODEL_UNAVAILABLE", "Không có mô hình LLM được cấu hình cho sub-agent.")

    system_prompt = config.system_prompt
    if ctx.execution_mode == "scheduled":
        system_prompt += (
            "\n\n[SCHEDULED EXECUTION MODE]\n"
            "Automated read-only run: only scheduled-allowed tools are available. Return a concise summary.\n"
            "[/SCHEDULED EXECUTION MODE]"
        )

    tool_trace: list[str] = []
    tool_outputs: list[dict[str, Any]] = []
    compiled = build_subagent_graph(config, registry, ctx.model, ctx, tool_trace=tool_trace, tool_outputs=tool_outputs)
    run_config: RunnableConfig = {
        "recursion_limit": config.max_steps * 2 + 5,
        "callbacks": [],
        "configurable": {
            "actor": ctx.actor,
            "tenant_id": ctx.actor.tenant_id,
            "user_id": ctx.actor.user_id,
            "role": ctx.actor.role,
            "correlation_id": ctx.correlation_id,
            "execution_mode": ctx.execution_mode,
        },
    }

    tracer = get_tracer("logix_agent.subagents")
    with tracer.start_as_current_span(f"subagent.{config.name}") as span:
        span.set_attribute(LOGIX_TENANT_ID, ctx.actor.tenant_id)
        span.set_attribute(LOGIX_ACTOR_USER_ID, ctx.actor.user_id)
        span.set_attribute(LOGIX_ACTOR_ROLE, ctx.actor.role)
        if ctx.correlation_id:
            span.set_attribute(LOGIX_CORRELATION_ID, ctx.correlation_id)

        # Detach parent LangChain callbacks so internal steps/text never leak into the AG-UI stream.
        token = var_child_runnable_config.set(None)
        try:
            final_state = await compiled.ainvoke(
                {"messages": [SystemMessage(content=system_prompt), HumanMessage(content=user_task)], "step_count": 0},
                run_config,
            )
        finally:
            var_child_runnable_config.reset(token)

    summary, llm_steps, in_tok, out_tok, total_tok = _summarize_run(
        config.name, list(final_state.get("messages", [])), tool_trace
    )
    return SubAgentResult(
        agent_name=config.name,
        summary=summary,
        inner_tools_called=tool_trace,
        tool_outputs=tool_outputs,
        llm_steps=llm_steps,
        input_tokens=in_tok,
        output_tokens=out_tok,
        total_tokens=total_tok,
    )
