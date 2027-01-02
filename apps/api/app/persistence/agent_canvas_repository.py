"""Transactional SQLite repositories for Agent Canvas V1 authoring."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from hashlib import sha256
from collections.abc import Callable, Mapping
from contextlib import nullcontext
from typing import Literal, TypeVar, cast
from uuid import uuid4

from pydantic import JsonValue
from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.engine import Connection, RowMapping
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.persistence.asset_library_repository import canvas_asset_is_referenced
from app.persistence.database import V2Database
from app.persistence.agent_canvas_codex_tasks import cancel_tasks
from app.persistence.agent_canvas_codex_text import edit_text_document, put_document
from app.persistence.agent_canvas_continuation_repository import (
    AgentCanvasContinuationOutboxRepository,
)
from app.persistence.agent_canvas_executor_repository import executor_in_transaction
from app.persistence.agent_canvas_node_media import mark_browser_preview, pin_initial_media
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    AgentCanvasPromptPreparationDispatchRepository,
    _parse_json_object,
    normalize_queued_node,
)
from app.persistence.agent_canvas_requirement_repository import (
    AgentCanvasRequirementRepository,
)
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasCodexTaskRow,
    AgentCanvasCodexPlanItemRow,
    AgentCanvasExecutionMemberRow,
    AgentCanvasExecutionResultCommitRow,
    AgentCanvasExecutionRow,
    AgentCanvasBindingRow,
    AgentCanvasConversationRow,
    AgentCanvasCreativeMemoryRow,
    AgentCanvasDocumentRow,
    AgentCanvasIdempotencyRow,
    AgentCanvasNodeRow,
    AgentCanvasPromptPreparationOutboxRow,
    AgentCanvasPromptContextSnapshotRow,
    AgentCanvasWorkflowRow,
    AssetVersionRow,
)
from app.persistence.project_repository import ProjectRepository
from app.persistence.project_deletion_repository import require_asset_not_purged
from app.persistence.provider_model_repository import ProviderModelRepository
from app.schemas.agent_canvas import (
    AgentCanvasDocumentRecordV2,
    AgentCanvasPromptContextSnapshotV2,
    AgentCanvasWorkflowV2,
    CanvasBindingSourceImageAssetV2,
    CanvasBindingSourceNodeV2,
    CanvasBindingMutationResponseV2,
    CanvasBindingV2,
    CanvasConnectedNodeCreateResponseV2,
    CanvasNodeErrorV2,
    CanvasNodeLatestAttemptV2,
    CanvasNodeV2,
    CanvasNodeRestoreResponseV2,
    CanvasMutationResponseV2,
    CanvasPositionV2,
    CanvasLayoutPatchResponseV2,
    CanvasLayoutPositionV2,
    CanvasModelSummaryV2,
    ResolvedTextInputSnapshotV2,
)
from app.schemas.agent_canvas_role_prompt_preparation import EditablePromptProjectionV1
from app.schemas.agent_canvas_requirements import RequirementDirectiveV1
from app.schemas.agent_canvas_video_parameters import CanvasParameterProvenanceV2
from app.schemas.agent_canvas_prompt_preparation import NodePromptPreparationV1
from app.schemas.agent_canvas_prompt_preparation_dispatch import (
    PromptPreparationDispatchV1,
    detached_context_payload,
)
from app.schemas.agent_canvas_prompt_assertion import (
    PromptAssertionEvidenceV1,
    safe_prompt_assertion_metadata,
)
from app.schemas.agent_canvas_editing import EditingNodeContentV2
from app.services.agent_canvas_editing_timeline import reconcile_editing_sources
from app.schemas.v2_persistence import V2EventInsert
from app.schemas.workflow_v2_projects import ProjectCreate
from app.services.agent_canvas_requirements import (
    update_requirement_compatibility_projection_in_transaction,
)
from app.services.agent_canvas_execution_mode import has_managed_prompt_preparation
from app.services.agent_canvas_character_prompt_reuse import retain_legacy_character_proof
from app.services.agent_canvas_node_change_authority import creative_node_inputs_changed, same_json
from app.services.agent_canvas_node_revision_authority import (
    PromptRevisionIntent,
    reconcile_node_prompt_revision,
)


_Saved = TypeVar("_Saved")


def repeat_if_overtaken(save: Callable[[], _Saved]) -> _Saved:
    """Apply an edit again to the new state when a finished run changed its Node meanwhile."""

    for _ in range(4):
        try:
            return save()
        except V2PersistenceError as error:
            if error.code != "node_state_changed":
                raise
    return save()


class AgentCanvasWorkflowRepository:
    """Own Agent Canvas workflow, node, binding, and revision transactions."""

    def __init__(
        self,
        database: V2Database,
        projects: ProjectRepository,
        events: EventRepository,
    ) -> None:
        if projects.database is not database or events.database is not database:
            raise ValueError("Agent Canvas repositories must share one V2Database.")
        self._database = database
        self._projects = projects
        self._events = events
        self._requirements = AgentCanvasRequirementRepository(database)
        self._prompt_dispatch = AgentCanvasPromptPreparationDispatchRepository(database, events)

    @property
    def database(self) -> V2Database:
        return self._database

    def exists(self, workflow_id: str) -> bool:
        """Return whether SQLite owns the workflow without loading its graph."""

        try:
            with self._database.engine.connect() as connection:
                workflow = connection.execute(
                    select(AgentCanvasWorkflowRow.workflow_id)
                    .where(AgentCanvasWorkflowRow.workflow_id == workflow_id)
                    .limit(1)
                ).scalar_one_or_none()
        except SQLAlchemyError as exc:
            raise _unavailable_error() from exc
        return workflow is not None

    def create_empty(
        self,
        *,
        project: ProjectCreate,
        workflow_id: str,
        idempotency_key: str,
        request_fingerprint: str,
    ) -> AgentCanvasWorkflowV2:
        """Atomically create one Project and its empty Agent Canvas workflow."""

        if not idempotency_key or not request_fingerprint:
            raise _invalid_idempotency_error()
        now = project.created_at
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    replay = _load_idempotency(
                        connection,
                        operation="create_project",
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                    )
                    if replay is not None:
                        connection.commit()
                        return AgentCanvasWorkflowV2.model_validate_json(replay)

                    self._projects.insert_in_transaction(connection, project)
                    connection.execute(
                        insert(AgentCanvasWorkflowRow).values(
                            workflow_id=workflow_id,
                            project_id=project.project_id,
                            workflow_schema_version=2,
                            canvas_model="agent_canvas_v1",
                            revision=1,
                            layout_revision=1,
                            created_at=now,
                            updated_at=now,
                        )
                    )
                    self._requirements.initialize_in_transaction(
                        connection,
                        workflow_id=workflow_id,
                        created_at=now,
                    )
                    conversation_id = f"conversation_{workflow_id}"
                    connection.execute(
                        insert(AgentCanvasConversationRow).values(
                            conversation_id=conversation_id,
                            workflow_id=workflow_id,
                            created_at=now,
                            updated_at=now,
                        )
                    )
                    connection.execute(
                        insert(AgentCanvasCreativeMemoryRow).values(
                            workflow_id=workflow_id,
                            creative_goal="",
                            target_audience="",
                            duration_format="",
                            approved_style_summary="",
                            approved_node_ids_json="{}",
                            open_questions_json="[]",
                            deferred_topics_json="[]",
                            rejection_notes_json="[]",
                            conversation_summary="",
                            summary_through_sequence_no=0,
                            memory_revision=0,
                            created_at=now,
                            updated_at=now,
                        )
                    )
                    created = AgentCanvasWorkflowV2(
                        workflow_id=workflow_id,
                        project_id=project.project_id,
                        revision=1,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            event_type="project_created",
                            created_at=now,
                            payload={
                                "project_id": project.project_id,
                                "canvas_model": "agent_canvas_v1",
                                "revision": 1,
                            },
                        ),
                    )
                    _store_idempotency(
                        connection,
                        operation="create_project",
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                        response_json=created.model_dump_json(),
                        created_at=now,
                    )
                    connection.commit()
                    return created
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _conflict_error("agent_canvas_create_conflict") from error
        except SQLAlchemyError as error:
            raise _unavailable_error() from error

    def get_workflow(
        self, workflow_id: str, *, connection: Connection | None = None
    ) -> AgentCanvasWorkflowV2:
        """Load the complete Agent Canvas authoring read model from SQLite."""

        try:
            with (
                nullcontext(connection)
                if connection is not None
                else self._database.engine.connect()
            ) as connection:
                workflow = (
                    connection.execute(
                        select(
                            AgentCanvasWorkflowRow.workflow_id,
                            AgentCanvasWorkflowRow.project_id,
                            AgentCanvasWorkflowRow.workflow_schema_version,
                            AgentCanvasWorkflowRow.canvas_model,
                            AgentCanvasWorkflowRow.revision,
                            AgentCanvasWorkflowRow.layout_revision,
                        ).where(AgentCanvasWorkflowRow.workflow_id == workflow_id)
                    )
                    .mappings()
                    .one_or_none()
                )
                if workflow is None:
                    raise _workflow_not_found_error()
                node_rows = (
                    connection.execute(
                        select(AgentCanvasNodeRow)
                        .where(AgentCanvasNodeRow.workflow_id == workflow_id)
                        .order_by(
                            AgentCanvasNodeRow.created_at.asc(),
                            AgentCanvasNodeRow.node_id.asc(),
                        )
                    )
                    .mappings()
                    .all()
                )
                node_rows = [row for row in node_rows if not _row_is_deleted(row)]
                binding_rows = (
                    connection.execute(
                        select(AgentCanvasBindingRow)
                        .where(AgentCanvasBindingRow.workflow_id == workflow_id)
                        .order_by(
                            AgentCanvasBindingRow.target_node_id.asc(),
                            AgentCanvasBindingRow.order_index.asc(),
                            AgentCanvasBindingRow.binding_id.asc(),
                        )
                    )
                    .mappings()
                    .all()
                )
                output_versions, latest_attempts = _load_node_runtime_projections(
                    connection,
                    node_rows,
                )
                # Within the caller's read transaction, a second connection would wait for a
                # committing writer that itself waits for this transaction.
                model_summaries = _load_model_summaries(self._database, node_rows, connection)
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return AgentCanvasWorkflowV2(
            workflow_id=str(workflow["workflow_id"]),
            project_id=str(workflow["project_id"]),
            workflow_schema_version=int(workflow["workflow_schema_version"]),
            canvas_model=cast(str, workflow["canvas_model"]),
            revision=int(workflow["revision"]),
            layout_revision=int(workflow["layout_revision"]),
            nodes=tuple(
                _node_from_row(
                    row,
                    model_summary=model_summaries.get(str(row["model_ref"])),
                    output_asset_version_id=output_versions.get(str(row["node_id"])),
                    latest_attempt=latest_attempts.get(str(row["node_id"])),
                )
                for row in node_rows
            ),
            bindings=tuple(_binding_from_row(row) for row in binding_rows),
            assets=(),
        )

    def workflow_id_for_project(self, project_id: str) -> str:
        try:
            with self._database.engine.connect() as connection:
                workflow_id = connection.execute(
                    select(AgentCanvasWorkflowRow.workflow_id).where(
                        AgentCanvasWorkflowRow.project_id == project_id
                    )
                ).scalar_one_or_none()
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        if workflow_id is None:
            raise _workflow_not_found_error()
        return str(workflow_id)

    def get_node(
        self, workflow_id: str, node_id: str, *, connection: Connection | None = None
    ) -> CanvasNodeV2:
        try:
            with (
                nullcontext(connection)
                if connection is not None
                else self._database.engine.connect()
            ) as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasNodeRow).where(
                            AgentCanvasNodeRow.workflow_id == workflow_id,
                            AgentCanvasNodeRow.node_id == node_id,
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                rows = [row] if row is not None else []
                output_versions, latest_attempts = _load_node_runtime_projections(connection, rows)
                model_summaries = _load_model_summaries(self._database, rows, connection)
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        if row is None or _row_is_deleted(row):
            raise _node_not_found_error()
        return _node_from_row(
            row,
            model_summary=model_summaries.get(str(row["model_ref"])),
            output_asset_version_id=output_versions.get(node_id),
            latest_attempt=latest_attempts.get(node_id),
        )

    def asset_is_referenced(self, asset_id: str) -> bool:
        """Return whether active canvas authoring points at one asset."""

        try:
            with self._database.engine.connect() as connection:
                return canvas_asset_is_referenced(connection, asset_id)
        except SQLAlchemyError as error:
            raise _unavailable_error() from error

    def add_node(
        self,
        node: CanvasNodeV2,
        *,
        expected_revision: int,
    ) -> AgentCanvasWorkflowV2:
        """Insert one node and advance the workflow revision exactly once."""

        node = normalize_queued_node(node)
        now = node.updated_at.isoformat()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    current_revision = _require_workflow_revision(
                        connection, node.workflow_id, expected_revision
                    )
                    if node.output_asset_id is not None:
                        require_asset_not_purged(connection, node.output_asset_id)
                    connection.execute(insert(AgentCanvasNodeRow).values(**_node_values(node)))
                    self._prompt_dispatch.ensure_for_node_in_transaction(
                        connection, node, now=node.updated_at
                    )
                    _advance_workflow_revision(
                        connection,
                        workflow_id=node.workflow_id,
                        current_revision=current_revision,
                        updated_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=node.workflow_id,
                            node_id=node.node_id,
                            event_type="canvas_node_created",
                            created_at=now,
                            payload={
                                "node_type": node.node_type,
                                "creative_role": node.creative_role,
                                "revision": current_revision + 1,
                            },
                        ),
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _conflict_error("canvas_node_conflict") from error
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_workflow(node.workflow_id)

    def update_layout(
        self,
        workflow_id: str,
        *,
        positions: dict[str, tuple[float, float]],
        expected_layout_revision: int,
    ) -> CanvasLayoutPatchResponseV2:
        """Atomically update positions without advancing semantic authoring."""

        if not positions or len(positions) > 200:
            raise V2PersistenceError(
                "layout_position_invalid",
                "Layout updates require between one and 200 nodes.",
                stage="agent_canvas_workflow_repository",
            )
        now = _utc_now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    workflow = (
                        connection.execute(
                            select(
                                AgentCanvasWorkflowRow.revision,
                                AgentCanvasWorkflowRow.layout_revision,
                            ).where(AgentCanvasWorkflowRow.workflow_id == workflow_id)
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if workflow is None:
                        raise _workflow_not_found_error()
                    current_layout_revision = int(workflow["layout_revision"])
                    if current_layout_revision != expected_layout_revision:
                        raise V2PersistenceError(
                            "layout_revision_conflict",
                            "Layout revision does not match the current revision.",
                            stage="agent_canvas_workflow_repository",
                        )
                    existing = {
                        str(row["node_id"])
                        for row in connection.execute(
                            select(
                                AgentCanvasNodeRow.node_id, AgentCanvasNodeRow.metadata_json
                            ).where(
                                AgentCanvasNodeRow.workflow_id == workflow_id,
                                AgentCanvasNodeRow.node_id.in_(tuple(positions)),
                            )
                        ).mappings()
                        if not _row_is_deleted(row)
                    }
                    missing = set(positions) - existing
                    if missing:
                        raise V2PersistenceError(
                            "layout_node_not_found",
                            "One or more layout nodes were not found.",
                            stage="agent_canvas_workflow_repository",
                        )
                    for node_id, (x, y) in positions.items():
                        connection.execute(
                            update(AgentCanvasNodeRow)
                            .where(
                                AgentCanvasNodeRow.workflow_id == workflow_id,
                                AgentCanvasNodeRow.node_id == node_id,
                            )
                            .values(position_x=x, position_y=y)
                        )
                    next_layout_revision = current_layout_revision + 1
                    connection.execute(
                        update(AgentCanvasWorkflowRow)
                        .where(
                            AgentCanvasWorkflowRow.workflow_id == workflow_id,
                            AgentCanvasWorkflowRow.layout_revision == current_layout_revision,
                        )
                        .values(
                            layout_revision=next_layout_revision,
                            updated_at=now,
                        )
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            event_type="canvas_layout_updated",
                            created_at=now,
                            payload={
                                "layout_revision": next_layout_revision,
                                "node_ids": list(positions),
                            },
                        ),
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return CanvasLayoutPatchResponseV2(
            workflow_id=workflow_id,
            revision=int(workflow["revision"]),
            layout_revision=next_layout_revision,
            positions=tuple(
                CanvasLayoutPositionV2(node_id=node_id, x=x, y=y)
                for node_id, (x, y) in positions.items()
            ),
        )

    def add_node_with_bindings(
        self,
        node: CanvasNodeV2,
        bindings: tuple[CanvasBindingV2, ...],
        *,
        expected_revision: int,
    ) -> AgentCanvasWorkflowV2:
        """Insert one node and its copied inputs as one authoring revision."""

        node = normalize_queued_node(node, bindings=bindings)
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    self.add_node_with_bindings_in_transaction(
                        connection,
                        node,
                        bindings,
                        expected_revision=expected_revision,
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _conflict_error("canvas_node_conflict") from error
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_workflow(node.workflow_id)

    def add_node_with_bindings_in_transaction(
        self,
        connection: Connection,
        node: CanvasNodeV2,
        bindings: tuple[CanvasBindingV2, ...],
        *,
        expected_revision: int,
        prompt_context: Mapping[str, object] | None = None,
    ) -> int:
        """Insert one node and its inputs inside a caller-owned transaction."""

        node = normalize_queued_node(
            node,
            bindings=bindings,
            context_digest=(
                _context_digest(prompt_context) if prompt_context is not None else None
            ),
        )
        current_revision = _require_workflow_revision(
            connection,
            node.workflow_id,
            expected_revision,
        )
        if (
            node.output_asset_id
            and executor_in_transaction(connection, node.workflow_id) == "codex"
        ):
            node = pin_initial_media(connection, node)
        connection.execute(insert(AgentCanvasNodeRow).values(**_node_values(node)))
        for binding in bindings:
            if binding.workflow_id != node.workflow_id or binding.target_node_id != node.node_id:
                raise _invalid_binding_batch_error()
            if isinstance(binding.source, CanvasBindingSourceNodeV2):
                _require_node(connection, binding.workflow_id, binding.source.node_id)
            connection.execute(insert(AgentCanvasBindingRow).values(**_binding_values(binding)))
        self._prompt_dispatch.ensure_for_node_in_transaction(
            connection,
            node,
            bindings=bindings,
            context=prompt_context,
            now=node.updated_at,
        )
        _advance_workflow_revision(
            connection,
            workflow_id=node.workflow_id,
            current_revision=current_revision,
            updated_at=node.updated_at.isoformat(),
        )
        self._events.append_in_transaction(
            connection,
            V2EventInsert(
                workflow_id=node.workflow_id,
                node_id=node.node_id,
                event_type="canvas_node_created",
                created_at=node.updated_at.isoformat(),
                payload={
                    "node_type": node.node_type,
                    "creative_role": node.creative_role,
                    "copied_binding_ids": [binding.binding_id for binding in bindings],
                    "revision": current_revision + 1,
                },
            ),
        )
        return current_revision + 1

    def require_workflow_revision_in_transaction(
        self, connection: Connection, workflow_id: str, expected_revision: int
    ) -> None:
        """Fence a read-only workflow snapshot in the caller's authority transaction."""
        _require_workflow_revision(connection, workflow_id, expected_revision)

    def require_node_revision_in_transaction(
        self,
        connection: Connection,
        *,
        workflow_id: str,
        node_id: str,
        expected_revision: int,
        expected_output_asset_id: str | None,
        expected_status: str | None = None,
    ) -> None:
        """Revalidate a source Node while the caller owns the write lock."""

        row = (
            connection.execute(
                select(
                    AgentCanvasNodeRow.revision,
                    AgentCanvasNodeRow.output_asset_id,
                    AgentCanvasNodeRow.status,
                ).where(
                    AgentCanvasNodeRow.workflow_id == workflow_id,
                    AgentCanvasNodeRow.node_id == node_id,
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None or int(row["revision"]) != expected_revision:
            raise V2PersistenceError(
                "guided_media_confirmation_stale",
                "Storyboard fan-out source changed before publication.",
                stage="agent_canvas_repository",
            )
        if str(row["output_asset_id"] or "") != str(expected_output_asset_id or ""):
            raise V2PersistenceError(
                "guided_media_confirmation_stale",
                "Storyboard fan-out source Asset changed before publication.",
                stage="agent_canvas_repository",
            )
        if expected_status is not None and row["status"] != expected_status:
            raise V2PersistenceError(
                "guided_media_confirmation_stale",
                "Confirmed media status changed before publication.",
                stage="agent_canvas_repository",
            )

    def upsert_guided_editing(
        self,
        node: CanvasNodeV2,
        bindings: tuple[CanvasBindingV2, ...],
        *,
        expected_revision: int,
    ) -> AgentCanvasWorkflowV2:
        """Atomically persist one guided Editing manifest and its explicit inputs."""

        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    self.upsert_guided_editing_in_transaction(
                        connection,
                        node,
                        bindings,
                        expected_revision=expected_revision,
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _conflict_error("canvas_binding_conflict") from error
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_workflow(node.workflow_id)

    def upsert_guided_editing_in_transaction(
        self,
        connection: Connection,
        node: CanvasNodeV2,
        bindings: tuple[CanvasBindingV2, ...],
        *,
        expected_revision: int,
    ) -> int:
        """Persist Editing topology inside its Plan and receipt transaction."""

        if node.node_type != "editing" or node.creative_role != "editing":
            raise _invalid_binding_batch_error()
        now = node.updated_at.isoformat()
        current_revision = _require_workflow_revision(
            connection,
            node.workflow_id,
            expected_revision,
        )
        existing_node = connection.execute(
            select(AgentCanvasNodeRow.node_id).where(
                AgentCanvasNodeRow.workflow_id == node.workflow_id,
                AgentCanvasNodeRow.node_id == node.node_id,
            )
        ).scalar_one_or_none()
        if existing_node is None:
            connection.execute(insert(AgentCanvasNodeRow).values(**_node_values(node)))
        else:
            node_values = _node_values(node)
            node_values.pop("node_id")
            node_values.pop("workflow_id")
            connection.execute(
                update(AgentCanvasNodeRow)
                .where(
                    AgentCanvasNodeRow.workflow_id == node.workflow_id,
                    AgentCanvasNodeRow.node_id == node.node_id,
                )
                .values(**node_values)
            )
        for binding in bindings:
            if (
                binding.workflow_id != node.workflow_id
                or binding.target_node_id != node.node_id
                or not isinstance(binding.source, CanvasBindingSourceNodeV2)
            ):
                raise _invalid_binding_batch_error()
            _require_node(
                connection,
                binding.workflow_id,
                binding.source.node_id,
            )
            existing_binding = connection.execute(
                select(AgentCanvasBindingRow.binding_id).where(
                    AgentCanvasBindingRow.workflow_id == binding.workflow_id,
                    AgentCanvasBindingRow.binding_id == binding.binding_id,
                )
            ).scalar_one_or_none()
            if existing_binding is None:
                connection.execute(insert(AgentCanvasBindingRow).values(**_binding_values(binding)))
            else:
                binding_values = _binding_values(binding)
                binding_values.pop("binding_id")
                binding_values.pop("workflow_id")
                connection.execute(
                    update(AgentCanvasBindingRow)
                    .where(
                        AgentCanvasBindingRow.workflow_id == binding.workflow_id,
                        AgentCanvasBindingRow.binding_id == binding.binding_id,
                    )
                    .values(**binding_values)
                )
        _advance_workflow_revision(
            connection,
            workflow_id=node.workflow_id,
            current_revision=current_revision,
            updated_at=now,
        )
        self._events.append_in_transaction(
            connection,
            V2EventInsert(
                workflow_id=node.workflow_id,
                node_id=node.node_id,
                event_type="guided_editing_updated",
                created_at=now,
                payload={
                    "binding_ids": [binding.binding_id for binding in bindings],
                    "manifest_revision": node.structured_content.get("manifest", {}).get(
                        "manifest_revision"
                    ),
                    "revision": current_revision + 1,
                },
            ),
        )
        return current_revision + 1

    def update_node(
        self,
        node: CanvasNodeV2,
        *,
        expected_revision: int,
        expected_node_revision: int | None = None,
        expected_updated_at: datetime | None = None,
        node_scoped: bool = False,
        prompt_revision_intent: PromptRevisionIntent = "carry",
        update_position: bool = False,
        transaction: Connection | None = None,
    ) -> AgentCanvasWorkflowV2:
        """Replace one node record and advance authoring once.

        A finished run changes the record without a new authoring revision. A caller that writes back
        a whole record passes `expected_updated_at` so that it cannot undo such a change.
        """

        bindings_for_node: tuple[CanvasBindingV2, ...] = ()
        now = node.updated_at.isoformat()
        values = _node_values(node)
        values.pop("node_id")
        values.pop("workflow_id")
        try:
            with (
                nullcontext(transaction)
                if transaction is not None
                else self._database.engine.connect()
            ) as connection:
                if transaction is None:
                    connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    require_revision = (
                        _require_workflow_revision_at_least
                        if node_scoped and expected_node_revision is not None
                        else _require_workflow_revision
                    )
                    current_revision = require_revision(
                        connection, node.workflow_id, expected_revision
                    )
                    current_row = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == node.workflow_id,
                                AgentCanvasNodeRow.node_id == node.node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if current_row is None:
                        raise _node_not_found_error()
                    current_node = _node_from_row(current_row)
                    if not update_position:
                        # Layout has its own revision and can change while authoring runs.
                        node = node.model_copy(update={"position": current_node.position})
                        values["position_x"] = current_node.position.x
                        values["position_y"] = current_node.position.y
                    if (
                        expected_node_revision is not None
                        and current_node.revision != expected_node_revision
                    ):
                        raise V2PersistenceError(
                            "node_revision_conflict" if node_scoped else "prompt_revision_conflict",
                            "The editable prompt projection does not match the Node revision.",
                            stage="agent_canvas_workflow_repository",
                        )
                    if (
                        expected_updated_at is not None
                        and current_node.updated_at != expected_updated_at
                    ):
                        raise V2PersistenceError(
                            "node_state_changed",
                            "A run changed this Node while the edit was being prepared.",
                            stage="agent_canvas_workflow_repository",
                        )
                    if _node_values(current_node) == _node_values(node):
                        if transaction is None:
                            connection.commit()
                        return self.get_workflow(node.workflow_id, connection=transaction)
                    requested_manual_prompt = node.prompt_preparation.status in {
                        "ready",
                        "waiting_user",
                    } and not _has_managed_prompt_preparation(node)
                    current_preparation_status = current_node.prompt_preparation.status
                    current_preparation_managed = _has_managed_prompt_preparation(current_node)
                    user_prompt_edit = (
                        current_node.generation_prompt != node.generation_prompt
                        and current_node.summary_prompt == node.summary_prompt
                        and same_json(current_node.structured_content, node.structured_content)
                        and current_node.model_selection_mode == node.model_selection_mode
                        and current_node.model_ref == node.model_ref
                        and same_json(current_node.parameters, node.parameters)
                        and node.node_type in {"image", "video", "audio"}
                        and requested_manual_prompt
                        and current_preparation_managed
                    )
                    if (
                        node.execution_mode == "generative"
                        and _prompt_input_changed(current_node, node)
                        and not requested_manual_prompt
                        and (
                            current_preparation_status
                            in {"queued", "working", "failed", "superseded"}
                            or (
                                current_preparation_status == "ready"
                                and current_preparation_managed
                            )
                        )
                    ):
                        # A changed prompt/input snapshot cannot reuse a
                        # completed operation identity.  Re-enter the normal
                        # queued authority and derive one successor below.
                        node = node.model_copy(
                            update={
                                "status": "draft",
                                "output_asset_id": None,
                                "prompt_context_snapshot_id": None,
                                "metadata": {
                                    key: value
                                    for key, value in node.metadata.items()
                                    if not key.startswith("prompt_")
                                    and key != "prepared_reference_snapshots"
                                },
                                "prompt_preparation": _queued_preparation_for_revision(
                                    node.prompt_preparation,
                                    node.updated_at,
                                ),
                            }
                        )
                    if node.prompt_preparation.status == "queued":
                        if (
                            expected_node_revision is not None
                            and current_node.prompt_preparation.status == "queued"
                            and node.prompt_preparation.operation_id
                            == current_node.prompt_preparation.operation_id
                            and node.revision != current_node.revision
                        ):
                            node = node.model_copy(
                                update={
                                    "prompt_preparation": node.prompt_preparation.model_copy(
                                        update={"operation_id": None}
                                    )
                                }
                            )
                        bindings_for_node = _load_target_bindings(
                            connection,
                            node.workflow_id,
                            node.node_id,
                        )
                        node = normalize_queued_node(node, bindings=bindings_for_node)
                        values = _node_values(node)
                        values.pop("node_id")
                        values.pop("workflow_id")
                    node = reconcile_node_prompt_revision(
                        current_node, node, intent=prompt_revision_intent
                    )
                    values = _node_values(node)
                    values.pop("node_id")
                    values.pop("workflow_id")
                    updated = connection.execute(
                        update(AgentCanvasNodeRow)
                        .where(
                            AgentCanvasNodeRow.workflow_id == node.workflow_id,
                            AgentCanvasNodeRow.node_id == node.node_id,
                        )
                        .values(**values)
                    )
                    if updated.rowcount != 1:
                        raise _node_not_found_error()
                    edit_text_document(
                        connection, current_row, node.structured_content, node.revision, now
                    )
                    if (
                        node.node_type in ("video", "audio")
                        and node.output_asset_id
                        and node.output_asset_id != current_node.output_asset_id
                    ):
                        previous = node_output_versions(connection, [current_row]).get(node.node_id)
                        reconcile_editing_manifests(
                            connection,
                            node.workflow_id,
                            now,
                            previous=(node.node_id, previous) if previous else None,
                        )
                    if node.node_type == "editing" and not same_json(
                        node.parameters, current_node.parameters
                    ):
                        mark_browser_preview(connection, node)
                    if update_position and node.position != current_node.position:
                        connection.execute(
                            update(AgentCanvasWorkflowRow)
                            .where(AgentCanvasWorkflowRow.workflow_id == node.workflow_id)
                            .values(layout_revision=AgentCanvasWorkflowRow.layout_revision + 1)
                        )
                    if node.prompt_preparation.status == "queued":
                        self._prompt_dispatch.supersede_and_enqueue_in_transaction(
                            connection,
                            node=node,
                            bindings=bindings_for_node,
                            reason="node_prompt_input_changed",
                            now=node.updated_at,
                        )
                    elif requested_manual_prompt and current_preparation_managed:
                        if (
                            current_preparation_status == "failed"
                            and current_node.prompt_preparation.operation_id
                            and node.prompt_preparation.status == "ready"
                        ):
                            AgentCanvasContinuationOutboxRepository(
                                self._database, self._events
                            ).recover_prompt_owner(
                                connection,
                                node.workflow_id,
                                node.node_id,
                                current_node.prompt_preparation.operation_id,
                                node.updated_at,
                            )
                        self._prompt_dispatch.supersede_for_user_authoring_in_transaction(
                            connection,
                            workflow_id=node.workflow_id,
                            node_id=node.node_id,
                            reason="explicit_node_authoring",
                            now=node.updated_at,
                        )
                    elif not (
                        current_node.prompt_preparation.status == "ready"
                        and node.prompt_preparation == current_node.prompt_preparation
                        and not _prompt_input_changed(current_node, node)
                    ):
                        self._prompt_dispatch.ensure_for_node_in_transaction(
                            connection,
                            node,
                            bindings=bindings_for_node,
                            now=node.updated_at,
                        )
                    if not user_prompt_edit and (
                        _prompt_input_changed(current_node, node)
                        or current_node.output_asset_id != node.output_asset_id
                    ):
                        _invalidate_prompt_preparations_for_source(
                            connection,
                            events=self._events,
                            prompt_dispatch=self._prompt_dispatch,
                            workflow_id=node.workflow_id,
                            source_node_id=node.node_id,
                            updated_at=now,
                        )
                    _advance_workflow_revision(
                        connection,
                        workflow_id=node.workflow_id,
                        current_revision=current_revision,
                        updated_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=node.workflow_id,
                            node_id=node.node_id,
                            event_type="canvas_node_updated",
                            created_at=now,
                            payload={
                                "node_revision": node.revision,
                                "revision": current_revision + 1,
                            },
                        ),
                    )
                    if transaction is None:
                        connection.commit()
                except BaseException:
                    if transaction is None:
                        connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_workflow(node.workflow_id, connection=transaction)

    def update_node_prompt_preparation(
        self,
        node: CanvasNodeV2,
        *,
        expected_node_revision: int,
        expected_workflow_revision: int,
        dispatch_context: Mapping[str, object] | None = None,
    ) -> CanvasNodeV2:
        """Compare-and-swap one prompt operation while tolerating exact replay."""

        if node.revision != expected_node_revision + 1:
            raise _prompt_preparation_conflict()
        now = node.updated_at.isoformat()
        values = _node_values(node)
        values.pop("node_id")
        values.pop("workflow_id")
        replayed = False
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    row = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == node.workflow_id,
                                AgentCanvasNodeRow.node_id == node.node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if row is None:
                        raise _node_not_found_error()
                    current = _node_from_row(row)
                    if current.revision != expected_node_revision:
                        if _prompt_preparation_replays(current, node):
                            replayed = True
                            connection.commit()
                        else:
                            raise _prompt_preparation_conflict()
                    else:
                        current_workflow_revision = _require_workflow_revision_at_least(
                            connection,
                            node.workflow_id,
                            expected_workflow_revision,
                        )
                        node = reconcile_node_prompt_revision(
                            current,
                            node,
                            intent="invalidate"
                            if current.generation_prompt and not node.generation_prompt
                            else "author"
                            if node.prompt_preparation.status in {"ready", "failed"}
                            and (
                                node.generation_prompt != current.generation_prompt
                                or node.prompt_presentation != current.prompt_presentation
                            )
                            else "carry",
                        )
                        values = _node_values(node)
                        values.pop("node_id")
                        values.pop("workflow_id")
                        # Prompt results must never replace coordinates from an earlier snapshot.
                        values.pop("position_x")
                        values.pop("position_y")
                        updated = connection.execute(
                            update(AgentCanvasNodeRow)
                            .where(
                                AgentCanvasNodeRow.workflow_id == node.workflow_id,
                                AgentCanvasNodeRow.node_id == node.node_id,
                                AgentCanvasNodeRow.revision == expected_node_revision,
                            )
                            .values(**values)
                        )
                        if updated.rowcount != 1:
                            raise _prompt_preparation_conflict()
                        if node.prompt_preparation.status == "queued":
                            # Legacy callers may transition a queued Draft
                            # without having persisted its owner yet.  Keep
                            # the Node projection and dispatch intent in this
                            # same CAS transaction.
                            self._prompt_dispatch.ensure_for_node_in_transaction(
                                connection,
                                node,
                                now=node.updated_at,
                            )
                        elif node.prompt_preparation.status in {
                            "ready",
                            "failed",
                            "superseded",
                        }:
                            try:
                                self._prompt_dispatch.reconcile_node_terminal_in_transaction(
                                    connection,
                                    node=node,
                                    now=node.updated_at,
                                )
                            except V2PersistenceError as error:
                                if (
                                    error.code != "prompt_preparation_dispatch_missing"
                                    or dispatch_context is None
                                ):
                                    raise
                                # Synchronous callers may replace a legacy
                                # queued identity while preparing a Draft.
                                # Persist the supplied immutable context and
                                # terminal owner in this same CAS transaction;
                                # callers without that proof still fail closed.
                                self._prompt_dispatch.ensure_for_node_in_transaction(
                                    connection,
                                    node,
                                    context=dispatch_context,
                                    now=node.updated_at,
                                )
                                self._prompt_dispatch.reconcile_node_terminal_in_transaction(
                                    connection,
                                    node=node,
                                    now=node.updated_at,
                                )
                        if node.prompt_preparation.status in {"ready", "failed", "superseded"}:
                            _invalidate_prompt_preparations_for_source(
                                connection,
                                events=self._events,
                                prompt_dispatch=self._prompt_dispatch,
                                workflow_id=node.workflow_id,
                                source_node_id=node.node_id,
                                updated_at=now,
                            )
                        _advance_workflow_revision(
                            connection,
                            workflow_id=node.workflow_id,
                            current_revision=current_workflow_revision,
                            updated_at=now,
                        )
                        event_type = {
                            "working": "node_prompt_preparation_started",
                            "ready": "node_prompt_preparation_ready",
                            "failed": "node_prompt_preparation_failed",
                            "queued": "node_prompt_preparation_queued",
                            "superseded": "node_prompt_preparation_superseded",
                        }[node.prompt_preparation.status]
                        self._events.append_in_transaction(
                            connection,
                            V2EventInsert(
                                workflow_id=node.workflow_id,
                                node_id=node.node_id,
                                event_type=event_type,
                                created_at=now,
                                payload={
                                    "node_revision": node.revision,
                                    "workflow_revision": current_workflow_revision + 1,
                                    "creative_role": node.creative_role,
                                    "prompt_preparation_status": (node.prompt_preparation.status),
                                    "operation_id": node.prompt_preparation.operation_id,
                                    "recipe_id": node.prompt_preparation.recipe_id,
                                    "recipe_version": node.prompt_preparation.recipe_version,
                                    "recipe_digest": node.prompt_preparation.recipe_digest,
                                    "prompt_digest": node.prompt_preparation.prompt_digest,
                                    "binding_digest": node.prompt_preparation.binding_digest,
                                    **(
                                        safe_prompt_assertion_metadata(
                                            node.prompt_preparation.assertion_evidence
                                        )
                                        if node.prompt_preparation.assertion_evidence is not None
                                        else {}
                                    ),
                                    "error_code": (
                                        node.prompt_preparation.error.code
                                        if node.prompt_preparation.error is not None
                                        else None
                                    ),
                                },
                            ),
                        )
                        connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        restored = self.get_node(node.workflow_id, node.node_id)
        return restored if replayed else restored

    def refresh_ready_prompt_references(
        self,
        workflow_id: str,
        node_id: str,
        *,
        operation_id: str,
        assertion_evidence: PromptAssertionEvidenceV1,
        binding_digest: str | None,
        prepared_reference_snapshots: list[dict[str, object]],
    ) -> CanvasNodeV2:
        """Refresh a READY prompt's reference evidence without re-authoring it.

        User rule (2026-10-19): once a node's text prompt is ready, automatic
        paths never regenerate, supersede, or clear it. When only upstream
        references changed, the prompt text, status, and outputs stay; only
        the reference evidence, binding digest, and reference snapshots move
        to the current sources.
        """

        now = _utc_now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    row = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == workflow_id,
                                AgentCanvasNodeRow.node_id == node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if row is None:
                        raise _node_not_found_error()
                    current = _node_from_row(row)
                    if current.prompt_preparation.operation_id != operation_id:
                        raise _prompt_preparation_conflict()
                    if current.prompt_preparation.status != "ready":
                        connection.commit()
                        return current
                    if (
                        current.prompt_preparation.assertion_evidence == assertion_evidence
                        and current.prompt_preparation.binding_digest == binding_digest
                        and current.metadata.get("prompt_reference_bundle_digest") == binding_digest
                        and current.metadata.get("prepared_reference_snapshots")
                        == prepared_reference_snapshots
                    ):
                        connection.commit()
                        return current
                    refreshed = current.model_copy(
                        update={
                            "revision": current.revision + 1,
                            "updated_at": datetime.fromisoformat(now),
                            "prompt_preparation": current.prompt_preparation.model_copy(
                                update={
                                    "assertion_evidence": assertion_evidence,
                                    "binding_digest": binding_digest,
                                    "updated_at": datetime.fromisoformat(now),
                                }
                            ),
                            "metadata": {
                                **current.metadata,
                                **safe_prompt_assertion_metadata(assertion_evidence),
                                "prompt_reference_bundle_digest": binding_digest,
                                "prepared_reference_snapshots": prepared_reference_snapshots,
                            },
                        }
                    )
                    refreshed = reconcile_node_prompt_revision(current, refreshed)
                    values = _node_values(refreshed)
                    values.pop("node_id")
                    values.pop("workflow_id")
                    updated = connection.execute(
                        update(AgentCanvasNodeRow)
                        .where(
                            AgentCanvasNodeRow.workflow_id == workflow_id,
                            AgentCanvasNodeRow.node_id == node_id,
                            AgentCanvasNodeRow.revision == current.revision,
                        )
                        .values(**values)
                    )
                    if updated.rowcount != 1:
                        raise _prompt_preparation_conflict()
                    current_workflow_revision = int(
                        connection.execute(
                            select(AgentCanvasWorkflowRow.revision).where(
                                AgentCanvasWorkflowRow.workflow_id == workflow_id
                            )
                        ).scalar_one()
                    )
                    _advance_workflow_revision(
                        connection,
                        workflow_id=workflow_id,
                        current_revision=current_workflow_revision,
                        updated_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            node_id=node_id,
                            event_type="node_prompt_references_refreshed",
                            created_at=now,
                            payload={
                                "node_revision": refreshed.revision,
                                "workflow_revision": current_workflow_revision + 1,
                                "operation_id": operation_id,
                                "binding_digest": binding_digest,
                                **safe_prompt_assertion_metadata(assertion_evidence),
                            },
                        ),
                    )
                    connection.commit()
                    return self.get_node(workflow_id, node_id)
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error

    def invalidate_prompt_preparation_for_dependency_change(
        self,
        workflow_id: str,
        node_id: str,
        *,
        operation_id: str,
    ) -> CanvasNodeV2:
        """Supersede one preparation and enqueue its current successor atomically."""

        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    row = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == workflow_id,
                                AgentCanvasNodeRow.node_id == node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if row is None:
                        raise _node_not_found_error()
                    current = _node_from_row(row)
                    if current.prompt_preparation.operation_id != operation_id:
                        raise _prompt_preparation_conflict()
                    if current.prompt_preparation.status != "ready":
                        connection.commit()
                        return current
                    current_workflow_revision = int(
                        connection.execute(
                            select(AgentCanvasWorkflowRow.revision).where(
                                AgentCanvasWorkflowRow.workflow_id == workflow_id
                            )
                        ).scalar_one()
                    )
                    invalidated = _invalidate_target_prompt_preparation(
                        connection,
                        events=self._events,
                        prompt_dispatch=self._prompt_dispatch,
                        workflow_id=workflow_id,
                        target_node_id=node_id,
                        expected_operation_id=operation_id,
                        updated_at=_utc_now(),
                    )
                    if invalidated is None:
                        connection.commit()
                        return current
                    _advance_workflow_revision(
                        connection,
                        workflow_id=workflow_id,
                        current_revision=current_workflow_revision,
                        updated_at=invalidated.updated_at.isoformat(),
                    )
                    connection.commit()
                    return invalidated
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error

    def reconcile_stale_prompt_preparation_dispatch(
        self,
        dispatch: PromptPreparationDispatchV1,
        *,
        worker_id: str,
        lease_generation: int,
        reason: str,
        now: datetime,
    ) -> PromptPreparationDispatchV1 | None:
        """Reconcile a stale worker against the latest Node snapshot atomically."""

        timestamp = now.astimezone(timezone.utc) if now.tzinfo is not None else now
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    owned = self._prompt_dispatch.assert_owned_in_transaction(
                        connection,
                        dispatch.dispatch_id,
                        worker_id=worker_id,
                        lease_generation=lease_generation,
                        now=timestamp,
                    )
                    node_row = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == dispatch.workflow_id,
                                AgentCanvasNodeRow.node_id == dispatch.node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if node_row is None:
                        if owned.status == "superseded":
                            connection.commit()
                            return owned
                        result = self._prompt_dispatch.supersede_owned_in_transaction(
                            connection,
                            dispatch.dispatch_id,
                            worker_id=worker_id,
                            lease_generation=lease_generation,
                            reason=reason,
                            now=timestamp,
                        )
                        connection.commit()
                        return result

                    current = _node_from_row(node_row)
                    successor: PromptPreparationDispatchV1 | None = None
                    if (
                        current.prompt_preparation.operation_id == dispatch.operation_id
                        and current.prompt_preparation.status in {"working", "queued"}
                    ):
                        workflow_revision = int(
                            connection.execute(
                                select(AgentCanvasWorkflowRow.revision).where(
                                    AgentCanvasWorkflowRow.workflow_id == dispatch.workflow_id
                                )
                            ).scalar_one()
                        )
                        queued = _invalidate_target_prompt_preparation(
                            connection,
                            events=self._events,
                            prompt_dispatch=self._prompt_dispatch,
                            workflow_id=dispatch.workflow_id,
                            target_node_id=dispatch.node_id,
                            updated_at=timestamp.isoformat(),
                            expected_operation_id=dispatch.operation_id,
                        )
                        if queued is not None:
                            _advance_workflow_revision(
                                connection,
                                workflow_id=dispatch.workflow_id,
                                current_revision=workflow_revision,
                                updated_at=queued.updated_at.isoformat(),
                            )
                            successor = self._prompt_dispatch.get_for_node_operation_in_transaction(
                                connection,
                                dispatch.workflow_id,
                                dispatch.node_id,
                                queued.prompt_preparation.operation_id or "",
                            )
                    elif (
                        current.prompt_preparation.status == "queued"
                        and current.execution_mode == "generative"
                    ):
                        bindings = _load_target_bindings(
                            connection,
                            dispatch.workflow_id,
                            dispatch.node_id,
                        )
                        successor = self._prompt_dispatch.supersede_and_enqueue_in_transaction(
                            connection,
                            node=current,
                            bindings=bindings,
                            context=(dispatch.context_json if dispatch.context_digest else None),
                            reason=reason,
                            now=timestamp,
                        )

                    if successor is None and owned.status != "superseded":
                        owned = self._prompt_dispatch.supersede_owned_in_transaction(
                            connection,
                            dispatch.dispatch_id,
                            worker_id=worker_id,
                            lease_generation=lease_generation,
                            reason=reason,
                            now=timestamp,
                        )
                    connection.commit()
                    return successor or owned
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error

    def replace_derived_video_parameters(
        self,
        workflow_id: str,
        node_id: str,
        *,
        expected_node_revision: int,
        derived_parameters: dict[str, JsonValue],
        derived_provenance: dict[str, CanvasParameterProvenanceV2],
        now: datetime,
    ) -> CanvasNodeV2:
        """Replace derived Video parameters without overwriting manual values."""

        if set(derived_parameters) != set(derived_provenance) or any(
            provenance.origin == "manual" for provenance in derived_provenance.values()
        ):
            raise V2PersistenceError(
                "node_parameter_compilation_failed",
                "Derived parameter values and provenance do not match.",
                stage="parameter_compilation",
                details={"reason": "invalid_derived_parameters"},
            )
        timestamp = now.isoformat()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    row = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == workflow_id,
                                AgentCanvasNodeRow.node_id == node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if row is None:
                        raise _node_not_found_error()
                    if int(row["revision"]) != expected_node_revision:
                        raise _parameter_authoring_changed_error()
                    current = _node_from_row(row)
                    if current.node_type != "video":
                        raise V2PersistenceError(
                            "node_parameter_compilation_failed",
                            "Derived Video parameters require a Video Node.",
                            stage="parameter_compilation",
                            details={"reason": "invalid_node_type"},
                        )
                    manual_parameters = {
                        field: value
                        for field, value in current.parameters.items()
                        if current.parameter_provenance.get(field) is not None
                        and current.parameter_provenance[field].origin == "manual"
                    }
                    manual_provenance = {
                        field: provenance
                        for field, provenance in current.parameter_provenance.items()
                        if provenance.origin == "manual" and field in manual_parameters
                    }
                    deterministic_parameters = {
                        field: value
                        for field, value in current.parameters.items()
                        if field not in current.parameter_provenance
                    }
                    parameters = {
                        **deterministic_parameters,
                        **derived_parameters,
                        **manual_parameters,
                    }
                    provenance = {**derived_provenance, **manual_provenance}
                    if (
                        parameters == current.parameters
                        and provenance == current.parameter_provenance
                    ):
                        connection.commit()
                        return current
                    # Keep derived parameters and inherited prompt authority
                    # synchronized in the same authoring revision.
                    updated_revision = expected_node_revision + 1
                    successor = reconcile_node_prompt_revision(
                        current,
                        current.model_copy(
                            update={
                                "revision": updated_revision,
                                "parameters": parameters,
                                "parameter_provenance": provenance,
                                "updated_at": now,
                            }
                        ),
                    )
                    updated = connection.execute(
                        update(AgentCanvasNodeRow)
                        .where(
                            AgentCanvasNodeRow.workflow_id == workflow_id,
                            AgentCanvasNodeRow.node_id == node_id,
                            AgentCanvasNodeRow.revision == expected_node_revision,
                        )
                        .values(
                            parameters_json=_json_dump(parameters),
                            parameter_provenance_json=_json_dump(
                                {
                                    field: item.model_dump(mode="json")
                                    for field, item in provenance.items()
                                }
                            ),
                            metadata_json=_node_values(successor)["metadata_json"],
                            revision=updated_revision,
                            updated_at=timestamp,
                        )
                    )
                    if updated.rowcount != 1:
                        raise _parameter_authoring_changed_error()
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            node_id=node_id,
                            event_type="canvas_node_updated",
                            created_at=timestamp,
                            payload={
                                "node_revision": updated_revision,
                                "updated_fields": ["parameters", "parameter_provenance"],
                            },
                        ),
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_node(workflow_id, node_id)

    def set_node_runtime_state(
        self,
        workflow_id: str,
        node_id: str,
        *,
        status: str,
        updated_at: datetime,
        error: CanvasNodeErrorV2 | None = None,
        event_type: str,
        execution_id: str,
        event_payload: dict[str, object] | None = None,
        only_if_idle: bool = False,
    ) -> CanvasNodeV2:
        """Update operational node state without advancing authoring revision."""

        timestamp = updated_at.isoformat()
        try:
            with self._database.engine.begin() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                current = (
                    connection.execute(
                        select(AgentCanvasNodeRow).where(
                            AgentCanvasNodeRow.workflow_id == workflow_id,
                            AgentCanvasNodeRow.node_id == node_id,
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if current is None:
                    raise _node_not_found_error()
                if _row_is_deleted(current):
                    return _node_from_row(current)
                if str(current["status"]) == "ready" and status not in {"ready", "working"}:
                    return _node_from_row(current)
                if only_if_idle and current["status"] in {"working", "failed"}:
                    # A refused request owns neither the active run nor the reason of a failure.
                    return _node_from_row(current)
                changed = connection.execute(
                    update(AgentCanvasNodeRow)
                    .where(
                        AgentCanvasNodeRow.workflow_id == workflow_id,
                        AgentCanvasNodeRow.node_id == node_id,
                    )
                    .values(
                        status=status,
                        error_json=error.model_dump_json() if error else None,
                        updated_at=timestamp,
                    )
                )
                if changed.rowcount != 1:
                    raise _node_not_found_error()
                self._events.append_in_transaction(
                    connection,
                    V2EventInsert(
                        workflow_id=workflow_id,
                        execution_id=execution_id,
                        node_id=node_id,
                        event_type=event_type,
                        created_at=timestamp,
                        payload=event_payload or {},
                    ),
                )
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_node(workflow_id, node_id)

    def publish_node_output(
        self,
        workflow_id: str,
        node_id: str,
        *,
        execution_id: str,
        updated_at: datetime,
        output_asset_id: str | None = None,
        structured_content: dict[str, object] | None = None,
    ) -> CanvasNodeV2:
        """Publish a validated output and terminal node event monotonically."""

        timestamp = updated_at.isoformat()
        try:
            with self._database.engine.begin() as connection:
                current = (
                    connection.execute(
                        select(AgentCanvasNodeRow).where(
                            AgentCanvasNodeRow.workflow_id == workflow_id,
                            AgentCanvasNodeRow.node_id == node_id,
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if current is None:
                    raise _node_not_found_error()
                if str(current["status"]) == "ready":
                    return _node_from_row(current)
                values: dict[str, object] = {
                    "status": "ready",
                    "error_json": None,
                    "updated_at": timestamp,
                }
                if output_asset_id is not None:
                    values["output_asset_id"] = output_asset_id
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            execution_id=execution_id,
                            node_id=node_id,
                            asset_id=output_asset_id,
                            event_type="asset_published",
                            created_at=timestamp,
                            payload={"asset_id": output_asset_id},
                        ),
                    )
                if structured_content is not None:
                    values["structured_content_json"] = _json_dump(structured_content)
                connection.execute(
                    update(AgentCanvasNodeRow)
                    .where(
                        AgentCanvasNodeRow.workflow_id == workflow_id,
                        AgentCanvasNodeRow.node_id == node_id,
                    )
                    .values(**values)
                )
                if output_asset_id and current["node_type"] in ("video", "audio"):
                    previous = node_output_versions(connection, [current]).get(node_id)
                    reconcile_editing_manifests(
                        connection,
                        workflow_id,
                        timestamp,
                        previous=(node_id, previous) if previous else None,
                    )
                invalidate_prompt_preparations_for_source_in_transaction(
                    connection,
                    events=self._events,
                    prompt_dispatch=self._prompt_dispatch,
                    workflow_id=workflow_id,
                    source_node_id=node_id,
                    updated_at=timestamp,
                )
                self._events.append_in_transaction(
                    connection,
                    V2EventInsert(
                        workflow_id=workflow_id,
                        execution_id=execution_id,
                        node_id=node_id,
                        asset_id=output_asset_id,
                        event_type="node_output_published",
                        created_at=timestamp,
                        payload={"asset_id": output_asset_id},
                    ),
                )
                self._events.append_in_transaction(
                    connection,
                    V2EventInsert(
                        workflow_id=workflow_id,
                        execution_id=execution_id,
                        node_id=node_id,
                        asset_id=output_asset_id,
                        event_type="node_ready",
                        created_at=timestamp,
                        payload={"asset_id": output_asset_id},
                    ),
                )
                self._events.append_in_transaction(
                    connection,
                    V2EventInsert(
                        workflow_id=workflow_id,
                        execution_id=execution_id,
                        node_id=node_id,
                        asset_id=output_asset_id,
                        event_type="runtime_snapshot_updated",
                        created_at=timestamp,
                        payload={
                            "refresh": ["workflow", "runtime", "assets"],
                        },
                    ),
                )
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_node(workflow_id, node_id)

    def set_editing_runtime_state(
        self,
        workflow_id: str,
        node_id: str,
        *,
        status: str,
        structured_content: dict[str, object],
        updated_at: datetime,
        event_type: str,
        export_id: str,
        output_asset_id: str | None = None,
        error: CanvasNodeErrorV2 | None = None,
    ) -> CanvasNodeV2:
        """Persist Editing operational state without an authoring revision."""

        timestamp = updated_at.isoformat()
        try:
            with self._database.engine.begin() as connection:
                current = (
                    connection.execute(
                        select(AgentCanvasNodeRow).where(
                            AgentCanvasNodeRow.workflow_id == workflow_id,
                            AgentCanvasNodeRow.node_id == node_id,
                            AgentCanvasNodeRow.node_type == "editing",
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if current is None:
                    raise _node_not_found_error()
                values: dict[str, object] = {
                    "status": status,
                    "structured_content_json": _json_dump(structured_content),
                    "error_json": error.model_dump_json() if error else None,
                    "updated_at": timestamp,
                }
                if output_asset_id is not None:
                    values["output_asset_id"] = output_asset_id
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            execution_id=export_id,
                            node_id=node_id,
                            asset_id=output_asset_id,
                            event_type="asset_published",
                            created_at=timestamp,
                            payload={
                                "asset_id": output_asset_id,
                                "source": "editing_export",
                            },
                        ),
                    )
                connection.execute(
                    update(AgentCanvasNodeRow)
                    .where(
                        AgentCanvasNodeRow.workflow_id == workflow_id,
                        AgentCanvasNodeRow.node_id == node_id,
                    )
                    .values(**values)
                )
                self._events.append_in_transaction(
                    connection,
                    V2EventInsert(
                        workflow_id=workflow_id,
                        execution_id=export_id,
                        node_id=node_id,
                        asset_id=output_asset_id,
                        event_type=event_type,
                        created_at=timestamp,
                        payload={
                            "export_id": export_id,
                            "output_asset_id": output_asset_id,
                        },
                    ),
                )
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_node(workflow_id, node_id)

    def delete_node(
        self,
        workflow_id: str,
        node_id: str,
        *,
        expected_revision: int,
    ) -> AgentCanvasWorkflowV2:
        """Delete authoring records for a node without deleting its assets."""

        now = _utc_now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    current_revision = _require_workflow_revision(
                        connection, workflow_id, expected_revision
                    )
                    _require_node(connection, workflow_id, node_id)
                    requirement_head = self._requirements.get_current_in_transaction(
                        connection,
                        workflow_id,
                    )
                    retained_directives = []
                    removed_directives = []
                    detached_directive_targets = []
                    requirement_changed = False
                    for directive in requirement_head.ledger.active_directives:
                        if directive.scope_kind != "node" or (
                            node_id not in directive.target_node_ids
                            and directive.source_node_id != node_id
                        ):
                            retained_directives.append(directive)
                            continue
                        requirement_changed = True
                        remaining_targets = tuple(
                            target_id
                            for target_id in directive.target_node_ids
                            if target_id != node_id
                        )
                        if remaining_targets and directive.source_node_id != node_id:
                            retained_directives.append(
                                directive.model_copy(update={"target_node_ids": remaining_targets})
                            )
                            detached_directive_targets.append(
                                {
                                    "directive_id": directive.directive_id,
                                    "removed_target_node_id": node_id,
                                }
                            )
                        else:
                            removed_directives.append(directive.model_dump(mode="json"))
                    node_row = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == workflow_id,
                                AgentCanvasNodeRow.node_id == node_id,
                            )
                        )
                        .mappings()
                        .one()
                    )
                    binding_rows = (
                        connection.execute(
                            select(AgentCanvasBindingRow).where(
                                AgentCanvasBindingRow.workflow_id == workflow_id,
                                (AgentCanvasBindingRow.source_node_id == node_id)
                                | (AgentCanvasBindingRow.target_node_id == node_id),
                            )
                        )
                        .mappings()
                        .all()
                    )
                    deleted_metadata = cast(
                        dict[str, JsonValue], json.loads(str(node_row["metadata_json"]))
                    )
                    text_updated_at = connection.scalar(
                        select(AgentCanvasDocumentRow.updated_at).where(
                            AgentCanvasDocumentRow.node_id == node_id
                        )
                    )
                    deleted_metadata["_deletion_snapshot"] = {
                        "deleted_at": now,
                        "text_updated_at": text_updated_at or str(node_row["created_at"]),
                        "prior_status": str(node_row["status"]),
                        "bindings": [
                            dict(row) | {"metadata_json": json.loads(str(row["metadata_json"]))}
                            for row in binding_rows
                        ],
                        "removed_directives": removed_directives,
                        "detached_directive_targets": detached_directive_targets,
                    }
                    connection.execute(
                        update(AgentCanvasNodeRow)
                        .where(AgentCanvasNodeRow.node_id == node_id)
                        .values(metadata_json=_json_dump(deleted_metadata))
                    )
                    connection.execute(
                        delete(AgentCanvasDocumentRow).where(
                            AgentCanvasDocumentRow.workflow_id == workflow_id,
                            AgentCanvasDocumentRow.node_id == node_id,
                        )
                    )
                    if requirement_changed:
                        requirement_revision = self._requirements.append_in_transaction(
                            connection,
                            workflow_id=workflow_id,
                            expected_revision_no=requirement_head.revision_no,
                            next_ledger=requirement_head.ledger.model_copy(
                                update={"active_directives": tuple(retained_directives)}
                            ),
                            source_kind="node_deletion",
                            source_node_id=node_id,
                            created_at=now,
                        )
                        update_requirement_compatibility_projection_in_transaction(
                            connection,
                            workflow_id,
                            requirement_revision.ledger,
                            now,
                            events=self._events,
                        )
                        self._events.append_in_transaction(
                            connection,
                            V2EventInsert(
                                workflow_id=workflow_id,
                                node_id=node_id,
                                event_type="requirement_ledger_updated",
                                created_at=now,
                                payload={
                                    "revision_id": requirement_revision.revision_id,
                                    "revision_no": requirement_revision.revision_no,
                                    "digest": requirement_revision.digest,
                                    "source_kind": "node_deletion",
                                    "source_node_id": node_id,
                                    "refresh": ["requirements"],
                                },
                            ),
                        )
                    removed_bindings = connection.execute(
                        delete(AgentCanvasBindingRow).where(
                            AgentCanvasBindingRow.workflow_id == workflow_id,
                            (
                                (AgentCanvasBindingRow.source_node_id == node_id)
                                | (AgentCanvasBindingRow.target_node_id == node_id)
                            ),
                        )
                    ).rowcount
                    node_row = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == workflow_id,
                                AgentCanvasNodeRow.node_id == node_id,
                            )
                        )
                        .mappings()
                        .one()
                    )
                    deleted_metadata = cast(
                        dict[str, JsonValue], json.loads(str(node_row["metadata_json"]))
                    )
                    deleted_metadata["_deleted_at"] = now
                    connection.execute(
                        update(AgentCanvasNodeRow)
                        .where(
                            AgentCanvasNodeRow.workflow_id == workflow_id,
                            AgentCanvasNodeRow.node_id == node_id,
                        )
                        .values(metadata_json=_json_dump(deleted_metadata), updated_at=now)
                    )
                    reconcile_editing_manifests(
                        connection,
                        workflow_id,
                        now,
                        removed=tuple(_binding_from_row(b) for b in binding_rows),
                        removed_assets={node_row["output_asset_id"]}
                        if node_row["output_asset_id"]
                        else set(),
                    )
                    active_execution_ids = tuple(
                        connection.execute(
                            select(AgentCanvasExecutionRow.execution_id)
                            .join(
                                AgentCanvasExecutionMemberRow,
                                AgentCanvasExecutionMemberRow.execution_id
                                == AgentCanvasExecutionRow.execution_id,
                            )
                            .where(
                                AgentCanvasExecutionRow.workflow_id == workflow_id,
                                AgentCanvasExecutionMemberRow.node_id == node_id,
                                AgentCanvasExecutionRow.status.not_in(
                                    ("completed", "partial_completed", "failed", "cancelled")
                                ),
                            )
                        ).scalars()
                    )
                    if active_execution_ids:
                        connection.execute(
                            update(AgentCanvasExecutionRow)
                            .where(AgentCanvasExecutionRow.execution_id.in_(active_execution_ids))
                            .values(cancel_requested=True, updated_at=now)
                        )
                        for execution_id in active_execution_ids:
                            cancel_tasks(
                                connection,
                                self._events,
                                execution_id=execution_id,
                                now=_parse_datetime(now),
                            )
                    _advance_workflow_revision(
                        connection,
                        workflow_id=workflow_id,
                        current_revision=current_revision,
                        updated_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            node_id=node_id,
                            event_type="canvas_node_deleted",
                            created_at=now,
                            payload={
                                "removed_binding_count": removed_bindings,
                                "revision": current_revision + 1,
                            },
                        ),
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_workflow(workflow_id)

    def restore_node(
        self,
        workflow_id: str,
        node_id: str,
        *,
        expected_revision: int,
        idempotency_key: str,
        request_fingerprint: str,
        project_workflow: Callable[[AgentCanvasWorkflowV2], AgentCanvasWorkflowV2] | None = None,
    ) -> CanvasNodeRestoreResponseV2:
        """Restore a deletion snapshot and its response in one authoring transaction."""

        operation = f"agent_canvas_node_restore:{workflow_id}:{node_id}"
        now = _utc_now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    replay = _load_idempotency(
                        connection,
                        operation=operation,
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                    )
                    if replay is not None:
                        connection.commit()
                        return CanvasNodeRestoreResponseV2.model_validate_json(replay)
                    current_revision = _require_workflow_revision(
                        connection, workflow_id, expected_revision
                    )
                    row = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == workflow_id,
                                AgentCanvasNodeRow.node_id == node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if row is None:
                        raise _node_not_found_error()
                    if not _row_is_deleted(row):
                        raise V2PersistenceError(
                            "node_not_deleted",
                            "Node is not deleted.",
                            stage="agent_canvas_workflow_repository",
                        )
                    current = _node_from_row(row)
                    metadata = dict(current.metadata)
                    snapshot = cast(dict[str, JsonValue], metadata.pop("_deletion_snapshot", {}))
                    metadata.pop("_deleted_at")
                    superseded = "codex_plan_item_key" in metadata and not connection.scalar(
                        select(AgentCanvasCodexPlanItemRow.item_key).where(
                            AgentCanvasCodexPlanItemRow.workflow_id == workflow_id,
                            AgentCanvasCodexPlanItemRow.node_id == node_id,
                        )
                    )
                    if superseded:
                        metadata.pop("codex_plan_item_key")
                        metadata.pop("codex_plan_purpose", None)
                    status = snapshot.get("prior_status", current.status)
                    if status == "working":
                        status = "ready" if current.output_asset_id else "draft"
                    node = current.model_copy(
                        update={
                            "metadata": metadata,
                            "status": status,
                            "revision": current.revision + 1,
                            "updated_at": _parse_datetime(now),
                        }
                    )
                    node = reconcile_node_prompt_revision(current, node)
                    connection.execute(
                        update(AgentCanvasNodeRow)
                        .where(AgentCanvasNodeRow.node_id == node_id)
                        .values(**_node_values(node))
                    )
                    restored_ids, skipped_ids = _restore_snapshot_bindings(
                        connection, node, snapshot, updated_at=now, superseded=superseded
                    )
                    self._restore_snapshot_directives(
                        connection, workflow_id, node_id, snapshot, now=now
                    )
                    _restore_node_document(
                        connection, node, now=str(snapshot.get("text_updated_at") or now)
                    )
                    # Undo must retain the queued owner's frozen authoring context. The
                    # worker still validates all restored bindings before preparing it.
                    prompt = node.prompt_preparation
                    owner = (
                        self._prompt_dispatch.get_for_node_operation_in_transaction(
                            connection, workflow_id, node_id, prompt.operation_id
                        )
                        if prompt.status == "queued" and prompt.operation_id
                        else None
                    )
                    if prompt.status not in {"ready", "failed", "superseded"} and not (
                        owner and owner.status in {"queued", "leased", "waiting_user"}
                    ):
                        bindings = _load_target_bindings(connection, workflow_id, node_id)
                        if node.prompt_preparation.status == "queued":
                            node = node.model_copy(
                                update={
                                    "prompt_preparation": node.prompt_preparation.model_copy(
                                        update={"operation_id": None}
                                    )
                                }
                            )
                            node = normalize_queued_node(node, bindings=bindings)
                            connection.execute(
                                update(AgentCanvasNodeRow)
                                .where(AgentCanvasNodeRow.node_id == node_id)
                                .values(
                                    prompt_preparation_json=node.prompt_preparation.model_dump_json()
                                )
                            )
                        self._prompt_dispatch.ensure_for_node_in_transaction(
                            connection, node, bindings=bindings, now=node.updated_at
                        )
                    _advance_workflow_revision(
                        connection,
                        workflow_id=workflow_id,
                        current_revision=current_revision,
                        updated_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            node_id=node_id,
                            event_type="canvas_node_restored",
                            created_at=now,
                            payload={
                                "revision": current_revision + 1,
                                "restored_binding_ids": list(restored_ids),
                                "skipped_binding_ids": list(skipped_ids),
                            },
                        ),
                    )
                    workflow = self.get_workflow(workflow_id, connection=connection)
                    if project_workflow is not None:
                        workflow = project_workflow(workflow)
                    result = CanvasNodeRestoreResponseV2(
                        workflow=workflow,
                        node=next(item for item in workflow.nodes if item.node_id == node_id),
                        restored_binding_ids=restored_ids,
                        skipped_binding_ids=skipped_ids,
                    )
                    _store_idempotency(
                        connection,
                        operation=operation,
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                        response_json=result.model_dump_json(),
                        created_at=now,
                    )
                    connection.commit()
                    return result
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error

    def _restore_snapshot_directives(
        self,
        connection: Connection,
        workflow_id: str,
        node_id: str,
        snapshot: dict[str, JsonValue],
        *,
        now: str,
    ) -> None:
        head = self._requirements.get_current_in_transaction(connection, workflow_id)
        directives = {item.directive_id: item for item in head.ledger.active_directives}
        for raw in cast(list[dict[str, JsonValue]], snapshot.get("removed_directives", [])):
            directive = RequirementDirectiveV1.model_validate(raw)
            directives.setdefault(directive.directive_id, directive)
        for detached in cast(list[dict[str, str]], snapshot.get("detached_directive_targets", [])):
            directive = directives.get(detached["directive_id"])
            target = detached["removed_target_node_id"]
            if directive is not None and target not in directive.target_node_ids:
                directives[directive.directive_id] = directive.model_copy(
                    update={"target_node_ids": (*directive.target_node_ids, target)}
                )
        restored = tuple(directives.values())
        if restored == head.ledger.active_directives:
            return
        revision = self._requirements.append_in_transaction(
            connection,
            workflow_id=workflow_id,
            expected_revision_no=head.revision_no,
            next_ledger=head.ledger.model_copy(update={"active_directives": restored}),
            source_kind="manual_edit",
            source_node_id=node_id,
            created_at=now,
        )
        update_requirement_compatibility_projection_in_transaction(
            connection, workflow_id, revision.ledger, now, events=self._events
        )
        self._events.append_in_transaction(
            connection,
            V2EventInsert(
                workflow_id=workflow_id,
                node_id=node_id,
                event_type="requirement_ledger_updated",
                created_at=now,
                payload={
                    "revision_id": revision.revision_id,
                    "revision_no": revision.revision_no,
                    "digest": revision.digest,
                    "source_kind": "manual_edit",
                    "source_node_id": node_id,
                    "refresh": ["requirements"],
                },
            ),
        )

    def add_binding(
        self,
        binding: CanvasBindingV2,
        *,
        expected_revision: int,
        user_authoring: bool = False,
    ) -> AgentCanvasWorkflowV2:
        """Insert one real binding and advance the workflow revision once."""

        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    self._add_binding_in_transaction(
                        connection,
                        binding,
                        expected_revision=expected_revision,
                        user_authoring=user_authoring,
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _conflict_error("canvas_binding_conflict") from error
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_workflow(binding.workflow_id)

    def _add_binding_in_transaction(
        self,
        connection: Connection,
        binding: CanvasBindingV2,
        *,
        expected_revision: int,
        user_authoring: bool,
    ) -> None:
        now = binding.created_at.isoformat()
        current_revision = _require_workflow_revision(
            connection, binding.workflow_id, expected_revision
        )
        _require_node(connection, binding.workflow_id, binding.target_node_id)
        if isinstance(binding.source, CanvasBindingSourceNodeV2):
            _require_node(
                connection,
                binding.workflow_id,
                binding.source.node_id,
            )
        else:
            require_asset_not_purged(connection, binding.source.asset_id)
        connection.execute(insert(AgentCanvasBindingRow).values(**_binding_values(binding)))
        _normalize_target_binding_order(
            connection,
            workflow_id=binding.workflow_id,
            target_node_id=binding.target_node_id,
            prioritized_binding_id=binding.binding_id,
            requested_order=binding.display_order,
        )
        reconcile_editing_manifests(
            connection,
            binding.workflow_id,
            now,
            target_node_id=binding.target_node_id,
            added=binding,
        )
        if user_authoring:
            _make_target_prompt_user_owned(
                connection,
                events=self._events,
                prompt_dispatch=self._prompt_dispatch,
                workflow_id=binding.workflow_id,
                target_node_id=binding.target_node_id,
                updated_at=now,
            )
        else:
            _invalidate_target_prompt_preparation(
                connection,
                events=self._events,
                prompt_dispatch=self._prompt_dispatch,
                workflow_id=binding.workflow_id,
                target_node_id=binding.target_node_id,
                updated_at=now,
            )
        _advance_workflow_revision(
            connection,
            workflow_id=binding.workflow_id,
            current_revision=current_revision,
            updated_at=now,
        )
        self._events.append_in_transaction(
            connection,
            V2EventInsert(
                workflow_id=binding.workflow_id,
                node_id=binding.target_node_id,
                event_type="binding_created",
                created_at=now,
                payload={
                    "binding_id": binding.binding_id,
                    "input_role": binding.input_role,
                    "revision": current_revision + 1,
                },
            ),
        )

    def restore_binding(
        self,
        workflow_id: str,
        binding_id: str,
        *,
        prepare_binding: Callable[[], CanvasBindingV2],
        expected_revision: int,
        idempotency_key: str,
        request_fingerprint: str,
        project_workflow: Callable[[AgentCanvasWorkflowV2], AgentCanvasWorkflowV2] | None = None,
    ) -> CanvasMutationResponseV2:
        """Validate and reconnect a client binding identity under the revision fence."""

        operation = f"agent_canvas_binding_restore:{workflow_id}"
        now = _utc_now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    replay = _load_idempotency(
                        connection,
                        operation=operation,
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                    )
                    if replay is not None:
                        connection.commit()
                        return CanvasMutationResponseV2.model_validate_json(replay)
                    _require_workflow_revision(connection, workflow_id, expected_revision)
                    existing = connection.execute(
                        select(AgentCanvasBindingRow.binding_id).where(
                            AgentCanvasBindingRow.binding_id == binding_id
                        )
                    ).scalar_one_or_none()
                    if existing is not None:
                        raise V2PersistenceError(
                            "binding_id_conflict",
                            "Binding ID already exists.",
                            stage="agent_canvas_workflow_repository",
                        )
                    binding = prepare_binding()
                    self._add_binding_in_transaction(
                        connection,
                        binding,
                        expected_revision=expected_revision,
                        user_authoring=True,
                    )
                    workflow = self.get_workflow(workflow_id, connection=connection)
                    if project_workflow is not None:
                        workflow = project_workflow(workflow)
                    result = CanvasMutationResponseV2(
                        workflow=workflow,
                        binding=next(
                            item for item in workflow.bindings if item.binding_id == binding_id
                        ),
                    )
                    _store_idempotency(
                        connection,
                        operation=operation,
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                        response_json=result.model_dump_json(),
                        created_at=now,
                    )
                    connection.commit()
                    return result
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _conflict_error("canvas_binding_conflict") from error
        except SQLAlchemyError as error:
            raise _unavailable_error() from error

    def remove_binding(
        self,
        workflow_id: str,
        binding_id: str,
        *,
        expected_revision: int,
        user_authoring: bool = False,
    ) -> AgentCanvasWorkflowV2:
        """Delete one binding without deleting either source."""

        now = _utc_now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    current_revision = _require_workflow_revision(
                        connection, workflow_id, expected_revision
                    )
                    existing = (
                        connection.execute(
                            select(AgentCanvasBindingRow).where(
                                AgentCanvasBindingRow.workflow_id == workflow_id,
                                AgentCanvasBindingRow.binding_id == binding_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if existing is None:
                        raise _binding_not_found_error()
                    binding = _binding_from_row(existing)
                    if user_authoring and _agent_is_writing_prompt(
                        connection,
                        workflow_id=workflow_id,
                        node_id=binding.target_node_id,
                    ):
                        # User rule (2026-10-20): a node's inputs cannot be
                        # disconnected while the Agent writes its prompt. The
                        # deletion is silently void and the workflow is unchanged.
                        connection.rollback()
                        return self.get_workflow(workflow_id)
                    deleted = connection.execute(
                        delete(AgentCanvasBindingRow).where(
                            AgentCanvasBindingRow.workflow_id == workflow_id,
                            AgentCanvasBindingRow.binding_id == binding_id,
                        )
                    )
                    if deleted.rowcount != 1:
                        raise _binding_not_found_error()
                    _normalize_target_binding_order(
                        connection,
                        workflow_id=workflow_id,
                        target_node_id=binding.target_node_id,
                    )
                    reconcile_editing_manifests(
                        connection,
                        workflow_id,
                        now,
                        target_node_id=binding.target_node_id,
                        removed=(binding,),
                    )
                    if user_authoring:
                        _make_target_prompt_user_owned(
                            connection,
                            events=self._events,
                            prompt_dispatch=self._prompt_dispatch,
                            workflow_id=workflow_id,
                            target_node_id=binding.target_node_id,
                            updated_at=now,
                        )
                    else:
                        _invalidate_target_prompt_preparation(
                            connection,
                            events=self._events,
                            prompt_dispatch=self._prompt_dispatch,
                            workflow_id=workflow_id,
                            target_node_id=binding.target_node_id,
                            updated_at=now,
                        )
                    _advance_workflow_revision(
                        connection,
                        workflow_id=workflow_id,
                        current_revision=current_revision,
                        updated_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            event_type="binding_removed",
                            created_at=now,
                            payload={
                                "binding_id": binding_id,
                                "revision": current_revision + 1,
                            },
                        ),
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_workflow(workflow_id)

    def add_connected_node(
        self,
        *,
        node: CanvasNodeV2,
        binding: CanvasBindingV2,
        expected_revision: int,
        idempotency_key: str,
        request_fingerprint: str,
    ) -> CanvasConnectedNodeCreateResponseV2:
        """Persist a new Draft node and its real binding as one semantic operation."""

        operation = f"agent_canvas_connected_node:{node.workflow_id}"
        incoming_bindings = (binding,) if binding.target_node_id == node.node_id else ()
        node = normalize_queued_node(node, bindings=incoming_bindings)
        now = node.updated_at.isoformat()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    replay = _load_idempotency(
                        connection,
                        operation=operation,
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                    )
                    if replay is not None:
                        connection.commit()
                        return CanvasConnectedNodeCreateResponseV2.model_validate_json(replay)
                    current_revision = _require_workflow_revision(
                        connection, node.workflow_id, expected_revision
                    )
                    connection.execute(insert(AgentCanvasNodeRow).values(**_node_values(node)))
                    connection.execute(
                        insert(AgentCanvasBindingRow).values(**_binding_values(binding))
                    )
                    self._prompt_dispatch.ensure_for_node_in_transaction(
                        connection,
                        node,
                        bindings=incoming_bindings,
                        now=node.updated_at,
                    )
                    binding_order = _normalize_target_binding_order(
                        connection,
                        workflow_id=node.workflow_id,
                        target_node_id=binding.target_node_id,
                        prioritized_binding_id=binding.binding_id,
                        requested_order=binding.display_order,
                    )
                    if binding.target_node_id != node.node_id:
                        _invalidate_target_prompt_preparation(
                            connection,
                            events=self._events,
                            prompt_dispatch=self._prompt_dispatch,
                            workflow_id=binding.workflow_id,
                            target_node_id=binding.target_node_id,
                            updated_at=now,
                        )
                    _advance_workflow_revision(
                        connection,
                        workflow_id=node.workflow_id,
                        current_revision=current_revision,
                        updated_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=node.workflow_id,
                            node_id=node.node_id,
                            event_type="canvas_node_created",
                            created_at=now,
                            payload={"node_type": node.node_type, "revision": current_revision + 1},
                        ),
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=node.workflow_id,
                            node_id=binding.target_node_id,
                            event_type="canvas_binding_created",
                            created_at=now,
                            payload={
                                "binding_id": binding.binding_id,
                                "input_role": binding.input_role,
                                "revision": current_revision + 1,
                            },
                        ),
                    )
                    revision_event = self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=node.workflow_id,
                            event_type="workflow_revision_created",
                            created_at=now,
                            payload={"revision": current_revision + 1},
                        ),
                    )
                    layout_revision = int(
                        connection.execute(
                            select(AgentCanvasWorkflowRow.layout_revision).where(
                                AgentCanvasWorkflowRow.workflow_id == node.workflow_id
                            )
                        ).scalar_one()
                    )
                    response = CanvasConnectedNodeCreateResponseV2(
                        workflow_id=node.workflow_id,
                        revision=current_revision + 1,
                        layout_revision=layout_revision,
                        node=node,
                        binding=binding.model_copy(update={"order": binding_order}),
                        events_cursor=revision_event.seq,
                    )
                    _store_idempotency(
                        connection,
                        operation=operation,
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                        response_json=response.model_dump_json(),
                        created_at=now,
                    )
                    connection.commit()
                    return response
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _conflict_error("canvas_binding_conflict") from error
        except SQLAlchemyError as error:
            raise _unavailable_error() from error

    def update_binding(
        self,
        *,
        binding: CanvasBindingV2,
        expected_revision: int,
        idempotency_key: str,
        request_fingerprint: str,
        user_authoring: bool = False,
    ) -> CanvasBindingMutationResponseV2:
        """Patch one binding and normalize its target inputs atomically."""

        operation = f"agent_canvas_binding_patch:{binding.workflow_id}"
        now = _utc_now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    replay = _load_idempotency(
                        connection,
                        operation=operation,
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                    )
                    if replay is not None:
                        connection.commit()
                        return CanvasBindingMutationResponseV2.model_validate_json(replay)
                    current_revision = _require_workflow_revision(
                        connection, binding.workflow_id, expected_revision
                    )
                    existing = (
                        connection.execute(
                            select(AgentCanvasBindingRow).where(
                                AgentCanvasBindingRow.workflow_id == binding.workflow_id,
                                AgentCanvasBindingRow.binding_id == binding.binding_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if existing is None:
                        raise _binding_not_found_error()
                    updated = connection.execute(
                        update(AgentCanvasBindingRow)
                        .where(
                            AgentCanvasBindingRow.workflow_id == binding.workflow_id,
                            AgentCanvasBindingRow.binding_id == binding.binding_id,
                        )
                        .values(
                            input_role=binding.input_role,
                            enabled=binding.enabled,
                            label=binding.label,
                            metadata_json=_json_dump(binding.metadata),
                            updated_at=binding.updated_at.isoformat(),
                        )
                    )
                    if updated.rowcount != 1:
                        raise _binding_not_found_error()
                    binding_order = _normalize_target_binding_order(
                        connection,
                        workflow_id=binding.workflow_id,
                        target_node_id=binding.target_node_id,
                        prioritized_binding_id=binding.binding_id,
                        requested_order=binding.display_order,
                    )
                    if user_authoring:
                        _make_target_prompt_user_owned(
                            connection,
                            events=self._events,
                            prompt_dispatch=self._prompt_dispatch,
                            workflow_id=binding.workflow_id,
                            target_node_id=binding.target_node_id,
                            updated_at=now,
                        )
                    else:
                        _invalidate_target_prompt_preparation(
                            connection,
                            events=self._events,
                            prompt_dispatch=self._prompt_dispatch,
                            workflow_id=binding.workflow_id,
                            target_node_id=binding.target_node_id,
                            updated_at=now,
                        )
                    _advance_workflow_revision(
                        connection,
                        workflow_id=binding.workflow_id,
                        current_revision=current_revision,
                        updated_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=binding.workflow_id,
                            node_id=binding.target_node_id,
                            event_type="canvas_binding_updated",
                            created_at=now,
                            payload={
                                "binding_id": binding.binding_id,
                                "revision": current_revision + 1,
                            },
                        ),
                    )
                    revision_event = self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=binding.workflow_id,
                            event_type="workflow_revision_created",
                            created_at=now,
                            payload={"revision": current_revision + 1},
                        ),
                    )
                    rows = (
                        connection.execute(
                            select(AgentCanvasBindingRow)
                            .where(
                                AgentCanvasBindingRow.workflow_id == binding.workflow_id,
                                AgentCanvasBindingRow.target_node_id == binding.target_node_id,
                            )
                            .order_by(AgentCanvasBindingRow.order_index.asc())
                        )
                        .mappings()
                        .all()
                    )
                    incoming = tuple(_binding_from_row(row) for row in rows)
                    updated_binding = next(
                        item for item in incoming if item.binding_id == binding.binding_id
                    )
                    response = CanvasBindingMutationResponseV2(
                        workflow_id=binding.workflow_id,
                        revision=current_revision + 1,
                        binding=updated_binding.model_copy(update={"order": binding_order}),
                        incoming_bindings=incoming,
                        events_cursor=revision_event.seq,
                    )
                    _store_idempotency(
                        connection,
                        operation=operation,
                        idempotency_key=idempotency_key,
                        request_fingerprint=request_fingerprint,
                        response_json=response.model_dump_json(),
                        created_at=now,
                    )
                    connection.commit()
                    return response
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error


class AgentCanvasDocumentRepository:
    """Own typed Text, Script, and Editing document records."""

    def __init__(self, database: V2Database) -> None:
        self._database = database

    def put(
        self,
        *,
        workflow_id: str,
        node_id: str,
        document_kind: str,
        content: dict[str, JsonValue],
        content_hash: str,
        node_revision: int,
    ) -> AgentCanvasDocumentRecordV2:
        now = _utc_now()
        try:
            with self._database.engine.begin() as connection:
                existing = connection.execute(
                    select(AgentCanvasDocumentRow.node_id).where(
                        AgentCanvasDocumentRow.node_id == node_id
                    )
                ).scalar_one_or_none()
                values = {
                    "workflow_id": workflow_id,
                    "document_kind": document_kind,
                    "content_json": _json_dump(content),
                    "content_hash": content_hash,
                    "node_revision": node_revision,
                    "updated_at": now,
                }
                if existing is None:
                    connection.execute(
                        insert(AgentCanvasDocumentRow).values(
                            node_id=node_id,
                            created_at=now,
                            **values,
                        )
                    )
                else:
                    connection.execute(
                        update(AgentCanvasDocumentRow)
                        .where(AgentCanvasDocumentRow.node_id == node_id)
                        .values(**values)
                    )
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get(node_id)

    def get(self, node_id: str) -> AgentCanvasDocumentRecordV2:
        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasDocumentRow).where(
                            AgentCanvasDocumentRow.node_id == node_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        if row is None:
            raise V2PersistenceError(
                "canvas_document_not_found",
                "Canvas document was not found.",
                stage="agent_canvas_document_repository",
            )
        return AgentCanvasDocumentRecordV2(
            workflow_id=str(row["workflow_id"]),
            node_id=str(row["node_id"]),
            document_kind=cast(str, row["document_kind"]),
            content=cast(dict[str, JsonValue], json.loads(str(row["content_json"]))),
            content_hash=str(row["content_hash"]),
            node_revision=int(row["node_revision"]),
            created_at=str(row["created_at"]),
            updated_at=str(row["updated_at"]),
        )

    def put_prompt_context_snapshot(
        self,
        *,
        workflow_id: str,
        target_node_id: str,
        inputs: tuple[ResolvedTextInputSnapshotV2, ...],
        turn_id: str | None = None,
        role: str | None = None,
        operation: str | None = None,
        target_asset_ids: tuple[str, ...] = (),
        binding_ids: tuple[str, ...] = (),
        creative_direction_snapshot_id: str | None = None,
        skill_refs: tuple[dict[str, str], ...] = (),
        memory_digest: str | None = None,
        upstream_summary_digest: str | None = None,
        requirement_revision_id: str | None = None,
        requirement_revision_no: int | None = None,
        requirement_digest: str | None = None,
        requirement_projection_digest: str | None = None,
        byte_estimate: int = 0,
        token_estimate: int = 0,
        content_digest: str | None = None,
    ) -> AgentCanvasPromptContextSnapshotV2:
        snapshot_id = f"snapshot_{uuid4().hex}"
        now = _utc_now()
        try:
            with self._database.engine.begin() as connection:
                _require_node(connection, workflow_id, target_node_id)
                connection.execute(
                    insert(AgentCanvasPromptContextSnapshotRow).values(
                        snapshot_id=snapshot_id,
                        workflow_id=workflow_id,
                        target_node_id=target_node_id,
                        inputs_json=_json_dump([item.model_dump(mode="json") for item in inputs]),
                        turn_id=turn_id,
                        role=role,
                        operation=operation,
                        target_asset_ids_json=_json_dump(target_asset_ids),
                        binding_ids_json=_json_dump(binding_ids),
                        creative_direction_snapshot_id=creative_direction_snapshot_id,
                        skill_refs_json=_json_dump(skill_refs),
                        memory_digest=memory_digest,
                        upstream_summary_digest=upstream_summary_digest,
                        requirement_revision_id=requirement_revision_id,
                        requirement_revision_no=requirement_revision_no,
                        requirement_digest=requirement_digest,
                        requirement_projection_digest=requirement_projection_digest,
                        byte_estimate=byte_estimate,
                        token_estimate=token_estimate,
                        content_digest=content_digest,
                        created_at=now,
                    )
                )
                connection.execute(
                    update(AgentCanvasNodeRow)
                    .where(
                        AgentCanvasNodeRow.workflow_id == workflow_id,
                        AgentCanvasNodeRow.node_id == target_node_id,
                    )
                    .values(prompt_context_snapshot_id=snapshot_id)
                )
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return AgentCanvasPromptContextSnapshotV2(
            snapshot_id=snapshot_id,
            workflow_id=workflow_id,
            target_node_id=target_node_id,
            inputs=inputs,
            turn_id=turn_id,
            role=role,
            operation=operation,
            target_asset_ids=target_asset_ids,
            binding_ids=binding_ids,
            creative_direction_snapshot_id=creative_direction_snapshot_id,
            skill_refs=skill_refs,
            memory_digest=memory_digest,
            upstream_summary_digest=upstream_summary_digest,
            requirement_revision_id=requirement_revision_id,
            requirement_revision_no=requirement_revision_no,
            requirement_digest=requirement_digest,
            requirement_projection_digest=requirement_projection_digest,
            byte_estimate=byte_estimate,
            token_estimate=token_estimate,
            content_digest=content_digest,
            created_at=now,
        )

    def get_prompt_context_snapshot(self, snapshot_id: str) -> AgentCanvasPromptContextSnapshotV2:
        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasPromptContextSnapshotRow).where(
                            AgentCanvasPromptContextSnapshotRow.snapshot_id == snapshot_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        if row is None:
            raise V2PersistenceError(
                "prompt_context_snapshot_not_found",
                "Prompt context snapshot was not found.",
                stage="agent_canvas_document_repository",
            )
        raw_inputs = cast(list[dict[str, JsonValue]], json.loads(str(row["inputs_json"])))
        return AgentCanvasPromptContextSnapshotV2(
            snapshot_id=str(row["snapshot_id"]),
            workflow_id=str(row["workflow_id"]),
            target_node_id=str(row["target_node_id"]),
            inputs=tuple(ResolvedTextInputSnapshotV2.model_validate(item) for item in raw_inputs),
            turn_id=cast(str | None, row["turn_id"]),
            role=cast(str | None, row["role"]),
            operation=cast(str | None, row["operation"]),
            target_asset_ids=tuple(json.loads(str(row["target_asset_ids_json"]))),
            binding_ids=tuple(json.loads(str(row["binding_ids_json"]))),
            creative_direction_snapshot_id=cast(
                str | None,
                row["creative_direction_snapshot_id"],
            ),
            skill_refs=tuple(json.loads(str(row["skill_refs_json"]))),
            memory_digest=cast(str | None, row["memory_digest"]),
            upstream_summary_digest=cast(str | None, row["upstream_summary_digest"]),
            requirement_revision_id=cast(str | None, row["requirement_revision_id"]),
            requirement_revision_no=(
                int(row["requirement_revision_no"])
                if row["requirement_revision_no"] is not None
                else None
            ),
            requirement_digest=cast(str | None, row["requirement_digest"]),
            requirement_projection_digest=cast(
                str | None,
                row["requirement_projection_digest"],
            ),
            byte_estimate=int(row["byte_estimate"]),
            token_estimate=int(row["token_estimate"]),
            content_digest=cast(str | None, row["content_digest"]),
            created_at=str(row["created_at"]),
        )

    def find_prompt_context_snapshot(
        self,
        *,
        workflow_id: str,
        target_node_id: str,
        operation: str,
    ) -> AgentCanvasPromptContextSnapshotV2 | None:
        try:
            with self._database.engine.connect() as connection:
                snapshot_id = connection.execute(
                    select(AgentCanvasPromptContextSnapshotRow.snapshot_id)
                    .where(
                        AgentCanvasPromptContextSnapshotRow.workflow_id == workflow_id,
                        AgentCanvasPromptContextSnapshotRow.target_node_id == target_node_id,
                        AgentCanvasPromptContextSnapshotRow.operation == operation,
                    )
                    .order_by(AgentCanvasPromptContextSnapshotRow.created_at.asc())
                    .limit(1)
                ).scalar_one_or_none()
        except SQLAlchemyError as error:
            raise _unavailable_error() from error
        return self.get_prompt_context_snapshot(str(snapshot_id)) if snapshot_id else None


def _load_idempotency(
    connection: Connection,
    *,
    operation: str,
    idempotency_key: str,
    request_fingerprint: str,
) -> str | None:
    row = (
        connection.execute(
            select(
                AgentCanvasIdempotencyRow.request_fingerprint,
                AgentCanvasIdempotencyRow.response_json,
            ).where(
                AgentCanvasIdempotencyRow.operation == operation,
                AgentCanvasIdempotencyRow.idempotency_key == idempotency_key,
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        return None
    if str(row["request_fingerprint"]) != request_fingerprint:
        raise _idempotency_conflict_error()
    return str(row["response_json"])


def _store_idempotency(
    connection: Connection,
    *,
    operation: str,
    idempotency_key: str,
    request_fingerprint: str,
    response_json: str,
    created_at: str,
) -> None:
    connection.execute(
        insert(AgentCanvasIdempotencyRow).values(
            record_id=f"idem_{uuid4().hex}",
            operation=operation,
            idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint,
            response_json=response_json,
            created_at=created_at,
        )
    )


def _require_workflow_revision(
    connection: Connection,
    workflow_id: str,
    expected_revision: int,
) -> int:
    revision = connection.execute(
        select(AgentCanvasWorkflowRow.revision).where(
            AgentCanvasWorkflowRow.workflow_id == workflow_id
        )
    ).scalar_one_or_none()
    if revision is None:
        raise _workflow_not_found_error()
    current = int(revision)
    if current != expected_revision:
        raise V2PersistenceError(
            "workflow_revision_conflict",
            "Workflow revision does not match the current revision.",
            stage="agent_canvas_workflow_repository",
        )
    return current


def _require_workflow_revision_at_least(
    connection: Connection,
    workflow_id: str,
    expected_revision: int,
) -> int:
    revision = connection.execute(
        select(AgentCanvasWorkflowRow.revision).where(
            AgentCanvasWorkflowRow.workflow_id == workflow_id
        )
    ).scalar_one_or_none()
    if revision is None:
        raise _workflow_not_found_error()
    current = int(revision)
    if current < expected_revision:
        raise _prompt_preparation_conflict()
    return current


def _advance_workflow_revision(
    connection: Connection,
    *,
    workflow_id: str,
    current_revision: int,
    updated_at: str,
) -> None:
    connection.execute(
        update(AgentCanvasWorkflowRow)
        .where(
            AgentCanvasWorkflowRow.workflow_id == workflow_id,
            AgentCanvasWorkflowRow.revision == current_revision,
        )
        .values(revision=current_revision + 1, updated_at=updated_at)
    )


def _require_node(connection: Connection, workflow_id: str, node_id: str) -> None:
    row = (
        connection.execute(
            select(AgentCanvasNodeRow).where(
                AgentCanvasNodeRow.workflow_id == workflow_id,
                AgentCanvasNodeRow.node_id == node_id,
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None or _row_is_deleted(row):
        raise _node_not_found_error()


def _row_is_deleted(row: RowMapping) -> bool:
    metadata = json.loads(str(row["metadata_json"]))
    return isinstance(metadata, dict) and isinstance(metadata.get("_deleted_at"), str)


def _restore_snapshot_bindings(
    connection: Connection,
    node: CanvasNodeV2,
    snapshot: dict[str, JsonValue],
    *,
    updated_at: str,
    superseded: bool,
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    restored: list[CanvasBindingV2] = []
    skipped: list[str] = []
    for saved in cast(list[dict[str, object]], snapshot.get("bindings", [])):
        values = {**saved, "metadata_json": _json_dump(saved["metadata_json"])}
        endpoint_ids = [saved["target_node_id"]]
        if saved["source_kind"] == "node_output":
            endpoint_ids.append(saved["source_node_id"])
        live_ids = {
            row["node_id"]
            for row in connection.execute(
                select(AgentCanvasNodeRow.node_id, AgentCanvasNodeRow.metadata_json).where(
                    AgentCanvasNodeRow.workflow_id == saved["workflow_id"],
                    AgentCanvasNodeRow.node_id.in_(endpoint_ids),
                )
            ).mappings()
            if not _row_is_deleted(row)
        }
        duplicate = connection.execute(
            select(AgentCanvasBindingRow.binding_id)
            .where(
                (AgentCanvasBindingRow.binding_id == saved["binding_id"])
                | (
                    (AgentCanvasBindingRow.workflow_id == saved["workflow_id"])
                    & (AgentCanvasBindingRow.source_kind == saved["source_kind"])
                    & (AgentCanvasBindingRow.source_node_id == saved["source_node_id"])
                    & (AgentCanvasBindingRow.source_asset_id == saved["source_asset_id"])
                    & (
                        AgentCanvasBindingRow.source_asset_version_id
                        == saved["source_asset_version_id"]
                    )
                    & (AgentCanvasBindingRow.target_node_id == saved["target_node_id"])
                    & (AgentCanvasBindingRow.input_role == saved["input_role"])
                )
            )
            .limit(1)
        ).scalar_one_or_none()
        if not set(endpoint_ids).issubset(live_ids) or duplicate is not None:
            skipped.append(str(saved["binding_id"]))
            continue
        binding = _binding_from_row(values)
        if superseded and saved["source_node_id"] == node.node_id:
            editor = (
                connection.execute(
                    select(AgentCanvasNodeRow).where(
                        AgentCanvasNodeRow.node_id == binding.target_node_id,
                        AgentCanvasNodeRow.node_type == "editing",
                    )
                )
                .mappings()
                .one_or_none()
            )
            if editor:
                before = _node_from_row(editor)
                bindings = _load_target_bindings(
                    connection, node.workflow_id, binding.target_node_id
                )
                candidate = reconcile_editor(connection, before, (*bindings, binding))
                if not _slot_is_free(before, candidate, audio=node.node_type == "audio"):
                    skipped.append(binding.binding_id)
                    continue
        connection.execute(insert(AgentCanvasBindingRow).values(**values))
        restored.append(binding)
    for target_id in dict.fromkeys(binding.target_node_id for binding in restored):
        # The original input order may have gaps. Renumbering it on an exact
        # Undo would invalidate the queued prompt's frozen reference order.
        if target_id == node.node_id and node.prompt_preparation.status == "queued" and not skipped:
            continue
        _normalize_target_binding_order(
            connection, workflow_id=restored[0].workflow_id, target_node_id=target_id
        )
    reconcile_editing_manifests(
        connection,
        node.workflow_id,
        updated_at,
        restored_asset=node.output_asset_id,
        only_if_free=superseded,
    )
    return tuple(binding.binding_id for binding in restored), tuple(skipped)


def _restore_node_document(connection: Connection, node: CanvasNodeV2, *, now: str) -> None:
    if node.node_type not in {"text", "script"} or not node.structured_content:
        return
    put_document(
        connection,
        node.workflow_id,
        node.node_id,
        node.node_type,
        node.structured_content,
        node.revision,
        now,
    )


def _slot_is_free(before: CanvasNodeV2, candidate: CanvasNodeV2, *, audio: bool = False) -> bool:
    """A superseded node can fill a gap but cannot move an active cut."""
    original = EditingNodeContentV2.model_validate(before.structured_content).manifest
    restored = EditingNodeContentV2.model_validate(candidate.structured_content).manifest
    if original.bgm and (audio or original.bgm != restored.bgm):
        return False
    if any(e not in restored.video_entries for e in original.video_entries):
        return False
    hidden = before.metadata.get("_detached_editing_inputs", {})
    for _, raw in hidden.get("videos", ()):
        for entry in restored.video_entries:
            if (entry.binding_id or entry.asset_id) == (
                raw.get("binding_id") or raw.get("asset_id")
            ):
                if raw.get("timeline_start_seconds") != entry.timeline_start_seconds:
                    return False
    return True


def _editing_media(
    connection: Connection,
    editor: CanvasNodeV2,
    bindings: tuple[CanvasBindingV2, ...],
    previous: tuple[str, str] | None,
    restored_asset: str | None,
):
    """Read the same visible takes used by the renderer, under the mutation's lock."""
    bound = {
        b.binding_id: b.source.source_node_id
        for b in bindings
        if b.target_node_id == editor.node_id and b.source.kind == "node_output"
    }
    nodes = (
        connection.execute(
            select(AgentCanvasNodeRow).where(
                AgentCanvasNodeRow.workflow_id == editor.workflow_id,
                AgentCanvasNodeRow.node_id.in_(set(bound.values())),
            )
        )
        .mappings()
        .all()
    )
    assets = {row["node_id"]: row["output_asset_id"] for row in nodes}
    pins = node_output_versions(connection, nodes)
    manifest = EditingNodeContentV2.model_validate(editor.structured_content).manifest
    entries = list(manifest.video_entries)
    if manifest.bgm:
        entries.append(manifest.bgm)
    direct = {entry.asset_id for entry in entries if entry.asset_id}
    detached = editor.metadata.get("_detached_editing_inputs", {})
    direct.update(raw["asset_id"] for _, raw in detached.get("videos", ()) if raw.get("asset_id"))
    if restored_asset:
        direct.add(restored_asset)
    version = AssetVersionRow
    ids = set(pins.values())
    if previous:
        ids.add(previous[1])
    lengths = {}
    durations = {}
    prior = {}
    for row in connection.execute(
        select(version.asset_id, version.version_id, version.duration_seconds)
        .where(
            version.status == "ready", version.version_id.in_(ids) | version.asset_id.in_(direct)
        )
        .order_by(version.version_no.desc())
    ):
        if row.duration_seconds:
            lengths[row.version_id] = row.duration_seconds
            if row.asset_id in direct:
                durations.setdefault(("asset", row.asset_id), row.duration_seconds)
                if previous and row.version_id == previous[1]:
                    prior["asset", row.asset_id] = row.duration_seconds
    for binding_id, source_id in bound.items():
        key = ("binding", binding_id)
        if duration := lengths.get(pins.get(source_id)):
            durations[key] = duration
        if previous and source_id == previous[0] and previous[1] in lengths:
            prior[key] = lengths[previous[1]]
    return assets, durations, prior


def reconcile_editor(
    connection: Connection,
    node: CanvasNodeV2,
    bindings: tuple[CanvasBindingV2, ...],
    *,
    removed: tuple[CanvasBindingV2, ...] = (),
    added: CanvasBindingV2 | None = None,
    previous: tuple[str, str] | None = None,
    removed_assets: set[str] | None = None,
    restored_asset: str | None = None,
) -> CanvasNodeV2:
    assets, durations, prior = _editing_media(
        connection, node, bindings + removed, previous, restored_asset
    )
    return reconcile_editing_sources(
        node,
        bindings,
        added=added,
        removed=removed,
        source_assets=assets,
        source_durations=durations,
        previous_durations=prior,
        removed_assets=removed_assets or (),
        restored_asset=restored_asset,
    )


def reconcile_editing_manifests(
    connection: Connection,
    workflow_id: str,
    updated_at: str,
    *,
    target_node_id: str | None = None,
    added: CanvasBindingV2 | None = None,
    removed: tuple[CanvasBindingV2, ...] = (),
    previous: tuple[str, str] | None = None,
    removed_assets: set[str] | None = None,
    restored_asset: str | None = None,
    only_if_free: bool = False,
) -> None:
    """Keep editor changes in the graph mutation's write transaction."""
    query = select(AgentCanvasNodeRow).where(
        AgentCanvasNodeRow.workflow_id == workflow_id,
        AgentCanvasNodeRow.node_type == "editing",
    )
    if target_node_id:
        query = query.where(AgentCanvasNodeRow.node_id == target_node_id)
    editors = connection.execute(query).mappings().all()
    if not editors:
        return
    if removed_assets:
        # A direct reference can still have another live source on this canvas.
        removed_assets = removed_assets.difference(
            connection.scalars(
                select(AgentCanvasNodeRow.output_asset_id).where(
                    AgentCanvasNodeRow.workflow_id == workflow_id,
                    AgentCanvasNodeRow.output_asset_id.in_(removed_assets),
                    func.json_extract(AgentCanvasNodeRow.metadata_json, "$._deleted_at").is_(None),
                )
            )
        )
    # Undo can restore a direct asset's owner before restoring the editor itself.
    for row in editors:
        node = _node_from_row(row)
        bindings = _load_target_bindings(connection, workflow_id, node.node_id)
        updated = reconcile_editor(
            connection,
            node,
            bindings,
            added=added,
            removed=removed,
            previous=previous,
            removed_assets=removed_assets,
            restored_asset=restored_asset,
        )
        if updated is node or (only_if_free and not _slot_is_free(node, updated)):
            continue
        connection.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == node.node_id)
            .values(
                structured_content_json=_json_dump(updated.structured_content),
                metadata_json=_json_dump(updated.metadata),
                revision=updated.revision,
                updated_at=updated_at,
            )
        )


def _node_values(node: CanvasNodeV2) -> dict[str, object]:
    metadata = dict(node.metadata)
    if node.prompt_presentation is not None:
        metadata["editable_prompt_projection"] = node.prompt_presentation.model_dump(mode="json")
    else:
        metadata.pop("editable_prompt_projection", None)
    return {
        "node_id": node.node_id,
        "workflow_id": node.workflow_id,
        "node_type": node.node_type,
        "creative_role": node.creative_role,
        "role_contract_version": node.role_contract_version,
        "title": node.title,
        "status": node.status,
        "execution_mode": node.execution_mode,
        "summary_prompt": node.summary_prompt,
        "generation_prompt": node.generation_prompt,
        "structured_content_json": _json_dump(node.structured_content),
        "model_selection_mode": node.model_selection_mode,
        "model_ref": node.model_ref,
        "parameters_json": _json_dump(node.parameters),
        "metadata_json": _json_dump(metadata),
        "parameter_provenance_json": _json_dump(
            {
                field: provenance.model_dump(mode="json")
                for field, provenance in node.parameter_provenance.items()
            }
        ),
        "prompt_context_snapshot_id": node.prompt_context_snapshot_id,
        "output_asset_id": node.output_asset_id,
        "position_x": node.position.x,
        "position_y": node.position.y,
        "revision": node.revision,
        "error_json": node.error.model_dump_json() if node.error is not None else None,
        "prompt_preparation_json": node.prompt_preparation.model_dump_json(),
        "created_at": node.created_at.isoformat(),
        "updated_at": node.updated_at.isoformat(),
    }


def _prompt_input_changed(current: CanvasNodeV2, requested: CanvasNodeV2) -> bool:
    """Detect a new preparation input snapshot without comparing volatile fields."""

    return creative_node_inputs_changed(current, requested)


def _has_managed_prompt_preparation(node: CanvasNodeV2) -> bool:
    """Return whether a node's prompt is owned by the preparation authority."""

    return has_managed_prompt_preparation(node)


def _queued_preparation_for_revision(
    preparation: NodePromptPreparationV1,
    updated_at: datetime,
) -> NodePromptPreparationV1:
    return NodePromptPreparationV1(
        status="queued",
        operation_id=None,
        attempt_no=0,
        context_snapshot_id=None,
        occurrence_id=preparation.occurrence_id,
        character_phase=preparation.character_phase,
        role_variant=preparation.role_variant,
        prompt_digest=None,
        error=None,
        updated_at=updated_at,
    )


def _invalidate_target_prompt_preparation(
    connection: Connection,
    *,
    events: EventRepository,
    prompt_dispatch: AgentCanvasPromptPreparationDispatchRepository | None = None,
    workflow_id: str,
    target_node_id: str,
    updated_at: str,
    expected_operation_id: str | None = None,
    supersession_reason: str = "dependency_or_binding_revision_changed",
    regeneration: Literal["automatic", "user_requested"] = "automatic",
) -> CanvasNodeV2 | None:
    row = (
        connection.execute(
            select(AgentCanvasNodeRow).where(
                AgentCanvasNodeRow.workflow_id == workflow_id,
                AgentCanvasNodeRow.node_id == target_node_id,
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise _node_not_found_error()
    node = _node_from_row(row)
    if (
        expected_operation_id is not None
        and node.prompt_preparation.operation_id != expected_operation_id
    ):
        raise _prompt_preparation_conflict()
    if node.execution_mode == "source_only":
        if node.prompt_preparation.status == "not_applicable":
            return None
        if node.prompt_preparation.status == "ready" and not _has_managed_prompt_preparation(node):
            return None
        raise V2PersistenceError(
            "prompt_preparation_dispatch_invalid",
            "Source-only Nodes cannot carry a managed prompt-preparation state.",
            stage="agent_canvas_workflow_repository",
        )
    if not _has_managed_prompt_preparation(node):
        # Generic manual Nodes own their editable prompt directly.  A Binding
        # mutation must not create internal preparation work for an ownerless
        # prompt, including the blank waiting-user projection.
        return None
    if node.status not in {"draft", "failed", "ready", "working"}:
        return None
    if node.prompt_preparation.status == "not_applicable":
        return None
    prompt_failed_node = (
        node.status == "failed"
        and node.error is not None
        and node.error.code.startswith("node_prompt_")
    )
    if (
        regeneration == "automatic"
        and node.prompt_preparation.status == "ready"
        and not prompt_failed_node
    ):
        # User rule (2026-10-19): a READY text prompt is never re-authored,
        # superseded, or cleared by an automatic trigger (upstream media,
        # binding or dependency changes, recovery). Reference evidence is
        # refreshed in place by the prompt-preparation service when it is
        # next checked; the prompt, status, and outputs stay untouched. A Node
        # that failed because its own prompt became unusable still recovers.
        return None
    bindings = _load_target_bindings(connection, workflow_id, target_node_id)
    frozen_context: dict[str, object] = {}
    frozen_context_digest: str | None = None
    has_frozen_context = False
    if prompt_dispatch is not None and node.prompt_preparation.operation_id:
        dispatch_rows = (
            connection.execute(
                select(
                    AgentCanvasPromptPreparationOutboxRow.context_json,
                    AgentCanvasPromptPreparationOutboxRow.context_digest,
                ).where(
                    AgentCanvasPromptPreparationOutboxRow.workflow_id == workflow_id,
                    AgentCanvasPromptPreparationOutboxRow.node_id == target_node_id,
                    AgentCanvasPromptPreparationOutboxRow.operation_id
                    == node.prompt_preparation.operation_id,
                )
            )
            .mappings()
            .all()
        )
        if len(dispatch_rows) != 1:
            raise V2PersistenceError(
                "prompt_preparation_dispatch_missing"
                if not dispatch_rows
                else "prompt_preparation_dispatch_ambiguous",
                "Current prompt-preparation invalidation has no unique dispatch owner.",
                stage="agent_canvas_workflow_repository",
            )
        dispatch_row = dispatch_rows[0]
        persisted_digest = dispatch_row["context_digest"]
        persisted_context = _parse_json_object(dispatch_row["context_json"])
        if persisted_digest:
            try:
                _, computed_digest = detached_context_payload(persisted_context)
            except (TypeError, ValueError) as error:
                raise V2PersistenceError(
                    "prompt_preparation_context_invalid",
                    "Persisted prompt-preparation context is invalid.",
                    stage="agent_canvas_workflow_repository",
                ) from error
            if computed_digest != persisted_digest:
                raise V2PersistenceError(
                    "prompt_preparation_context_invalid",
                    "Persisted prompt-preparation context digest does not match its payload.",
                    stage="agent_canvas_workflow_repository",
                )
            frozen_context = persisted_context
            frozen_context_digest = str(persisted_digest)
            has_frozen_context = True
    # Invalidation creates a new immutable operation identity.  Keep the
    # occurrence and role metadata, but discard all evidence/digests derived
    # from the previous input snapshot.
    prepared_projection = (
        isinstance(node.generation_prompt, str)
        and isinstance(node.metadata.get("prompt_digest"), str)
        and node.metadata.get("prompt_digest")
        == sha256(node.generation_prompt.encode("utf-8")).hexdigest()
    )
    preserve_storyboard_text = (
        prepared_projection
        and has_frozen_context
        and node.creative_role in {"storyboard_sequence", "storyboard_video"}
        and node.metadata.get("prepared_authoring_context_digest") == frozen_context_digest
        and node.prompt_presentation is not None
        and node.prompt_presentation.brief_digest is not None
        and node.prompt_presentation.source in {"agent_authored", "deterministic_projection"}
        and node.prompt_presentation.text == node.generation_prompt
    )
    preserve_derivative_text = (
        node.creative_role == "product"
        and node.structured_content.get("asset_kind") == "multi_view"
    ) or (
        node.creative_role == "scene"
        and (
            node.structured_content.get("scene_asset_kind") == "multi_view"
            or node.parameters.get("scene_asset_kind") == "multi_view"
        )
    )
    preserve_editor_text = (
        preserve_storyboard_text or node.creative_role == "character" or preserve_derivative_text
    )
    legacy_character_proof = (
        retain_legacy_character_proof(node, frozen_context_digest) if prepared_projection else {}
    )
    clear_creative_content = prepared_projection and not preserve_editor_text
    preserved_presentation = (
        node.prompt_presentation.model_copy(update={"revision": node.revision + 1})
        if preserve_editor_text and node.prompt_presentation is not None
        else node.prompt_presentation
    )
    queued = NodePromptPreparationV1(
        status="queued",
        operation_id=None,
        attempt_no=0,
        context_snapshot_id=None,
        occurrence_id=node.prompt_preparation.occurrence_id,
        character_phase=node.prompt_preparation.character_phase,
        role_variant=node.prompt_preparation.role_variant,
        prompt_digest=None,
        error=None,
        updated_at=updated_at,
    )
    preserved_discriminator: dict[str, object] = {}
    if node.creative_role == "character":
        character_asset_kind = node.structured_content.get("character_asset_kind")
        if isinstance(character_asset_kind, str) and character_asset_kind:
            preserved_discriminator["character_asset_kind"] = character_asset_kind
    elif node.creative_role == "product":
        asset_kind = node.structured_content.get("asset_kind")
        if isinstance(asset_kind, str) and asset_kind:
            preserved_discriminator["asset_kind"] = asset_kind
    elif node.creative_role == "scene":
        scene_asset_kind = node.structured_content.get("scene_asset_kind") or node.parameters.get(
            "scene_asset_kind"
        )
        if isinstance(scene_asset_kind, str) and scene_asset_kind:
            preserved_discriminator["scene_asset_kind"] = scene_asset_kind
    queued_node = node.model_copy(
        update={
            "revision": node.revision + 1,
            "status": "draft",
            "error": None,
            "output_asset_id": (
                None if node.status in {"failed", "ready"} else node.output_asset_id
            ),
            "generation_prompt": None if clear_creative_content else node.generation_prompt,
            "prompt_presentation": preserved_presentation,
            "structured_content": (
                preserved_discriminator if clear_creative_content else node.structured_content
            ),
            "prompt_context_snapshot_id": None,
            "metadata": {
                **legacy_character_proof,
                **{
                    key: value
                    for key, value in node.metadata.items()
                    if not key.startswith("prompt_") and key != "prepared_reference_snapshots"
                },
                **(
                    {"editable_prompt_projection": preserved_presentation.model_dump(mode="json")}
                    if preserve_editor_text and preserved_presentation is not None
                    else {}
                ),
            },
            "prompt_preparation": queued,
            "updated_at": _parse_datetime(updated_at),
        }
    )
    queued_node = reconcile_node_prompt_revision(node, queued_node, intent="invalidate")
    queued_node = normalize_queued_node(
        queued_node,
        bindings=bindings,
        context_digest=frozen_context_digest if has_frozen_context else None,
    )
    values: dict[str, object | None] = {
        "prompt_preparation_json": queued_node.prompt_preparation.model_dump_json(),
        "prompt_context_snapshot_id": None,
        "generation_prompt": queued_node.generation_prompt,
        "structured_content_json": _json_dump(queued_node.structured_content),
        "metadata_json": _json_dump(queued_node.metadata),
        "revision": queued_node.revision,
        "updated_at": updated_at,
    }
    if node.status in {"failed", "ready"}:
        values.update(
            status="draft",
            error_json=None,
            output_asset_id=None,
        )
    updated = connection.execute(
        update(AgentCanvasNodeRow)
        .where(
            AgentCanvasNodeRow.workflow_id == workflow_id,
            AgentCanvasNodeRow.node_id == target_node_id,
            AgentCanvasNodeRow.revision == node.revision,
        )
        .values(**values)
    )
    if updated.rowcount != 1:
        raise _prompt_preparation_conflict()
    safe_payload = {
        "node_revision": queued_node.revision,
        "creative_role": node.creative_role,
        "previous_operation_id": node.prompt_preparation.operation_id,
        "previous_prompt_digest": node.prompt_preparation.prompt_digest,
    }
    events.append_in_transaction(
        connection,
        V2EventInsert(
            workflow_id=workflow_id,
            node_id=target_node_id,
            event_type="node_prompt_preparation_superseded",
            created_at=updated_at,
            payload=safe_payload,
        ),
    )
    events.append_in_transaction(
        connection,
        V2EventInsert(
            workflow_id=workflow_id,
            node_id=target_node_id,
            event_type="node_prompt_preparation_queued",
            created_at=updated_at,
            payload={
                "node_revision": queued_node.revision,
                "creative_role": node.creative_role,
                "operation_id": queued_node.prompt_preparation.operation_id,
            },
        ),
    )
    if prompt_dispatch is not None:
        prompt_dispatch.supersede_and_enqueue_in_transaction(
            connection,
            node=queued_node,
            bindings=bindings,
            context=frozen_context if has_frozen_context else None,
            reason=supersession_reason,
            now=_parse_datetime(updated_at),
        )
    return queued_node


def _agent_is_writing_prompt(
    connection: Connection,
    *,
    workflow_id: str,
    node_id: str,
) -> bool:
    row = (
        connection.execute(
            select(AgentCanvasNodeRow).where(
                AgentCanvasNodeRow.workflow_id == workflow_id,
                AgentCanvasNodeRow.node_id == node_id,
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None or _row_is_deleted(row):
        return False
    node = _node_from_row(row)
    return (
        node.execution_mode != "source_only"
        and _has_managed_prompt_preparation(node)
        and node.prompt_preparation.status in {"queued", "working"}
        and executor_in_transaction(connection, workflow_id, node_id) == "provider"
    )


def _make_target_prompt_user_owned(
    connection: Connection,
    *,
    events: EventRepository,
    prompt_dispatch: AgentCanvasPromptPreparationDispatchRepository,
    workflow_id: str,
    target_node_id: str,
    updated_at: str,
) -> CanvasNodeV2 | None:
    """Make a managed visible prompt direct-ready after explicit Binding authoring."""

    row = (
        connection.execute(
            select(AgentCanvasNodeRow).where(
                AgentCanvasNodeRow.workflow_id == workflow_id,
                AgentCanvasNodeRow.node_id == target_node_id,
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise _node_not_found_error()
    node = _node_from_row(row)
    if node.execution_mode == "source_only" or not _has_managed_prompt_preparation(node):
        return None
    prompt = node.generation_prompt.strip() if node.generation_prompt else ""
    if not prompt:
        # The Agent has not written this prompt yet, so there is nothing for the
        # user to own: re-prepare it from the edited references instead of
        # leaving an ownerless prompt that no one will ever write.
        return _invalidate_target_prompt_preparation(
            connection,
            events=events,
            prompt_dispatch=prompt_dispatch,
            workflow_id=workflow_id,
            target_node_id=target_node_id,
            updated_at=updated_at,
            supersession_reason="explicit_binding_authoring",
            regeneration="user_requested",
        )
    timestamp = _parse_datetime(updated_at)
    if prompt:
        preparation = NodePromptPreparationV1(
            status="ready",
            operation_id=None,
            attempt_no=0,
            context_snapshot_id=None,
            prompt_digest=sha256(prompt.encode("utf-8")).hexdigest(),
            error=None,
            updated_at=timestamp,
        )
        prior = node.prompt_presentation
        presentation = EditablePromptProjectionV1(
            text=prompt,
            locale=prior.locale if prior is not None else "und",
            source="user_edited",
            revision=node.revision + 1,
            brief_digest=prior.brief_digest if prior is not None else None,
            prompt_digest=f"sha256:{sha256(prompt.encode('utf-8')).hexdigest()}",
        )
    else:
        preparation = NodePromptPreparationV1.waiting_user(updated_at=timestamp)
        presentation = None
    metadata = {
        key: value
        for key, value in node.metadata.items()
        if not key.startswith("prompt_")
        and key not in {"prepared_reference_snapshots", "editable_prompt_projection"}
    }
    if presentation is not None:
        metadata["editable_prompt_projection"] = presentation.model_dump(mode="json")
    successor = reconcile_node_prompt_revision(
        node,
        node.model_copy(
            update={
                "revision": node.revision + 1,
                "generation_prompt": prompt or None,
                "prompt_presentation": presentation,
                "metadata": metadata,
            }
        ),
        intent="author",
    )
    metadata = successor.metadata
    values = {
        "generation_prompt": prompt or None,
        "prompt_preparation_json": preparation.model_dump_json(),
        "prompt_context_snapshot_id": None,
        "metadata_json": _json_dump(metadata),
        "revision": node.revision + 1,
        "updated_at": updated_at,
    }
    changed = connection.execute(
        update(AgentCanvasNodeRow)
        .where(
            AgentCanvasNodeRow.workflow_id == workflow_id,
            AgentCanvasNodeRow.node_id == target_node_id,
            AgentCanvasNodeRow.revision == node.revision,
        )
        .values(**values)
    )
    if changed.rowcount != 1:
        raise _prompt_preparation_conflict()
    prompt_dispatch.supersede_for_user_authoring_in_transaction(
        connection,
        workflow_id=workflow_id,
        node_id=target_node_id,
        reason="explicit_binding_authoring",
        now=timestamp,
    )
    return node.model_copy(
        update={
            "generation_prompt": prompt or None,
            "prompt_presentation": presentation,
            "metadata": metadata,
            "prompt_preparation": preparation,
            "prompt_context_snapshot_id": None,
            "revision": node.revision + 1,
            "updated_at": timestamp,
        }
    )


def _invalidate_prompt_preparations_for_source(
    connection: Connection,
    *,
    events: EventRepository,
    prompt_dispatch: AgentCanvasPromptPreparationDispatchRepository | None = None,
    workflow_id: str,
    source_node_id: str,
    updated_at: str,
    frozen_execution_id: str | None = None,
) -> None:
    target_node_ids = tuple(
        connection.scalars(
            select(AgentCanvasBindingRow.target_node_id)
            .where(
                AgentCanvasBindingRow.workflow_id == workflow_id,
                AgentCanvasBindingRow.source_kind == "node_output",
                AgentCanvasBindingRow.source_node_id == source_node_id,
                AgentCanvasBindingRow.enabled.is_(True),
            )
            .distinct()
        )
    )
    frozen_target_node_ids = (
        set(
            connection.scalars(
                select(AgentCanvasExecutionMemberRow.node_id).where(
                    AgentCanvasExecutionMemberRow.execution_id == frozen_execution_id,
                    AgentCanvasExecutionMemberRow.node_id.in_(target_node_ids),
                    AgentCanvasExecutionMemberRow.run_intent_snapshot_id.is_not(None),
                )
            )
        )
        if frozen_execution_id is not None and target_node_ids
        else set()
    )
    for target_node_id in target_node_ids:
        if target_node_id in frozen_target_node_ids:
            continue
        _invalidate_target_prompt_preparation(
            connection,
            events=events,
            prompt_dispatch=prompt_dispatch,
            workflow_id=workflow_id,
            target_node_id=target_node_id,
            updated_at=updated_at,
        )


def invalidate_prompt_preparations_for_source_in_transaction(
    connection: Connection,
    *,
    events: EventRepository,
    prompt_dispatch: AgentCanvasPromptPreparationDispatchRepository | None = None,
    workflow_id: str,
    source_node_id: str,
    updated_at: str,
    frozen_execution_id: str | None = None,
) -> None:
    """Invalidate all enabled Node-output dependents in a caller transaction."""

    _invalidate_prompt_preparations_for_source(
        connection,
        events=events,
        prompt_dispatch=prompt_dispatch,
        workflow_id=workflow_id,
        source_node_id=source_node_id,
        updated_at=updated_at,
        frozen_execution_id=frozen_execution_id,
    )


def _load_target_bindings(
    connection: Connection,
    workflow_id: str,
    target_node_id: str,
) -> tuple[CanvasBindingV2, ...]:
    rows = (
        connection.execute(
            select(AgentCanvasBindingRow)
            .where(
                AgentCanvasBindingRow.workflow_id == workflow_id,
                AgentCanvasBindingRow.target_node_id == target_node_id,
            )
            .order_by(
                AgentCanvasBindingRow.order_index.asc(),
                AgentCanvasBindingRow.binding_id.asc(),
            )
        )
        .mappings()
        .all()
    )
    return tuple(_binding_from_row(row) for row in rows)


def _parse_datetime(value: str) -> datetime:
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _node_from_row(
    row: RowMapping,
    *,
    model_summary: CanvasModelSummaryV2 | None = None,
    output_asset_version_id: str | None = None,
    latest_attempt: CanvasNodeLatestAttemptV2 | None = None,
) -> CanvasNodeV2:
    error_json = row["error_json"]
    metadata = cast(dict[str, JsonValue], json.loads(str(row["metadata_json"])))
    prompt_presentation = _prompt_presentation_from_metadata(metadata)
    return CanvasNodeV2(
        node_id=str(row["node_id"]),
        workflow_id=str(row["workflow_id"]),
        node_type=cast(str, row["node_type"]),
        creative_role=cast(str, row["creative_role"]),
        role_contract_version=cast(str, row["role_contract_version"]),
        title=str(row["title"]),
        status=cast(str, row["status"]),
        execution_mode=cast(str, row["execution_mode"]),
        summary_prompt=cast(str | None, row["summary_prompt"]),
        generation_prompt=cast(str | None, row["generation_prompt"]),
        structured_content=cast(
            dict[str, JsonValue], json.loads(str(row["structured_content_json"]))
        ),
        model_selection_mode=cast(str, row["model_selection_mode"]),
        model_ref=cast(str | None, row["model_ref"]),
        model_summary=model_summary,
        parameters=cast(dict[str, JsonValue], json.loads(str(row["parameters_json"]))),
        metadata=metadata,
        prompt_presentation=prompt_presentation,
        parameter_provenance=_parameter_provenance_from_row(row),
        prompt_context_snapshot_id=cast(str | None, row["prompt_context_snapshot_id"]),
        output_asset_id=cast(str | None, row["output_asset_id"]),
        output_asset_version_id=output_asset_version_id,
        latest_attempt=latest_attempt,
        position=CanvasPositionV2(
            x=float(row["position_x"]),
            y=float(row["position_y"]),
        ),
        revision=int(row["revision"]),
        error=(
            CanvasNodeErrorV2.model_validate_json(str(error_json))
            if error_json is not None
            else None
        ),
        prompt_preparation=NodePromptPreparationV1.model_validate_json(
            str(row["prompt_preparation_json"])
        ),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _prompt_presentation_from_metadata(
    metadata: dict[str, JsonValue],
) -> EditablePromptProjectionV1 | None:
    value = metadata.get("editable_prompt_projection")
    if not isinstance(value, dict):
        return None
    try:
        return EditablePromptProjectionV1.model_validate(value)
    except ValueError as error:
        raise _unavailable_error() from error


def _parameter_provenance_from_row(
    row: RowMapping,
) -> dict[str, CanvasParameterProvenanceV2]:
    parameters = cast(dict[str, JsonValue], json.loads(str(row["parameters_json"])))
    raw = json.loads(str(row["parameter_provenance_json"]))
    if raw:
        return {
            field: CanvasParameterProvenanceV2.model_validate(provenance)
            for field, provenance in raw.items()
        }
    return {
        field: CanvasParameterProvenanceV2(
            origin="manual",
            requested_value=value,
            effective_value=value,
        )
        for field, value in parameters.items()
        if isinstance(value, (str, int, float, bool))
    }


def _prompt_preparation_replays(current: CanvasNodeV2, requested: CanvasNodeV2) -> bool:
    return (
        current.revision == requested.revision
        and current.prompt_preparation == requested.prompt_preparation
        and current.generation_prompt == requested.generation_prompt
        and same_json(current.structured_content, requested.structured_content)
        and same_json(current.parameters, requested.parameters)
        and current.prompt_context_snapshot_id == requested.prompt_context_snapshot_id
    )


def _load_model_summaries(
    database: V2Database,
    node_rows: tuple[RowMapping, ...] | list[RowMapping],
    connection: Connection,
) -> dict[str, CanvasModelSummaryV2]:
    refs = {str(row["model_ref"]) for row in node_rows if row["model_ref"] is not None}
    if not refs:
        return {}
    repository = ProviderModelRepository(database)
    records = {record.model_ref: record for record in repository.list_models(connection=connection)}
    return {
        model_ref: CanvasModelSummaryV2(
            model_ref=record.model_ref,
            provider_id=record.provider_id,
            display_name=record.display_name,
            capability=cast("str", record.capability),
            availability=cast("str", record.availability),
            unavailable_reason=record.unavailable_reason,
            catalog_revision=record.catalog_revision,
        )
        for model_ref, record in records.items()
        if model_ref in refs
    }


def node_output_versions(
    connection: Connection, node_rows: tuple[RowMapping, ...] | list[RowMapping]
) -> dict[str, str]:
    nodes = {row["node_id"]: row for row in node_rows if row["output_asset_id"]}
    if not nodes:
        return {}

    # An uploaded provider file can be ready before its member's result is committed.
    # Preserve the most recent successful commit for each node's actual output asset.
    commit = AgentCanvasExecutionResultCommitRow
    version = AssetVersionRow
    committed: dict[str, tuple[str, int | None]] = {}
    for row in connection.execute(
        select(commit.node_id, commit.asset_id, commit.version_id, version.version_no)
        .outerjoin(version, version.version_id == commit.version_id)
        .where(
            commit.node_id.in_(nodes),
            commit.outcome == "succeeded",
            commit.version_id.is_not(None),
        )
        .order_by(commit.committed_at.desc())
    ):
        if nodes[row.node_id]["output_asset_id"] == row.asset_id:
            committed.setdefault(row.node_id, (row.version_id, row.version_no))

    # A restore has no execution commit. A successful Codex attempt can also
    # publish a new version while the original member retains its receipt.
    task = AgentCanvasCodexTaskRow
    ready = connection.execute(
        select(
            version.asset_id,
            version.version_id,
            version.version_no,
            version.source_node_id,
            version.created_at,
            func.json_extract(version.metadata_json, "$.restored_from_version_id").label(
                "restored"
            ),
            task.node_id.label("submitted_by"),
        )
        .outerjoin(task, (task.version_id == version.version_id) & (task.status == "succeeded"))
        .where(
            version.asset_id.in_({row["output_asset_id"] for row in nodes.values()}),
            version.status == "ready",
        )
        .order_by(version.version_no.desc(), version.version_id.desc())
    )
    available = {}
    published: dict[tuple[str, str], tuple[str, int]] = {}
    for row in ready:
        available.setdefault(row.asset_id, []).append(row)
        owner = row.source_node_id if row.restored else row.submitted_by
        if owner:
            published.setdefault((owner, row.asset_id), (row.version_id, row.version_no))

    outputs = {}
    for node_id, node in nodes.items():
        asset_id = node["output_asset_id"]
        if node_id in committed:
            current, number = committed[node_id]
            newer = published.get((node_id, asset_id))
            if newer and number is not None and newer[1] > number:
                current = newer[0]
        else:
            metadata = json.loads(node["metadata_json"])
            pin = metadata.get("source_version_id") or metadata.get("initial_version_id")
            newer = published.get((node_id, asset_id))
            if isinstance(pin, str) and pin:
                current = newer[0] if newer else pin
            else:
                # Legacy imports selected the latest version at creation. Only
                # this node's own later publications can replace that selection.
                current = next(
                    (
                        row.version_id
                        for row in available.get(asset_id, ())
                        if row.source_node_id == node_id or row.created_at <= node["created_at"]
                    ),
                    None,
                )
        if current:
            outputs[node_id] = current
    return outputs


def _load_node_runtime_projections(
    connection: Connection,
    node_rows: tuple[RowMapping, ...] | list[RowMapping],
) -> tuple[dict[str, str], dict[str, CanvasNodeLatestAttemptV2]]:
    node_ids = tuple(str(row["node_id"]) for row in node_rows)
    if not node_ids:
        return {}, {}
    output_versions = node_output_versions(connection, node_rows)
    latest_attempts: dict[str, CanvasNodeLatestAttemptV2] = {}
    attempt_rows = connection.execute(
        select(
            AgentCanvasExecutionMemberRow.node_id,
            AgentCanvasExecutionMemberRow.execution_id,
            AgentCanvasExecutionMemberRow.member_id,
            AgentCanvasExecutionMemberRow.run_intent_snapshot_id,
            AgentCanvasExecutionMemberRow.state,
            AgentCanvasExecutionMemberRow.error_json,
            AgentCanvasExecutionMemberRow.updated_at.label("member_updated_at"),
            AgentCanvasExecutionRow.created_at.label("execution_created_at"),
        )
        .join(
            AgentCanvasExecutionRow,
            AgentCanvasExecutionRow.execution_id == AgentCanvasExecutionMemberRow.execution_id,
        )
        .where(AgentCanvasExecutionMemberRow.node_id.in_(node_ids))
        .order_by(
            AgentCanvasExecutionMemberRow.updated_at.desc(),
            AgentCanvasExecutionRow.created_at.desc(),
            AgentCanvasExecutionMemberRow.member_id.desc(),
        )
    ).mappings()
    for attempt in attempt_rows:
        node_id = str(attempt["node_id"])
        if node_id in latest_attempts:
            continue
        error_json = attempt["error_json"]
        latest_attempts[node_id] = CanvasNodeLatestAttemptV2(
            execution_id=str(attempt["execution_id"]),
            member_id=str(attempt["member_id"]),
            run_intent_snapshot_id=cast(str | None, attempt["run_intent_snapshot_id"]),
            status=cast(str, attempt["state"]),
            created_at=str(attempt["execution_created_at"]),
            updated_at=str(attempt["member_updated_at"]),
            error=(
                CanvasNodeErrorV2.model_validate_json(str(error_json))
                if error_json is not None
                else None
            ),
        )
    return output_versions, latest_attempts


def _binding_values(binding: CanvasBindingV2) -> dict[str, object]:
    return {
        "binding_id": binding.binding_id,
        "workflow_id": binding.workflow_id,
        "source_kind": binding.source.kind,
        "source_node_id": (
            binding.source.node_id
            if isinstance(binding.source, CanvasBindingSourceNodeV2)
            else None
        ),
        "source_asset_id": (
            binding.source.asset_id
            if isinstance(binding.source, CanvasBindingSourceImageAssetV2)
            else None
        ),
        "source_asset_version_id": (
            binding.source.source_asset_version_id
            if isinstance(binding.source, CanvasBindingSourceImageAssetV2)
            else None
        ),
        "target_node_id": binding.target_node_id,
        "input_role": binding.input_role,
        "enabled": binding.enabled,
        "order_index": binding.order,
        "label": binding.label,
        "metadata_json": _json_dump(binding.metadata),
        "created_at": binding.created_at.isoformat(),
        "updated_at": binding.updated_at.isoformat(),
    }


def _normalize_target_binding_order(
    connection: Connection,
    *,
    workflow_id: str,
    target_node_id: str,
    prioritized_binding_id: str | None = None,
    requested_order: int | None = None,
) -> int:
    rows = (
        connection.execute(
            select(AgentCanvasBindingRow)
            .where(
                AgentCanvasBindingRow.workflow_id == workflow_id,
                AgentCanvasBindingRow.target_node_id == target_node_id,
            )
            .order_by(
                AgentCanvasBindingRow.order_index.asc(),
                AgentCanvasBindingRow.created_at.asc(),
                AgentCanvasBindingRow.binding_id.asc(),
            )
        )
        .mappings()
        .all()
    )
    ordered = list(rows)
    requested_position = 0
    if prioritized_binding_id is not None:
        selected = next(
            (row for row in ordered if str(row["binding_id"]) == prioritized_binding_id),
            None,
        )
        if selected is None:
            raise _binding_not_found_error()
        ordered.remove(selected)
        requested_position = min(
            requested_order if requested_order is not None else len(ordered),
            len(ordered),
        )
        ordered.insert(requested_position, selected)
    for display_order, row in enumerate(ordered):
        connection.execute(
            update(AgentCanvasBindingRow)
            .where(AgentCanvasBindingRow.binding_id == str(row["binding_id"]))
            .values(order_index=display_order)
        )
    return requested_position


def _binding_from_row(row: Mapping[str, object]) -> CanvasBindingV2:
    source = (
        CanvasBindingSourceNodeV2(source_node_id=str(row["source_node_id"]))
        if row["source_kind"] == "node_output"
        else CanvasBindingSourceImageAssetV2(
            source_asset_id=str(row["source_asset_id"]),
            source_asset_version_id=(
                str(row["source_asset_version_id"])
                if row.get("source_asset_version_id") is not None
                else None
            ),
        )
    )
    return CanvasBindingV2(
        binding_id=str(row["binding_id"]),
        workflow_id=str(row["workflow_id"]),
        source=source,
        target_node_id=str(row["target_node_id"]),
        input_role=cast(str, row["input_role"]),
        enabled=bool(row["enabled"]),
        order=int(row["order_index"]),
        label=cast(str | None, row["label"]),
        metadata=cast(dict[str, JsonValue], json.loads(str(row["metadata_json"]))),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _json_dump(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _unavailable_error() -> V2PersistenceError:
    return V2PersistenceError(
        "agent_canvas_persistence_unavailable",
        "Agent Canvas persistence is unavailable.",
        stage="agent_canvas_repository",
    )


def _workflow_not_found_error() -> V2PersistenceError:
    return V2PersistenceError(
        "workflow_not_found",
        "Workflow was not found.",
        stage="agent_canvas_workflow_repository",
    )


def _context_digest(context: Mapping[str, object]) -> str:
    _payload, digest = detached_context_payload(context)
    return digest


def _node_not_found_error() -> V2PersistenceError:
    return V2PersistenceError(
        "node_not_found",
        "Canvas node was not found.",
        stage="agent_canvas_workflow_repository",
    )


def _prompt_preparation_conflict() -> V2PersistenceError:
    return V2PersistenceError(
        "prompt_preparation_revision_conflict",
        "Node prompt preparation changed before this operation committed.",
        stage="prompt_preparation",
    )


def _binding_not_found_error() -> V2PersistenceError:
    return V2PersistenceError(
        "binding_not_found",
        "Canvas binding was not found.",
        stage="agent_canvas_workflow_repository",
    )


def _invalid_binding_batch_error() -> V2PersistenceError:
    return V2PersistenceError(
        "binding_batch_invalid",
        "Copied bindings must target the new node in the same workflow.",
        stage="agent_canvas_workflow_repository",
    )


def _invalid_idempotency_error() -> V2PersistenceError:
    return V2PersistenceError(
        "idempotency_key_invalid",
        "Idempotency key is invalid.",
        stage="agent_canvas_workflow_repository",
    )


def _idempotency_conflict_error() -> V2PersistenceError:
    return V2PersistenceError(
        "idempotency_conflict",
        "Idempotency key was reused with different input.",
        stage="agent_canvas_workflow_repository",
    )


def _conflict_error(code: str) -> V2PersistenceError:
    return V2PersistenceError(
        code,
        "Agent Canvas persistence conflict.",
        stage="agent_canvas_workflow_repository",
    )


def _parameter_authoring_changed_error() -> V2PersistenceError:
    return V2PersistenceError(
        "node_parameter_compilation_failed",
        "Video parameter compilation lost an authoring revision race.",
        stage="parameter_compilation",
        details={"reason": "authoring_revision_changed", "retryable": True},
    )
