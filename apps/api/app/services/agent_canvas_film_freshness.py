"""Read the assignments behind the clips visible in the cut."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
import json

from sqlalchemy import func, select

from app.persistence.database import V2Database
from app.persistence.models import AgentCanvasCodexTaskRow as Task
from app.schemas.v2_asset_library import AssetVersionMetadataV2


@dataclass(frozen=True)
class ClipSubmission:
    method: str | None
    # The version and checksum that each source node had when the work was claimed.
    inputs: dict[str, tuple[str, str | None]]

    def outdated(self, keyframe_id: str | None, keyframe: AssetVersionMetadataV2 | None) -> bool:
        """Say whether the clip shows another picture than the shot's current keyframe."""
        # The user's own file was not made from any keyframe.
        if keyframe is None or keyframe_id not in self.inputs or self.method == "user_file":
            return False
        version_id, sha256 = self.inputs[keyframe_id]
        return version_id != keyframe.version_id and sha256 != keyframe.sha256


def clip_submissions(
    database: V2Database, workflow_id: str, versions: Iterable[AssetVersionMetadataV2]
) -> dict[str, ClipSubmission]:
    clips = [v for v in versions if v.mime_type.startswith("video/")]
    if not clips:
        return {}
    # A restore carries the original task ID. Even identical bytes can represent
    # different takes, so use the version IDs from the actual claimed assignment.
    restored = {
        v.version_id: v.metadata["codex_task_id"]
        for v in clips
        if v.metadata.get("restored_from_version_id") and v.metadata.get("codex_task_id")
    }
    query = select(
        Task.task_id,
        Task.version_id,
        func.json_extract(Task.result_json, "$.execution.method"),
        func.json_extract(Task.brief_json, "$.inputs"),
    ).where(
        Task.workflow_id == workflow_id,
        Task.status == "succeeded",
        Task.kind == "video",
        Task.version_id.in_([v.version_id for v in clips]) | Task.task_id.in_(restored.values()),
    )
    results = {}
    tasks = {}
    with database.engine.connect() as connection:
        for task_id, version_id, method, encoded in connection.execute(query):
            inputs = {
                item["source_node_id"]: (item["version_id"], item.get("sha256"))
                for item in json.loads(encoded or "[]")
                if item.get("source_node_id") and item.get("version_id")
            }
            tasks[task_id] = results[version_id] = ClipSubmission(method, inputs)
    for version_id, task_id in restored.items():
        if task_id in tasks:
            results[version_id] = tasks[task_id]
    return results
