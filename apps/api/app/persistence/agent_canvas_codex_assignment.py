"""Keep the refreshed member's snapshots in the same transaction as its first claim."""

from __future__ import annotations

from datetime import datetime
import json
from uuid import uuid4

from sqlalchemy import Connection, insert, update

from app.persistence.agent_canvas_repository import AgentCanvasDocumentRepository
from app.persistence.database import V2Database
from app.persistence.models import (
    AgentCanvasExecutionMemberRow as Member,
    AgentCanvasNodeRow,
    AgentCanvasPromptContextSnapshotRow,
    AgentCanvasVideoParameterCompilationSnapshotRow,
)
from app.schemas.agent_canvas import AgentCanvasPromptContextSnapshotV2, ResolvedNodeInputManifestV2
from app.schemas.agent_canvas_runtime import (
    EffectiveMediaParameterSnapshotV2,
    NodeRunIntentSnapshotV2,
)
from app.schemas.agent_canvas_video_parameters import VideoParameterCompilationSnapshotV2


class ClaimDocuments(AgentCanvasDocumentRepository):
    """Use the claim's writer when the input compiler captures a new text snapshot."""

    def __init__(self, database: V2Database, connection: Connection, now: datetime) -> None:
        super().__init__(database)
        self._connection = connection
        self._now = now
        self.snapshot_id: str | None = None

    def put_prompt_context_snapshot(self, **fields: object) -> AgentCanvasPromptContextSnapshotV2:
        self.snapshot_id = f"snapshot_{uuid4().hex}"
        snapshot = AgentCanvasPromptContextSnapshotV2(
            snapshot_id=self.snapshot_id, created_at=self._now, **fields
        )
        values = snapshot.model_dump(mode="json")
        for field in ("inputs", "target_asset_ids", "binding_ids", "skill_refs"):
            values[f"{field}_json"] = json.dumps(values.pop(field))
        self._connection.execute(insert(AgentCanvasPromptContextSnapshotRow).values(**values))
        self._connection.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == snapshot.target_node_id)
            .values(prompt_context_snapshot_id=self.snapshot_id)
        )
        return snapshot


def freeze_assignment(
    connection: Connection,
    *,
    snapshot: NodeRunIntentSnapshotV2,
    manifest: ResolvedNodeInputManifestV2,
    parameters: EffectiveMediaParameterSnapshotV2 | None,
    video: VideoParameterCompilationSnapshotV2 | None,
    metadata: dict[str, object],
) -> None:
    timestamp = snapshot.created_at.isoformat()
    if video:
        connection.execute(
            insert(AgentCanvasVideoParameterCompilationSnapshotRow).values(
                snapshot_id=video.snapshot_id,
                preparation_scope=snapshot.snapshot_id,
                workflow_id=snapshot.workflow_id,
                execution_id=snapshot.execution_id,
                member_id=snapshot.member_id,
                node_id=snapshot.node_id,
                snapshot_digest=video.snapshot_digest,
                snapshot_json=video.model_dump_json(),
                created_at=timestamp,
            )
        )
    connection.execute(
        update(Member)
        .where(Member.member_id == snapshot.member_id)
        .values(
            run_intent_snapshot_id=snapshot.snapshot_id,
            run_intent_snapshot_json=snapshot.model_dump_json(),
            run_intent_snapshot_digest=snapshot.snapshot_digest,
            resolved_input_manifest_id=manifest.manifest_id,
            resolved_input_manifest_json=manifest.model_dump_json(),
            resolved_input_manifest_digest=manifest.manifest_digest,
            effective_parameters_json=parameters.model_dump_json() if parameters else None,
            parameter_compilation_snapshot_id=video.snapshot_id if video else None,
            prompt_metadata_json=json.dumps(metadata),
            updated_at=timestamp,
        )
    )
