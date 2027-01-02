"""Resume durable Codex handoffs without polling a model or running director work."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
from pathlib import Path
import re
from time import monotonic, sleep

from filelock import Timeout
from sqlalchemy import select, update

from app.core.failure_summary import failure_summary
from app.persistence.agent_canvas_codex_tasks import (
    change_task,
    get_row,
    publication_owner,
    task_view,
    transaction,
)
from app.persistence.event_repository import EventRepository
from app.persistence.agent_canvas_runtime_repository import AgentCanvasRuntimeRepository
from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasCodexTaskRow as Task,
    AgentCanvasExecutionMemberRow as Member,
    AgentCanvasExecutionRow as Execution,
    AgentCanvasNodeLeaseRow as Lease,
)
from app.persistence.project_deletion_repository import storage_key_is_referenced
from app.schemas.agent_canvas import CanvasNodeErrorV2, CanvasNodeV2, ResolvedNodeInputManifestV2
from app.schemas.agent_canvas_ad_media import CompiledProviderPromptV2
from app.schemas.agent_canvas_codex import CodexTaskErrorV1, CodexTaskV1
from app.schemas.agent_canvas_guided_authoring_policy import GuidedMediaResultPublicationContextV1
from app.schemas.agent_canvas_runtime import CanvasExecutionMembershipV2
from app.schemas.agent_canvas_runtime_authority import (
    CanvasExecutionResultCommitCommandV2,
    PreparedNodeResultV2,
)
from app.services.agent_canvas_execution_result_commit import (
    AgentCanvasExecutionResultCommitService,
)
from app.services.agent_canvas_codex_files import (
    MEDIA_SUFFIX,
    handoff_path,
    media_object_key,
    staging_lock,
)
from app.services.agent_canvas_fenced_lease import NodeLeaseService
from app.services.agent_canvas_node_execution import (
    GeneratedMediaPayload,
    NodeExecutionContext,
    NodeExecutionOutcome,
)
from app.services.agent_canvas_output_preparation import AgentCanvasOutputPreparationService
from app.services.v2_storage_adapter import StorageAdapter

logger = logging.getLogger(__name__)

_PENDING = ("publishing", "failed", "blocked", "cancelled", "superseded")
_PUBLICATION_WAIT_SECONDS = 10


class CodexResultRecovery:
    def __init__(
        self,
        data_dir: Path,
        runtime: AgentCanvasRuntimeRepository,
        preparer: AgentCanvasOutputPreparationService,
        committer: AgentCanvasExecutionResultCommitService,
        resume: Callable[[str], None],
        events: EventRepository,
        *,
        guided_media_context_resolver: Callable[
            [NodeExecutionContext, int, str], GuidedMediaResultPublicationContextV1 | None
        ],
    ) -> None:
        self.data_dir = data_dir.resolve()
        self.runtime = runtime
        self.preparer = preparer
        self.committer = committer
        self.resume = resume
        self.events = events
        self.guided_media_context_resolver = guided_media_context_resolver

    def sweep_handoffs(self) -> None:
        """Recover legacy accepted handoffs and reap both sides of interrupted renames."""
        runs = self.data_dir / "v2" / "runs"
        for pattern in ("codex/cxt_*", "*/codex/cxt_*"):
            for path in runs.glob(pattern):
                task_id = path.name.split(".", 1)[0]
                if not re.fullmatch(r"cxt_[a-f0-9]{32}", task_id) or path.resolve() != path:
                    continue
                try:
                    if path.parent == runs / "codex" and path.suffix in {".tmp", ".lock"}:
                        temporary = path.with_suffix(".tmp")
                        with staging_lock(temporary):
                            temporary.unlink(missing_ok=True)
                        continue
                    with transaction(self.runtime.database) as conn:
                        row = conn.execute(
                            select(Task.workflow_id, Task.status).where(Task.task_id == task_id)
                        ).first()
                        if not row or row.status != "publishing":
                            path.unlink(missing_ok=True)
                        elif path.parent == runs / "codex" and not path.suffix:
                            target = handoff_path(self.data_dir, row.workflow_id, task_id)
                            target.parent.mkdir(parents=True, exist_ok=True)
                            if not target.exists():
                                path.replace(target)
                except Timeout:
                    continue
                except OSError as error:
                    logger.warning(
                        "Codex handoff %s recovery failed: %s", task_id, failure_summary(error)
                    )

    def recover_due_tasks(self) -> tuple[str, ...]:
        with transaction(self.runtime.database, write=False) as conn:
            # A Windows copy can keep the handoff open past cancellation of its member.
            cancelled = conn.scalars(
                select(Task.task_id).where(
                    Task.status.in_(("cancelled", "superseded")), Task.result_json.is_not(None)
                )
            ).all()
            pending = conn.execute(
                select(Task.workflow_id, Task.task_id)
                .join(Member, Member.provider_task_id == Task.task_id)
                .join(Execution, Execution.execution_id == Member.execution_id)
                .where(
                    Task.status.in_(_PENDING),
                    Member.state == "running",
                    ~Execution.cancel_requested,
                )
            ).all()
        for task_id in cancelled:
            self._discard(task_id)
        return tuple(
            task_id for workflow_id, task_id in pending if self.recover(workflow_id, task_id)
        )

    def finish(self, workflow_id: str, task_id: str) -> None:
        """Publish an accepted result, or wait while a parallel request does it.

        Whoever holds the lease publishes. A failed publication releases it, and the
        next background cycle or a repeated submission continues from the handoff.
        """
        deadline = monotonic() + _PUBLICATION_WAIT_SECONDS
        while not self.recover(workflow_id, task_id):
            with transaction(self.runtime.database, write=False) as conn:
                row = get_row(conn, workflow_id, task_id)
                expires = conn.scalar(
                    select(Lease.expires_at).where(
                        Lease.execution_id == row["execution_id"],
                        Lease.node_id == row["node_id"],
                        Lease.owner_id == publication_owner(task_id),
                        Lease.state == "claimed",
                    )
                )
            if (
                row["status"] != "publishing"
                or not expires
                or datetime.fromisoformat(expires) <= datetime.now(timezone.utc)
                or monotonic() >= deadline
            ):
                return
            sleep(0.05)

    def recover(self, workflow_id: str, task_id: str) -> bool:
        with transaction(self.runtime.database, write=False) as conn:
            task = task_view(get_row(conn, workflow_id, task_id))
        if task.status not in _PENDING:
            return False
        lease = self.runtime.claim_lease(
            task.execution_id,
            task.node_id,
            owner_id=publication_owner(task_id),
            now=datetime.now(timezone.utc),
            ttl=timedelta(seconds=60),
        )
        if lease is None:
            return False
        superseded = False
        try:
            member = next(
                m for m in self.runtime.list_members(task.execution_id) if m.node_id == task.node_id
            )
            if member.state != "running" or member.provider_task_id != task_id:
                return False
            # Cancellation may have won between the initial read and the lease claim.
            if task.status == "publishing":
                with transaction(self.runtime.database, write=False) as conn:
                    task = task_view(get_row(conn, workflow_id, task_id))
                if task.status not in _PENDING:
                    return False
            prepared = None
            error = None
            fingerprint = f"codex-task:{task_id}"
            if task.status == "publishing":
                guard = NodeLeaseService(self.runtime).guard(lease)
                prepared, lease = guard.run_with_latest_lease(
                    lambda: self._prepare(task, member, fingerprint, lease.generation)
                )
                outcome = "succeeded"
                checksum = prepared.payload_digest
            else:
                outcome = "cancelled" if task.status in {"cancelled", "superseded"} else "failed"
                error = CanvasNodeErrorV2(
                    code=task.error.code if task.error else "codex_cancelled",
                    message=task.error.message if task.error else "The Codex task was cancelled.",
                    retryable=task.error.retryable if task.error else True,
                )
                checksum = hashlib.sha256(error.model_dump_json().encode()).hexdigest()
            self.committer.commit(
                CanvasExecutionResultCommitCommandV2(
                    workflow_id=workflow_id,
                    execution_id=task.execution_id,
                    member_id=member.member_id,
                    node_id=task.node_id,
                    lease_owner_id=lease.owner_id,
                    lease_generation=lease.generation,
                    logical_result_key=fingerprint,
                    payload_digest=checksum,
                    provider_task_id=task_id,
                    outcome=outcome,
                    prepared_result=prepared,
                    guided_media_context=prepared.guided_media_context if prepared else None,
                    error=error,
                    committed_at=datetime.now(timezone.utc),
                )
            )
        except Exception as failure:
            # The accepted handoff remains durable. Only this task is retried by the next cycle.
            with transaction(self.runtime.database, write=False) as conn:
                if get_row(conn, workflow_id, task_id)["status"] != task.status:
                    return False
            if isinstance(failure, V2PersistenceError) and failure.code == "node_version_changed":
                superseded = self.supersede(task, failure)
            else:
                logger.error(
                    "Codex result pending publication for %s: %s", task_id, failure_summary(failure)
                )
            if not superseded:
                return False
        finally:
            self.runtime.complete_lease(lease, now=datetime.now(timezone.utc))
        if superseded:
            return self.recover(workflow_id, task_id)
        self._discard(task_id)
        self.resume(task.execution_id)
        return True

    def supersede(self, task: CodexTaskV1, failure: V2PersistenceError) -> bool:
        with transaction(self.runtime.database) as conn:
            row = get_row(conn, task.workflow_id, task.task_id)
            if row["revision"] != task.revision or row["status"] != task.status:
                return False
            error = CodexTaskErrorV1(code=failure.code, message=str(failure))
            change_task(
                conn,
                self.events,
                task.task_id,
                datetime.now(timezone.utc),
                status="superseded",
                error_json=error.model_dump_json(),
            )
            return True

    def discard_cancelled(self, execution_id: str) -> None:
        with transaction(self.runtime.database, write=False) as conn:
            ids = conn.scalars(
                select(Task.task_id).where(
                    Task.execution_id == execution_id, Task.status == "cancelled"
                )
            ).all()
        for task_id in ids:
            self._discard(task_id)

    def _discard(self, task_id: str) -> None:
        try:
            with transaction(self.runtime.database) as conn:
                task = conn.execute(
                    select(Task.workflow_id, Task.status, Task.result_json).where(
                        Task.task_id == task_id
                    )
                ).first()
                if not task or task.status == "publishing":
                    return
                if task.status in {"cancelled", "superseded"} and task.result_json:
                    # Preserve cleanup authority until the object is gone or has another owner.
                    key = media_object_key(task.result_json)
                    if key and not storage_key_is_referenced(conn, key):
                        storage = StorageAdapter(self.data_dir)
                        target = storage.resolve_local_path(key)
                        if target == self.data_dir / key:
                            target.unlink(missing_ok=True)
                    conn.execute(
                        update(Task)
                        .where(Task.task_id == task_id)
                        .values(result_json=None, result_digest=None, upload_name=None)
                    )
                path = handoff_path(self.data_dir, task.workflow_id, task_id)
                path.unlink(missing_ok=True)
                for copy in path.parent.glob(f"{task_id}.*.tmp"):
                    copy.unlink(missing_ok=True)
        except OSError as error:
            logger.warning("Codex handoff %s cleanup failed: %s", task_id, failure_summary(error))

    def _prepare(
        self,
        task: CodexTaskV1,
        member: CanvasExecutionMembershipV2,
        fingerprint: str,
        generation: int,
    ) -> PreparedNodeResultV2:
        result = task.result
        assert result and task.brief
        node = CanvasNodeV2.model_validate(member.prompt_metadata["frozen_node"])
        stored = member.prompt_metadata.get("compiled_provider_prompt")
        manifest = (
            ResolvedNodeInputManifestV2.model_validate(member.resolved_input_manifest)
            if member.resolved_input_manifest
            else None
        )
        if (
            node.workflow_id != task.workflow_id
            or node.node_id != task.node_id
            or (
                manifest
                and (
                    manifest.execution_id != task.execution_id
                    or manifest.target_node_id != task.node_id
                    or manifest.run_intent_snapshot_id != member.run_intent_snapshot_id
                )
            )
        ):
            raise V2PersistenceError(
                "provider_recovery_context_invalid", "Codex handoff no longer matches its run."
            )
        effective = member.effective_parameters
        maker = (
            result.execution.tool
            or result.execution.model
            or result.execution.agent.model
            or task.kind
        )
        # Provenance is identifier-only. Keep the original display string on the result.
        model = (
            maker
            if re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_./@:-]*", maker)
            and ".." not in maker
            and "://" not in maker
            and not maker.lower().startswith("data:")
            else task.kind
        )
        context = NodeExecutionContext(
            execution_id=task.execution_id,
            node=node,
            inputs=(),
            accepted_node_revision=node.revision,
            model_id=model,
            provider_id="codex",
            input_manifest=manifest,
            compiled_prompt=CompiledProviderPromptV2.model_validate(stored) if stored else None,
            effective_parameters=effective,
            execution_mode=effective.execution_mode if effective else "manual_prompt_direct",
            semantic_extraction=effective.semantic_extraction if effective else "not_required",
        )
        data = handoff_path(self.data_dir, task.workflow_id, task.task_id).read_bytes()
        media = None
        if result.media:
            if hashlib.sha256(data).hexdigest() != result.media.sha256:
                raise V2PersistenceError(
                    "codex_result_invalid", "The accepted file changed in storage."
                )
            mime = result.media.mime_type
            media = GeneratedMediaPayload(
                content=data, mime_type=mime, filename=f"{task.node_id}.{MEDIA_SUFFIX[mime]}"
            )
        return self.preparer.prepare(
            context,
            NodeExecutionOutcome(
                provider="codex",
                provider_task_id=task.task_id,
                media=media,
                structured_content=None if media else json.loads(data),
            ),
            fingerprint=fingerprint,
            guided_media_context=(
                self.guided_media_context_resolver(context, generation, fingerprint)
                if media
                else None
            ),
        )
