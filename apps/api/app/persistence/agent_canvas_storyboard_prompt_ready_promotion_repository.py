"""Atomic persistence for Storyboard prompt-ready runnable authority."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from datetime import datetime, timezone
from hashlib import sha256
import json

from sqlalchemy import insert, select, update
from sqlalchemy.engine import Connection
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.persistence.agent_canvas_auto_run_repository import (
    AgentCanvasAutomaticRunRepository,
)
from app.persistence.agent_canvas_guided_interaction_repository import (
    guidance_awaiting_from_row,
)
from app.schemas.agent_canvas_guided_interactions import awaiting_blocks_authoring
from app.persistence.agent_canvas_node_revision_write import node_revision_values
from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasAutomaticRunCommandRow,
    AgentCanvasBindingRow,
    AgentCanvasChatTurnRow,
    AgentCanvasExecutionSettingsRow,
    AgentCanvasExecutionMemberRow,
    AgentCanvasExecutionRow,
    AgentCanvasGuidanceAwaitingRow,
    AgentCanvasGuidanceSessionRow,
    AgentCanvasMaterializationCommitRow,
    AgentCanvasNodeRow,
    AgentCanvasWorkflowRow,
    AgentWorkingDocumentRow,
    WorkflowEventRow,
)
from app.schemas.agent_canvas_guided_checkpoint import (
    GuidedCheckpointOriginV1,
    guided_checkpoint_id,
)
from app.schemas.agent_canvas_materialization_commit import MaterializationOutcomeV1
from app.services.agent_canvas_production_journey import parse_production_journey
from app.schemas.agent_canvas_prompt_preparation import NodePromptPreparationV1
from app.schemas.agent_canvas_role_prompt_preparation import (
    EditablePromptProjectionV1,
    is_user_edited_prompt,
)
from app.schemas.agent_canvas_storyboard_prompt_ready_promotion import (
    StoryboardPromptPreparationPairV1,
    StoryboardPromptReadyPromotionCommandV1,
    StoryboardPromptReadyPromotionResultV1,
)
from app.schemas.v2_persistence import V2EventInsert


FaultInjector = Callable[[str], None]


class StoryboardPromptReadyPromotionRepository:
    """Validate and publish one exact Storyboard runnable checkpoint."""

    def __init__(
        self,
        database: V2Database,
        events: EventRepository,
        *,
        fault_injector: FaultInjector | None = None,
    ) -> None:
        if events.database is not database:
            raise ValueError("Storyboard promotion and events must share one database.")
        self._database = database
        self._events = events
        self._automatic_runs = AgentCanvasAutomaticRunRepository(database, events)
        self._fault_injector = fault_injector

    def promoted_stage_revision(self, workflow_id: str, materialization_id: str) -> int | None:
        """Recover checkpoint identity without writing onto a user-edited Node."""

        with self._database.engine.connect() as connection:
            payload = connection.execute(
                select(WorkflowEventRow.payload_json).where(
                    WorkflowEventRow.workflow_id == workflow_id,
                    WorkflowEventRow.event_type == "storyboard_prompt_ready_promoted",
                    WorkflowEventRow.transition_key.startswith(
                        f"storyboard-prompt-ready:{materialization_id}:", autoescape=True
                    ),
                )
            ).scalar_one_or_none()
        return json.loads(payload).get("stage_revision") if payload is not None else None

    def promote(
        self,
        command: StoryboardPromptReadyPromotionCommandV1,
    ) -> StoryboardPromptReadyPromotionResultV1:
        now = datetime.now(timezone.utc)
        checkpoint_id = guided_checkpoint_id(
            command.workflow_id,
            command.session_id,
            stage_revision=command.expected_stage_revision,
        )
        action_id = (
            f"storyboard-prompt-ready:{command.materialization_id}:"
            f"{command.expected_stage_revision}"
        )
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    materialization = self._materialization(connection, command)
                    session = self._session(connection, command)
                    self._validate_materialization_outcome(materialization, command)
                    existing = self._replay_result(
                        connection,
                        command=command,
                        session=session,
                        checkpoint_id=checkpoint_id,
                        action_id=action_id,
                    )
                    if existing is not None:
                        connection.rollback()
                        return existing

                    workflow_revision = connection.execute(
                        select(AgentCanvasWorkflowRow.revision).where(
                            AgentCanvasWorkflowRow.workflow_id == command.workflow_id
                        )
                    ).scalar_one_or_none()
                    if workflow_revision != command.expected_workflow_revision:
                        raise _stale("workflow_revision")
                    if int(session["revision"]) != command.expected_session_revision:
                        raise _stale("session_revision")
                    journey = parse_production_journey(str(session["journey_state_json"]))
                    if (
                        journey.stage != "storyboard_grids"
                        or journey.stage_status != "working"
                        or journey.stage_revision != command.expected_stage_revision
                        or journey.active_action is not None
                    ):
                        raise _stale("journey_stage")
                    waits = connection.execute(
                        select(AgentCanvasGuidanceAwaitingRow).where(
                            AgentCanvasGuidanceAwaitingRow.workflow_id == command.workflow_id
                        )
                    ).mappings()
                    if any(
                        awaiting_blocks_authoring(
                            guidance_awaiting_from_row(row),
                            stage=journey.stage,
                            stage_revision=journey.stage_revision,
                        )
                        for row in waits
                    ):
                        raise _stale("guidance_awaiting")

                    planned_node_ids = self._validate_production_plan(connection, command)
                    node_rows = self._validate_nodes(connection, command)
                    execution_node_rows = self._validate_execution_nodes(
                        connection, command, planned_node_ids
                    )
                    self._validate_execution_mode(connection, command)

                    origin = GuidedCheckpointOriginV1(
                        checkpoint_id=checkpoint_id,
                        guidance_session_id=command.session_id,
                        stage_revision=command.expected_stage_revision,
                    )
                    timestamp = now.isoformat()
                    for pair, row in zip(command.preparations, node_rows, strict=True):
                        if _has_user_edited_prompt(row):
                            continue
                        metadata = json.loads(str(row["metadata_json"]))
                        metadata["guided_checkpoint"] = origin.model_dump(mode="json")
                        metadata["guided_review_node_revision"] = pair.expected_node_revision + 1
                        updated = connection.execute(
                            update(AgentCanvasNodeRow)
                            .where(
                                AgentCanvasNodeRow.workflow_id == command.workflow_id,
                                AgentCanvasNodeRow.node_id == pair.node_id,
                                AgentCanvasNodeRow.revision == pair.expected_node_revision,
                            )
                            .values(
                                **node_revision_values(
                                    row,
                                    {
                                        "metadata_json": _dump(metadata),
                                        "revision": pair.expected_node_revision + 1,
                                        "updated_at": timestamp,
                                    },
                                    intent="review",
                                )
                            )
                        )
                        if updated.rowcount != 1:
                            raise _stale("node_revision")
                    self._fault("node")

                    manual_wait_node_ids = (
                        [
                            item.node_id
                            for item, row in zip(
                                command.execution_preparations, execution_node_rows, strict=True
                            )
                            if str(row["status"]) not in {"ready", "failed"}
                        ]
                        if command.execution_mode == "manual"
                        else []
                    )
                    next_journey = (
                        journey.model_copy(update={"stage_status": "waiting_user"})
                        if manual_wait_node_ids
                        else journey
                    )
                    next_session_revision = command.expected_session_revision + 1
                    session_updated = connection.execute(
                        update(AgentCanvasGuidanceSessionRow)
                        .where(
                            AgentCanvasGuidanceSessionRow.session_id == command.session_id,
                            AgentCanvasGuidanceSessionRow.revision
                            == command.expected_session_revision,
                        )
                        .values(
                            journey_state_json=next_journey.model_dump_json(),
                            revision=next_session_revision,
                            updated_at=timestamp,
                        )
                    )
                    if session_updated.rowcount != 1:
                        raise _stale("session_revision")
                    self._fault("guidance")

                    awaiting_id: str | None = None
                    automatic_ids: tuple[str, ...] = ()
                    if manual_wait_node_ids:
                        awaiting_id = f"awaiting:{checkpoint_id}"
                        connection.execute(
                            insert(AgentCanvasGuidanceAwaitingRow).values(
                                awaiting_id=awaiting_id,
                                workflow_id=command.workflow_id,
                                session_id=command.session_id,
                                checkpoint_id=checkpoint_id,
                                kind="manual_node_run",
                                requires_user_action=True,
                                resume_policy="node_terminal",
                                interaction_id=None,
                                node_ids_json=_dump(manual_wait_node_ids),
                                stage="storyboard_grids",
                                stage_revision=command.expected_stage_revision,
                                created_at=timestamp,
                            )
                        )
                    elif command.execution_mode == "automatic":
                        requested_node_ids = self._requested_node_ids(
                            connection, command.workflow_id
                        )
                        automatic_ids = tuple(
                            self._automatic_runs.enqueue_in_transaction(
                                connection,
                                workflow_id=command.workflow_id,
                                source_action_id=action_id,
                                node_id=item.node_id,
                                now=now,
                            ).command_id
                            for item, row in zip(
                                command.execution_preparations, execution_node_rows, strict=True
                            )
                            if str(row["status"]) == "draft"
                            and item.node_id not in requested_node_ids
                        )
                    # The receipt owns replay identity even when user prompt
                    # authority prevents attaching checkpoint metadata to a Node.
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=command.workflow_id,
                            action_id=action_id,
                            event_type="storyboard_prompt_ready_promoted",
                            transition_key=f"{action_id}:promoted",
                            created_at=timestamp,
                            payload={
                                "checkpoint_id": checkpoint_id,
                                "stage_revision": command.expected_stage_revision,
                                "automatic_run_command_ids": list(automatic_ids),
                                **(
                                    {"manual_wait_node_ids": manual_wait_node_ids}
                                    if command.execution_mode == "manual"
                                    else {}
                                ),
                            },
                        ),
                    )
                    self._fault("awaiting_or_command")

                    next_workflow_revision = command.expected_workflow_revision + 1
                    workflow_updated = connection.execute(
                        update(AgentCanvasWorkflowRow)
                        .where(
                            AgentCanvasWorkflowRow.workflow_id == command.workflow_id,
                            AgentCanvasWorkflowRow.revision == command.expected_workflow_revision,
                        )
                        .values(revision=next_workflow_revision, updated_at=timestamp)
                    )
                    if workflow_updated.rowcount != 1:
                        raise _stale("workflow_revision")

                    turn = (
                        connection.execute(
                            select(AgentCanvasChatTurnRow).where(
                                AgentCanvasChatTurnRow.turn_id == command.action_turn_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if turn is None:
                        raise _invalid("action_turn")
                    if awaiting_id is not None:
                        self._events.append_in_transaction(
                            connection,
                            V2EventInsert(
                                workflow_id=command.workflow_id,
                                node_id=command.preparations[0].node_id,
                                conversation_id=str(turn["conversation_id"]),
                                turn_id=command.action_turn_id,
                                action_id=action_id,
                                event_type="journey_stage_waiting_user",
                                transition_key=f"{action_id}:waiting",
                                created_at=timestamp,
                                payload={
                                    "previous_stage": "storyboard_grids",
                                    "next_stage": "storyboard_grids",
                                    "previous_status": "working",
                                    "next_status": "waiting_user",
                                    "stage_revision": command.expected_stage_revision,
                                    "reason": "runnable_storyboard_draft",
                                    "source_materialization_id": command.materialization_id,
                                    "checkpoint_id": checkpoint_id,
                                },
                            ),
                        )
                        self._events.append_in_transaction(
                            connection,
                            V2EventInsert(
                                workflow_id=command.workflow_id,
                                node_id=command.preparations[0].node_id,
                                conversation_id=str(turn["conversation_id"]),
                                turn_id=command.action_turn_id,
                                action_id=action_id,
                                event_type="guidance_awaiting_entered",
                                transition_key=f"{action_id}:awaiting",
                                created_at=timestamp,
                                payload={
                                    "awaiting_id": awaiting_id,
                                    "session_id": command.session_id,
                                    "checkpoint_id": checkpoint_id,
                                    "kind": "manual_node_run",
                                    "resume_policy": "node_terminal",
                                    "interaction_id": None,
                                    "node_ids": manual_wait_node_ids,
                                },
                            ),
                        )
                    self._fault("event")
                    connection.commit()
                    return StoryboardPromptReadyPromotionResultV1(
                        workflow_id=command.workflow_id,
                        materialization_id=command.materialization_id,
                        checkpoint_id=checkpoint_id,
                        workflow_revision=next_workflow_revision,
                        session_revision=next_session_revision,
                        stage_revision=command.expected_stage_revision,
                        awaiting_id=awaiting_id,
                        automatic_run_command_ids=automatic_ids,
                    )
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except (IntegrityError, SQLAlchemyError) as error:
            raise V2PersistenceError(
                "storyboard_prompt_ready_authority_invalid",
                "Storyboard prompt-ready promotion could not be persisted.",
                stage="storyboard_prompt_ready_promotion",
                details={"invariant": "persistence"},
            ) from error

    def _materialization(
        self,
        connection,
        command: StoryboardPromptReadyPromotionCommandV1,
    ) -> Mapping[str, object]:
        row = (
            connection.execute(
                select(AgentCanvasMaterializationCommitRow).where(
                    AgentCanvasMaterializationCommitRow.materialization_id
                    == command.materialization_id
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise _invalid("materialization")
        if (
            str(row["workflow_id"]) != command.workflow_id
            or str(row["action_turn_id"]) != command.action_turn_id
        ):
            raise _invalid("materialization_lineage")
        return row

    @staticmethod
    def _session(connection, command):
        row = (
            connection.execute(
                select(AgentCanvasGuidanceSessionRow).where(
                    AgentCanvasGuidanceSessionRow.session_id == command.session_id,
                    AgentCanvasGuidanceSessionRow.workflow_id == command.workflow_id,
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise _invalid("guidance_session")
        return row

    @staticmethod
    def _validate_materialization_outcome(
        row: Mapping[str, object],
        command: StoryboardPromptReadyPromotionCommandV1,
    ) -> None:
        outcome = MaterializationOutcomeV1.model_validate_json(str(row["outcome_json"]))
        expected_pairs = tuple(zip(outcome.node_ids, outcome.prompt_preparation_ids, strict=True))
        command_pairs = tuple((item.node_id, item.operation_id) for item in command.preparations)
        if tuple(sorted(expected_pairs)) != command_pairs:
            raise _invalid("preparation_lineage")
        document_revisions = {
            item.document_id: item.after_revision for item in outcome.document_results
        }
        if document_revisions.get(command.production_plan_document_id) != (
            command.production_plan_revision
        ):
            raise _invalid("production_plan_lineage")

    @staticmethod
    def _validate_production_plan(
        connection: Connection, command: StoryboardPromptReadyPromotionCommandV1
    ) -> frozenset[str]:
        row = (
            connection.execute(
                select(AgentWorkingDocumentRow).where(
                    AgentWorkingDocumentRow.document_id == command.production_plan_document_id,
                    AgentWorkingDocumentRow.workflow_id == command.workflow_id,
                )
            )
            .mappings()
            .one_or_none()
        )
        if (
            row is None
            or str(row["document_kind"]) != "storyboard_production_plan"
            or int(row["revision"]) != command.production_plan_revision
        ):
            raise _invalid("production_plan")
        content = json.loads(str(row["content_json"]))
        planned_nodes = content.get("planned_nodes", [])
        expected_ids = {item.node_id for item in command.preparations}
        planned_node_ids = frozenset(
            str(item.get("node_id"))
            for item in planned_nodes
            if isinstance(item, dict)
            and item.get("materialization_id") == command.materialization_id
        )
        if not expected_ids.issubset(planned_node_ids):
            raise _invalid("production_plan_nodes")
        return planned_node_ids

    @staticmethod
    def _validate_nodes(
        connection: Connection, command: StoryboardPromptReadyPromotionCommandV1
    ) -> tuple[Mapping[str, object], ...]:
        rows: list[Mapping[str, object]] = []
        for pair in command.preparations:
            row = (
                connection.execute(
                    select(AgentCanvasNodeRow).where(
                        AgentCanvasNodeRow.workflow_id == command.workflow_id,
                        AgentCanvasNodeRow.node_id == pair.node_id,
                    )
                )
                .mappings()
                .one_or_none()
            )
            if row is None or int(row["revision"]) != pair.expected_node_revision:
                raise _stale("node_revision")
            if (
                str(row["node_type"]) != "image"
                or str(row["creative_role"]) != "storyboard_sequence"
            ):
                raise _invalid("node_role")
            if str(row["status"]) not in {"draft", "working", "ready", "failed"}:
                raise _invalid("node_status")
            _preparation, metadata = (
                StoryboardPromptReadyPromotionRepository._validate_prompt_ready_row(
                    row,
                    pair,
                )
            )
            source_document = metadata.get("source_agent_document_id")
            if source_document != command.production_plan_document_id and not (
                source_document is None and _has_user_edited_prompt(row)
            ):
                raise _invalid("node_plan_lineage")
            connection.execute(
                select(AgentCanvasBindingRow.binding_id).where(
                    AgentCanvasBindingRow.workflow_id == command.workflow_id,
                    AgentCanvasBindingRow.target_node_id == pair.node_id,
                    AgentCanvasBindingRow.enabled.is_(True),
                )
            ).all()
            rows.append(row)
        return tuple(rows)

    @staticmethod
    def _validate_execution_nodes(
        connection: Connection,
        command: StoryboardPromptReadyPromotionCommandV1,
        planned_node_ids: frozenset[str],
    ) -> tuple[Mapping[str, object], ...]:
        rows: list[Mapping[str, object]] = []
        for pair in command.execution_preparations:
            row = (
                connection.execute(
                    select(AgentCanvasNodeRow).where(
                        AgentCanvasNodeRow.workflow_id == command.workflow_id,
                        AgentCanvasNodeRow.node_id == pair.node_id,
                    )
                )
                .mappings()
                .one_or_none()
            )
            if row is None or int(row["revision"]) != pair.expected_node_revision:
                raise _stale("execution_node_revision")
            if str(row["node_type"]) not in {"text", "script", "image", "video", "audio"}:
                raise _invalid("execution_node_type")
            # Canvas Working covers running media execution. A media
            # failure is also satisfied here only if its original preparation
            # is still Ready; prompt failures fail the validation below.
            if str(row["status"]) not in {"draft", "working", "ready", "failed"}:
                raise _invalid("execution_node_status")
            if _has_user_edited_prompt(row) and pair.node_id not in planned_node_ids:
                raise _invalid("production_plan_nodes")
            StoryboardPromptReadyPromotionRepository._validate_prompt_ready_row(row, pair)
            rows.append(row)
        return tuple(rows)

    @staticmethod
    def _requested_node_ids(connection: Connection, workflow_id: str) -> frozenset[str]:
        """Drafts that have a run or wait for one. Another request would be paid again."""

        return frozenset(
            connection.execute(
                select(AgentCanvasExecutionMemberRow.node_id)
                .join(
                    AgentCanvasExecutionRow,
                    AgentCanvasExecutionRow.execution_id
                    == AgentCanvasExecutionMemberRow.execution_id,
                )
                .where(
                    AgentCanvasExecutionMemberRow.workflow_id == workflow_id,
                    AgentCanvasExecutionRow.workflow_id == workflow_id,
                    AgentCanvasExecutionRow.status.in_(("queued", "running", "waiting")),
                    AgentCanvasExecutionMemberRow.state.in_(("queued", "running", "waiting")),
                )
                .union(
                    select(AgentCanvasAutomaticRunCommandRow.node_id).where(
                        AgentCanvasAutomaticRunCommandRow.workflow_id == workflow_id,
                        AgentCanvasAutomaticRunCommandRow.state.in_(("pending", "claimed")),
                    )
                )
            ).scalars()
        )

    @staticmethod
    def _validate_prompt_ready_row(
        row: Mapping[str, object],
        pair: StoryboardPromptPreparationPairV1,
    ) -> tuple[NodePromptPreparationV1, dict[str, object]]:
        preparation = NodePromptPreparationV1.model_validate_json(
            str(row["prompt_preparation_json"])
        )
        prompt = str(row["generation_prompt"] or "").strip()
        user_edited = _has_user_edited_prompt(row)
        if (
            preparation.status != "ready"
            or (not user_edited and preparation.operation_id != pair.operation_id)
            or not prompt
            or preparation.prompt_digest != sha256(prompt.encode("utf-8")).hexdigest()
        ):
            raise _invalid("prompt_ready")
        metadata = json.loads(str(row["metadata_json"]))
        if user_edited:
            return preparation, metadata
        required = (
            preparation.context_snapshot_id,
            preparation.role_variant,
            preparation.recipe_id,
            preparation.recipe_version,
            preparation.recipe_digest,
            preparation.requirement_revision_id,
            preparation.requirement_revision_no,
            preparation.binding_digest,
            preparation.style_projection_digest,
            preparation.brief_digest,
        )
        if any(value is None or value == "" for value in required):
            raise _invalid("prompt_provenance")
        if preparation.attempt_stage != "completed":
            raise _invalid("prompt_attempt_stage")
        expected_metadata = {
            "prompt_context_digest": preparation.context_snapshot_id,
            "prompt_digest": preparation.prompt_digest,
            "prompt_recipe_id": preparation.recipe_id,
            "prompt_recipe_version": preparation.recipe_version,
            "prompt_recipe_digest": preparation.recipe_digest,
            "prompt_reference_bundle_digest": preparation.binding_digest,
            "prompt_style_projection_digest": preparation.style_projection_digest,
        }
        if any(metadata.get(key) != value for key, value in expected_metadata.items()):
            raise _invalid("prompt_provenance")
        return preparation, metadata

    @staticmethod
    def _validate_execution_mode(connection, command) -> None:
        mode = connection.execute(
            select(AgentCanvasExecutionSettingsRow.media_execution_mode).where(
                AgentCanvasExecutionSettingsRow.workflow_id == command.workflow_id
            )
        ).scalar_one_or_none()
        if (mode or "manual") != command.execution_mode:
            raise _stale("execution_mode")

    def _replay_result(
        self,
        connection,
        *,
        command: StoryboardPromptReadyPromotionCommandV1,
        session: Mapping[str, object],
        checkpoint_id: str,
        action_id: str,
    ) -> StoryboardPromptReadyPromotionResultV1 | None:
        node_rows = tuple(
            connection.execute(
                select(AgentCanvasNodeRow).where(
                    AgentCanvasNodeRow.workflow_id == command.workflow_id,
                    AgentCanvasNodeRow.node_id == pair.node_id,
                )
            )
            .mappings()
            .one_or_none()
            for pair in command.preparations
        )
        if any(row is None for row in node_rows):
            return None
        receipt_json = connection.execute(
            select(WorkflowEventRow.payload_json).where(
                WorkflowEventRow.workflow_id == command.workflow_id,
                WorkflowEventRow.transition_key == f"{action_id}:promoted",
                WorkflowEventRow.event_type == "storyboard_prompt_ready_promoted",
            )
        ).scalar_one_or_none()
        receipt = json.loads(receipt_json) if receipt_json is not None else None
        if any(
            json.loads(str(row["metadata_json"])).get("guided_checkpoint", {}).get("checkpoint_id")
            != checkpoint_id
            for row in node_rows
            if not (
                _has_user_edited_prompt(row)
                and receipt is not None
                and receipt.get("checkpoint_id") == checkpoint_id
            )
        ):
            return None
        journey = parse_production_journey(str(session["journey_state_json"]))
        later_authoring = (
            journey.stage_revision > command.expected_stage_revision
            and journey.stage != "storyboard_grids"
        )
        awaiting_id: str | None = None
        automatic_ids: tuple[str, ...] = ()
        if command.execution_mode == "manual":
            # Replay the persisted wait selection, never current terminal statuses.
            # Older receipts waited on every execution preparation.
            expected_wait_node_ids = tuple(
                (receipt or {}).get(
                    "manual_wait_node_ids",
                    [item.node_id for item in command.execution_preparations],
                )
            )
            awaiting = (
                connection.execute(
                    select(AgentCanvasGuidanceAwaitingRow).where(
                        AgentCanvasGuidanceAwaitingRow.workflow_id == command.workflow_id,
                        AgentCanvasGuidanceAwaitingRow.checkpoint_id == checkpoint_id,
                    )
                )
                .mappings()
                .one_or_none()
            )
            if awaiting is None:
                if expected_wait_node_ids:
                    self._require_consumed_manual_wait(
                        connection, command, checkpoint_id, action_id
                    )
                elif journey.stage_status != "working" and not later_authoring:
                    raise _stale("replay_journey")
            else:
                if journey.stage_status != "waiting_user" and not later_authoring:
                    raise _stale("replay_journey")
                if tuple(json.loads(str(awaiting["node_ids_json"]))) != expected_wait_node_ids:
                    raise _invalid("replay_awaiting_nodes")
                awaiting_id = str(awaiting["awaiting_id"])
        else:
            if journey.stage_status != "working" and not later_authoring:
                raise _stale("replay_journey")
            automatic_ids = tuple(
                str(value)
                for value in connection.execute(
                    select(AgentCanvasAutomaticRunCommandRow.command_id).where(
                        AgentCanvasAutomaticRunCommandRow.workflow_id == command.workflow_id,
                        AgentCanvasAutomaticRunCommandRow.source_action_id == action_id,
                    )
                ).scalars()
            )
            receipt_json = connection.execute(
                select(WorkflowEventRow.payload_json).where(
                    WorkflowEventRow.workflow_id == command.workflow_id,
                    WorkflowEventRow.transition_key == f"{action_id}:promoted",
                    WorkflowEventRow.event_type == "storyboard_prompt_ready_promoted",
                )
            ).scalar_one_or_none()
            if receipt_json is not None:
                receipt = json.loads(receipt_json)
                if receipt.get("checkpoint_id") != checkpoint_id or sorted(automatic_ids) != sorted(
                    receipt["automatic_run_command_ids"]
                ):
                    raise _invalid("replay_automatic_command")
            elif len(automatic_ids) != len(command.execution_preparations):
                raise _invalid("replay_automatic_command")
        workflow_revision = connection.execute(
            select(AgentCanvasWorkflowRow.revision).where(
                AgentCanvasWorkflowRow.workflow_id == command.workflow_id
            )
        ).scalar_one()
        return StoryboardPromptReadyPromotionResultV1(
            workflow_id=command.workflow_id,
            materialization_id=command.materialization_id,
            checkpoint_id=checkpoint_id,
            workflow_revision=int(workflow_revision),
            session_revision=int(session["revision"]),
            stage_revision=command.expected_stage_revision,
            awaiting_id=awaiting_id,
            automatic_run_command_ids=automatic_ids,
            replayed=True,
        )

    @staticmethod
    def _require_consumed_manual_wait(
        connection: Connection,
        command: StoryboardPromptReadyPromotionCommandV1,
        checkpoint_id: str,
        action_id: str,
    ) -> None:
        entered_json = connection.execute(
            select(WorkflowEventRow.payload_json).where(
                WorkflowEventRow.workflow_id == command.workflow_id,
                WorkflowEventRow.transition_key == f"{action_id}:awaiting",
                WorkflowEventRow.event_type == "guidance_awaiting_entered",
            )
        ).scalar_one_or_none()
        if entered_json is None:
            raise _invalid("replay_awaiting")
        entered = json.loads(entered_json)
        awaiting_id = entered.get("awaiting_id")
        if (
            not isinstance(awaiting_id, str)
            or entered.get("checkpoint_id") != checkpoint_id
            or entered.get("session_id") != command.session_id
        ):
            raise _invalid("replay_awaiting")
        terminal_payloads = connection.execute(
            select(WorkflowEventRow.payload_json).where(
                WorkflowEventRow.workflow_id == command.workflow_id,
                WorkflowEventRow.event_type == "guidance_awaiting_resumed",
                WorkflowEventRow.transition_key.in_(
                    (
                        f"guidance-awaiting:{awaiting_id}:resumed",
                        f"guidance-awaiting:{awaiting_id}:result-replaced",
                    )
                ),
            )
        ).scalars()
        if any(
            (payload := json.loads(raw)).get("awaiting_id") == awaiting_id
            and payload.get("checkpoint_id") == checkpoint_id
            and payload.get("node_ids") == entered.get("node_ids")
            for raw in terminal_payloads
        ):
            return
        # An execution failure consumes the same wait before a successful
        # retry can publish a result. It leaves a terminal-member receipt.
        failures = connection.execute(
            select(WorkflowEventRow.payload_json).where(
                WorkflowEventRow.workflow_id == command.workflow_id,
                WorkflowEventRow.event_type == "manual_node_run_awaiting_reconciled",
            )
        ).scalars()
        if not any(
            (payload := json.loads(raw)).get("awaiting_id") == awaiting_id
            and payload.get("session_id") == command.session_id
            and payload.get("stage") == "storyboard_grids"
            and payload.get("stage_revision") == command.expected_stage_revision
            and payload.get("node_id") in entered.get("node_ids", ())
            for raw in failures
        ):
            raise _invalid("replay_awaiting")

    def _fault(self, boundary: str) -> None:
        if self._fault_injector is not None:
            self._fault_injector(boundary)


def _has_user_edited_prompt(row: Mapping[str, object]) -> bool:
    metadata = json.loads(str(row["metadata_json"]))
    presentation = metadata.get("editable_prompt_projection")
    return is_user_edited_prompt(
        EditablePromptProjectionV1.model_validate(presentation)
        if isinstance(presentation, dict)
        else None
    )


def _dump(value: object) -> str:
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), sort_keys=True)


def _stale(invariant: str) -> V2PersistenceError:
    return V2PersistenceError(
        "storyboard_prompt_ready_promotion_stale",
        "Storyboard prompt-ready authority changed before promotion.",
        stage="storyboard_prompt_ready_promotion",
        details={"invariant": invariant},
    )


def _invalid(invariant: str) -> V2PersistenceError:
    return V2PersistenceError(
        "storyboard_prompt_ready_authority_invalid",
        "Storyboard prompt-ready authority is invalid.",
        stage="storyboard_prompt_ready_promotion",
        details={"invariant": invariant},
    )
