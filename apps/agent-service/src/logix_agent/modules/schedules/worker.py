"""Background claim-lease scheduler worker executing due agent schedules."""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from langchain_core.messages import AIMessage, HumanMessage

from logix_agent.modules.auth import Actor
from logix_agent.modules.conversations.service import ThreadStore
from logix_agent.modules.executions.service import (
    EXECUTION_FAILED,
    EXECUTION_SUCCEEDED,
    ExecutionRecorder,
)
from logix_agent.modules.provider_configs.tenant_gateway import (
    TenantModelConfigurationError,
    TenantModelResolver,
)
from logix_agent.modules.schedules.delegation import (
    DelegatedAccessRevokedError,
    DelegatedActorProvider,
)
from logix_agent.modules.schedules.service import (
    ClaimedScheduleRun,
    ScheduleStore,
    make_dedicated_thread_id,
)

if TYPE_CHECKING:
    from langgraph.graph.state import CompiledStateGraph

logger = logging.getLogger(__name__)


def _extract_assistant_text(result: Any) -> str:
    if not isinstance(result, dict):
        return ""
    messages = result.get("messages") or []
    for msg in reversed(messages):
        if isinstance(msg, AIMessage):
            content = msg.content
            if isinstance(content, str) and content.strip():
                return content.strip()
            if isinstance(content, list):
                parts = [
                    str(block.get("text", "")).strip()
                    for block in content
                    if isinstance(block, dict) and block.get("text")
                ]
                joined = "\n".join(p for p in parts if p)
                if joined:
                    return joined
    return ""


class AgentSchedulerWorker:
    """Polls due schedules via claim-lease and runs REMINDER or read-only AGENT_PROMPT tasks."""

    def __init__(
        self,
        *,
        schedule_store: ScheduleStore,
        graph: CompiledStateGraph,
        thread_store: ThreadStore,
        execution_recorder: ExecutionRecorder,
        delegation_provider: DelegatedActorProvider | None = None,
        model_config_resolver: TenantModelResolver | None = None,
        poll_interval_ms: int = 5000,
        batch_size: int = 5,
        lease_seconds: int = 120,
        run_timeout_seconds: int = 60,
        prompt_policy_version: str = "v1",
        worker_id: str | None = None,
    ) -> None:
        self._schedule_store = schedule_store
        self._graph = graph
        self._thread_store = thread_store
        self._execution_recorder = execution_recorder
        self._delegation_provider = delegation_provider
        self._model_config_resolver = model_config_resolver
        self._poll_interval_seconds = max(0.2, poll_interval_ms / 1000.0)
        self._batch_size = max(1, batch_size)
        self._lease_seconds = max(30, lease_seconds)
        self._run_timeout_seconds = max(5, run_timeout_seconds)
        self._prompt_policy_version = prompt_policy_version
        self._worker_id = worker_id or f"scheduler-{uuid4().hex[:8]}"
        self._task: asyncio.Task[None] | None = None
        self._stop_event = asyncio.Event()

    async def start(self) -> None:
        self._stop_event.clear()
        self._task = asyncio.create_task(self._run_loop(), name="agent-scheduler-worker")
        logger.info(
            "AgentSchedulerWorker started (worker_id=%s, poll_interval=%.1fs, batch_size=%d)",
            self._worker_id,
            self._poll_interval_seconds,
            self._batch_size,
        )

    async def stop(self) -> None:
        self._stop_event.set()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                await self.process_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("AgentSchedulerWorker loop iteration failed")
            try:
                await asyncio.wait_for(
                    self._stop_event.wait(), timeout=self._poll_interval_seconds
                )
            except TimeoutError:
                continue

    async def process_once(self) -> int:
        claims = await self._schedule_store.claim_due_schedules(
            self._worker_id,
            batch_size=self._batch_size,
            lease_seconds=self._lease_seconds,
        )
        for claim in claims:
            await self._execute_claim(claim)
        return len(claims)

    async def _execute_claim(self, claim: ClaimedScheduleRun) -> None:
        sched = claim.schedule
        thread_id = sched.dedicated_thread_id or make_dedicated_thread_id(sched.id)

        if sched.task_mode == "REMINDER":
            try:
                actor = Actor(
                    user_id=str(sched.user_id),
                    tenant_id=str(sched.tenant_id),
                )
                await self._thread_store.claim(thread_id, actor)
                await self._thread_store.record_message(
                    tenant_id=sched.tenant_id,
                    thread_id=thread_id,
                    role="ASSISTANT",
                    content=f"⏰ Nhắc việc: {sched.name}\n\n{sched.prompt}",
                    model_message_id=f"sched-rem-{claim.run_id}",
                )
                await self._schedule_store.finalize_run(
                    claim,
                    status="SUCCEEDED",
                    output_summary=sched.prompt,
                )
            except Exception as exc:
                logger.exception("Reminder execution failed for schedule=%s", sched.id)
                await self._schedule_store.finalize_run(
                    claim,
                    status="FAILED",
                    error_code=type(exc).__name__[:100],
                    error_message=str(exc)[:500],
                )
            return

        # AGENT_PROMPT
        if self._delegation_provider is None:
            await self._schedule_store.finalize_run(
                claim,
                status="FAILED",
                error_code="DELEGATION_NOT_CONFIGURED",
                error_message="Internal service delegation secret is not configured.",
            )
            return

        execution_id = uuid4()
        exec_id_str = str(execution_id)

        try:
            actor = await self._delegation_provider.get_actor(
                sched.tenant_id,
                sched.user_id,
                correlation_id=exec_id_str,
            )
        except DelegatedAccessRevokedError as exc:
            logger.warning(
                "Disabling schedule=%s because user access was revoked: %s", sched.id, exc
            )
            await self._schedule_store.finalize_run(
                claim,
                status="FAILED",
                error_code="USER_ACCESS_REVOKED",
                error_message=str(exc)[:500],
                disable_schedule=True,
            )
            return
        except Exception as exc:
            logger.warning("Delegation failed for schedule=%s: %s", sched.id, exc)
            await self._schedule_store.finalize_run(
                claim,
                status="FAILED",
                error_code="DELEGATION_FAILED",
                error_message=str(exc)[:500],
            )
            return

        model_bound = False
        resolved_model = None
        execution_created = False
        try:
            conv_id = await self._thread_store.claim(thread_id, actor)
            if self._model_config_resolver is not None:
                resolved_model = await self._model_config_resolver.begin_execution(
                    actor.tenant_id, exec_id_str
                )
                model_bound = True

            await self._execution_recorder.ensure_execution(
                tenant_id=actor.tenant_id,
                user_id=actor.user_id,
                execution_id=execution_id,
                thread_id=thread_id,
                correlation_id=exec_id_str,
                prompt_policy_version=self._prompt_policy_version,
                agent_type="scheduler",
                conversation_id=conv_id,
                provider=resolved_model.provider if resolved_model else None,
                model=resolved_model.model if resolved_model else None,
                model_version=str(resolved_model.version) if resolved_model else None,
            )
            execution_created = True

            await self._thread_store.record_message(
                tenant_id=actor.tenant_id,
                thread_id=thread_id,
                role="USER",
                content=sched.prompt,
                model_message_id=f"sched-in-{claim.run_id}",
            )

            graph_config = {
                "configurable": {
                    "thread_id": thread_id,
                    "tenant_id": actor.tenant_id,
                    "user_id": actor.user_id,
                    "role": actor.role,
                    "permissions": list(actor.permissions),
                    "access_token": actor.access_token,
                    "actor": actor,
                    "correlation_id": exec_id_str,
                    "execution_id": exec_id_str,
                    "run_id": exec_id_str,
                    "execution_mode": "scheduled",
                    "prompt_policy_version": self._prompt_policy_version,
                }
            }
            result = await asyncio.wait_for(
                self._graph.ainvoke(
                    {"messages": [HumanMessage(content=sched.prompt)]},
                    config=graph_config,
                ),
                timeout=self._run_timeout_seconds,
            )
            summary = _extract_assistant_text(result) or "Đã hoàn tất tác vụ định kỳ."

            await self._thread_store.record_message(
                tenant_id=actor.tenant_id,
                thread_id=thread_id,
                role="ASSISTANT",
                content=summary,
                model_message_id=f"sched-out-{claim.run_id}",
            )
            await self._execution_recorder.set_execution_status(
                actor.tenant_id, execution_id, EXECUTION_SUCCEEDED
            )
            await self._schedule_store.finalize_run(
                claim,
                status="SUCCEEDED",
                output_summary=summary,
                execution_id=execution_id,
            )
        except TimeoutError:
            logger.warning("Scheduled run timed out for schedule=%s", sched.id)
            if execution_created:
                await self._execution_recorder.set_execution_status(
                    actor.tenant_id, execution_id, EXECUTION_FAILED, error_code="RUN_TIMEOUT"
                )
            await self._schedule_store.finalize_run(
                claim,
                status="TIMED_OUT",
                error_code="RUN_TIMEOUT",
                error_message="Tác vụ vượt quá thời gian xử lý cho phép.",
                execution_id=execution_id if execution_created else None,
            )
        except TenantModelConfigurationError as exc:
            logger.warning("Model config error for schedule=%s: %s", sched.id, exc.code)
            await self._schedule_store.finalize_run(
                claim,
                status="FAILED",
                error_code=exc.code,
                error_message=str(exc)[:500],
            )
        except Exception as exc:
            logger.exception("Scheduled run failed for schedule=%s", sched.id)
            err_code = type(exc).__name__[:100]
            if execution_created:
                await self._execution_recorder.set_execution_status(
                    actor.tenant_id, execution_id, EXECUTION_FAILED, error_code=err_code
                )
            await self._schedule_store.finalize_run(
                claim,
                status="FAILED",
                error_code=err_code,
                error_message=str(exc)[:500],
                execution_id=execution_id if execution_created else None,
            )
        finally:
            if model_bound and self._model_config_resolver is not None:
                self._model_config_resolver.release_execution(actor.tenant_id, exec_id_str)
