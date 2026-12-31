"""Provider-free storyboard authoring in a single serialized canvas transaction."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import TYPE_CHECKING
from uuid import uuid4

from sqlalchemy import Connection, RowMapping
from sqlalchemy.exc import SQLAlchemyError

from app.persistence import agent_canvas_codex_plan as store
from app.persistence.agent_canvas_codex_tasks import digest
from app.persistence.agent_canvas_editing_default_export_repository import DEFAULT_EXPORT_INTENT
from app.persistence.agent_canvas_repository import _load_idempotency, _store_idempotency
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import (
    node_text,
    AgentCanvasWorkflowV2,
    CanvasBindingV2,
    CanvasNodeV2,
    CanvasPositionV2,
    USER_AUTHORING_ORIGIN,
    USER_AUTHORING_ORIGIN_KEY,
)
from app.schemas.agent_canvas_ad_media import (
    BgmContentV2,
    DesignAssetContentV2,
    VisualStyleContractV2,
)
from app.schemas.agent_canvas_codex import (
    CodexPlanItemResultV1,
    CodexPlanItemV1,
    CodexPlanRequestV1,
    CodexPlanResultV1,
    CodexTaskAgentV1,
)
from app.schemas.agent_canvas_editing import EditingNodeContentV2, default_editing_content
from app.services.agent_canvas_codex_plan_graph import PURPOSE, PlanGraph, invalid
from app.services.agent_canvas_codex_plan_layout import place_cards
from app.services.agent_canvas_node_revision_authority import reconcile_node_prompt_revision
from app.services.agent_canvas_nodes import (
    _editable_prompt_projection,
    _manual_parameter_provenance,
    _ready_prompt_preparation,
    normalize_manual_generation_prompt,
)

if TYPE_CHECKING:
    from app.api.v2.endpoints.agent_canvas import AgentCanvasRuntime


@dataclass
class Change:
    result: CodexPlanItemResultV1
    before: CanvasNodeV2 | None
    node: CanvasNodeV2
    item_fields: dict | None
    old_inputs: tuple[CanvasBindingV2, ...]
    inputs: tuple[CanvasBindingV2, ...]

    @property
    def changed(self) -> bool:
        return self.item_fields is not None or self.node != self.before


def _read_graph(
    runtime: AgentCanvasRuntime,
    connection: Connection,
    workflow: AgentCanvasWorkflowV2,
    stored: dict[str, RowMapping],
    body: CodexPlanRequestV1,
) -> PlanGraph:
    ids = {key: row.node_id for key, row in stored.items()}
    types = {n.node_id: (n.node_type, n.creative_role) for n in workflow.nodes}
    finished = {n.node_id for n in workflow.nodes if n.output_asset_id}
    voices = {row.node_id for row in stored.values() if row.purpose == "voice"}
    incoming = defaultdict(list)
    for binding in workflow.bindings:
        incoming[binding.target_node_id].append(binding)
    for item in body.items:
        key = item.item_key
        if item.use_node_id:
            if item.use_node_id not in types or ids.get(key, item.use_node_id) != item.use_node_id:
                raise invalid("Cannot adopt this node for the given key.", item_key=key)
            ids[key] = item.use_node_id
        elif key not in ids:
            ids[key] = f"node_{uuid4().hex}"
        expected = PURPOSE[item.purpose]
        actual = types.setdefault(ids[key], expected)
        if actual[0] != expected[0]:
            raise invalid("Node type is incompatible with the requested purpose.", item_key=key)
        if key not in stored or ids[key] not in finished or body.replace_finished:
            if item.purpose == "voice":
                voices.add(ids[key])
            else:
                voices.discard(ids[key])
    if len(set(ids.values())) != len(ids):
        raise invalid("A node cannot belong to two plan items.")
    return PlanGraph(
        runtime,
        connection,
        workflow.workflow_id,
        ids,
        types,
        voices,
        {key: tuple(incoming[key]) for key in types},
    )


def _parameters(item: CodexPlanItemV1, ratio: str | None, current: dict) -> dict:
    values = dict(current)
    node_type = PURPOSE[item.purpose][0]
    if node_type in ("image", "video"):
        values.pop("aspect_ratio", None)
        if item.aspect_ratio or ratio:
            values["aspect_ratio"] = item.aspect_ratio or ratio
    if node_type in ("image", "video", "audio"):
        values.pop("duration_seconds", None)
    if node_type == "video":
        values["duration_seconds"] = item.shot.seconds
        values.pop("needs_audio", None)
        values.pop("generate_audio", None)
        if item.needs_audio is not None:
            values["generate_audio"] = item.needs_audio
    if node_type == "audio" and item.seconds is not None:
        values["duration_seconds"] = item.seconds
    return values


def _marked(node: CanvasNodeV2, key: str, purpose: str) -> CanvasNodeV2:
    metadata = {
        **node.metadata,
        USER_AUTHORING_ORIGIN_KEY: USER_AUTHORING_ORIGIN,
        "codex_plan_item_key": key,
        "codex_plan_purpose": purpose,
    }
    metadata.pop(DEFAULT_EXPORT_INTENT, None)
    return node.model_copy(update={"metadata": metadata})


def _remove_dropped_entries(content: dict, removed: set[str]) -> dict:
    """A removed edge cannot remain a reference in a saved manual timeline."""
    editing = EditingNodeContentV2.model_validate(content)
    manifest = editing.manifest
    videos = tuple(e for e in manifest.video_entries if e.binding_id not in removed)
    audio = manifest.bgm
    if audio and audio.binding_id in removed:
        audio = None
    if videos != manifest.video_entries or audio != manifest.bgm:
        manifest.video_entries = videos
        manifest.bgm = audio
        manifest.manifest_revision += 1
        editing.dirty = True
        return editing.model_dump(mode="json")
    return content


def _role_content(
    content: dict,
    item: CodexPlanItemV1,
    prompt: str | None,
    target: float | None,
    removed: set[str],
) -> dict:
    if item.text is not None:
        return {**content, "content": item.text}
    if item.purpose == "music":
        # The ordinary run freezes BGM controls from the role document before
        # handing the request to the chosen executor.
        direction = "As directed in the music request."
        return BgmContentV2(
            music_summary=(prompt or item.title)[:8192],
            duration_seconds=item.seconds or target or content.get("duration_seconds") or 30,
            pace=content.get("pace") or direction,
            energy_curve=content.get("energy_curve") or direction,
            instrumentation=content.get("instrumentation") or direction,
            mood=content.get("mood") or direction,
        ).model_dump(mode="json")
    if item.purpose in ("product_main", "product_view"):
        summary = (prompt or item.title)[:8192]
        return DesignAssetContentV2(
            asset_kind="main" if item.purpose == "product_main" else "multi_view",
            subject_identity=item.title,
            design_summary=summary,
            style=content.get("style")
            or VisualStyleContractV2(style_prompt=summary, source="user"),
            explicit_inclusions=content.get("explicit_inclusions", ()),
            negative_constraints=content.get("negative_constraints", ()),
        ).model_dump(mode="json")
    if item.purpose == "film":
        return _remove_dropped_entries(content, removed) if content else default_editing_content()
    return content


def _author(
    base: CanvasNodeV2,
    item: CodexPlanItemV1,
    *,
    prompt: str | None,
    parameters: dict,
    target: float | None,
    revision: int,
    now: datetime,
    removed: set[str],
) -> CanvasNodeV2:
    content = _role_content(base.structured_content, item, prompt, target, removed)
    authority = _manual_parameter_provenance(parameters)
    authority.update(
        {
            k: v
            for k, v in base.parameter_provenance.items()
            if k in parameters and parameters[k] == base.parameters.get(k)
        }
    )
    metadata = {
        k: v
        for k, v in base.metadata.items()
        if not k.startswith("prompt_")
        and k not in {"editable_prompt_projection", "prepared_reference_snapshots"}
    }
    # A request edit must not reassign an active task or blank its earlier output.
    return base.model_copy(
        update={
            "title": item.title,
            "creative_role": PURPOSE[item.purpose][1],
            "revision": revision,
            "status": "ready"
            if item.text is not None and base.status != "working"
            else base.status,
            "error": None if item.text is not None else base.error,
            "generation_prompt": prompt,
            "summary_prompt": prompt,
            "metadata": metadata,
            "structured_content": content,
            "parameters": parameters,
            "parameter_provenance": authority,
            "prompt_context_snapshot_id": None,
            "updated_at": now,
            "prompt_preparation": _ready_prompt_preparation(
                prompt or node_text(content) or "", now
            ),
            "prompt_presentation": _editable_prompt_projection(
                prompt, source="user_edited", revision=revision, prior=base.prompt_presentation
            )
            if prompt
            else None,
        }
    )


def _decide(
    graph: PlanGraph,
    item: CodexPlanItemV1,
    row: RowMapping | None,
    before: CanvasNodeV2 | None,
    *,
    ratio: str | None,
    target: float | None,
    replace: bool,
    now: datetime,
) -> Change:
    node_id = graph.ids[item.item_key]
    kind, role = PURPOSE[item.purpose]
    base = before or CanvasNodeV2(
        workflow_id=graph.workflow_id,
        node_id=node_id,
        node_type=kind,
        creative_role=role,
        title=item.title,
        status="draft",
        position=CanvasPositionV2(x=0, y=0),
        revision=1,
        created_at=now,
        updated_at=now,
    )
    node = _marked(base, item.item_key, item.purpose)
    fields = dict(
        node_id=node_id,
        purpose=item.purpose,
        shot_number=item.shot.number if item.shot else None,
        shot_seconds=item.shot.seconds if item.shot else item.seconds,
    )
    record = fields if row is None or any(row[k] != v for k, v in fields.items()) else None
    current = graph.incoming[node_id]
    inputs = graph.inputs(item, now)
    parameters = _parameters(item, ratio, base.parameters)
    prompt = normalize_manual_generation_prompt(item.prompt)
    if before and item.use_node_id and item.prompt is None:
        prompt = before.generation_prompt
    changed = (
        base.title != item.title
        or base.generation_prompt != prompt
        or base.creative_role != role
        or parameters != base.parameters
        or inputs != current
        or (item.text is not None and node_text(base.structured_content) != item.text)
        or (row is not None and record is not None)
    )
    finished = bool(
        base.output_asset_id
        or (kind in ("text", "script") and (node_text(base.structured_content) or "").strip())
    )
    if changed and finished and not replace:
        action = "kept_finished"
        inputs = current
        if row:
            record = None
            node = _marked(base, item.item_key, row.purpose)
    elif not before or changed:
        action = "created" if not before else "updated"
        removed = {b.binding_id for b in current} - {b.binding_id for b in inputs}
        node = _author(
            node,
            item,
            prompt=prompt,
            parameters=parameters,
            target=target,
            now=now,
            removed=removed,
            revision=before.revision + 1 if before else 1,
        )
        if before:
            node = reconcile_node_prompt_revision(before, node, intent="author")
    else:
        action = "unchanged"
    result = CodexPlanItemResultV1(item_key=item.item_key, node_id=node_id, action=action)
    graph.incoming[node_id] = inputs
    graph.types[node_id] = node.node_type, node.creative_role
    return Change(result, before, node, record, current, inputs)


def _validate_and_place(
    changes: list[Change],
    graph: PlanGraph,
    nodes: dict[str, CanvasNodeV2],
    stored: dict[str, RowMapping],
) -> None:
    records = {key: (row.node_id, row.purpose, row.shot_number) for key, row in stored.items()}
    for change in changes:
        if fields := change.item_fields:
            records[change.result.item_key] = (
                change.node.node_id,
                fields["purpose"],
                fields["shot_number"],
            )
    slots = set()
    shots = {}
    for node_id, purpose, number in records.values():
        if purpose not in ("clip", "keyframe", "film"):
            continue
        slot = (purpose, None if purpose == "film" else number)
        if slot in slots:
            raise invalid(
                "Each plan must have unique shot numbers per purpose and at most one film."
            )
        slots.add(slot)
        if purpose != "film":
            shots[node_id] = number
    fresh = {c.node.node_id: c.node for c in changes if c.before is None}
    place_cards(nodes, fresh, shots, graph.dependencies())


def _write_changes(
    graph: PlanGraph,
    changes: list[Change],
    revision: int,
    now: datetime,
    agent: CodexTaskAgentV1 | None,
) -> None:
    events = graph.runtime.event_repository
    for change in changes:
        if change.node != change.before:
            store.write_node(graph.connection, events, change.node, change.before, agent)
        if change.item_fields:
            store.write_item(
                graph.connection,
                graph.workflow_id,
                change.result.item_key,
                change.item_fields,
                now.isoformat(),
            )
    # All source nodes must exist before inserting forward references.
    for change in changes:
        if change.inputs != change.old_inputs:
            store.write_bindings(graph.connection, change.old_inputs, change.inputs)
    store.publish_change(
        graph.connection,
        events,
        graph.workflow_id,
        revision,
        layout_changed=any(c.before is None for c in changes),
        now=now,
    )


def _apply(
    runtime: AgentCanvasRuntime,
    connection: Connection,
    workflow_id: str,
    body: CodexPlanRequestV1,
    now: datetime,
) -> CodexPlanResultV1:
    workflow = runtime.workflows.get_workflow(workflow_id, connection=connection)
    nodes = {node.node_id: node for node in workflow.nodes}
    stored = {row.item_key: row for row in store.active_plan_items(connection, workflow_id)}
    old_target, old_ratio = store.plan_settings(connection, workflow_id)
    target, ratio = body.target_seconds or old_target, body.aspect_ratio or old_ratio
    graph = _read_graph(runtime, connection, workflow, stored, body)
    changes = [
        _decide(
            graph,
            item,
            stored.get(item.item_key),
            nodes.get(graph.ids[item.item_key]),
            ratio=ratio,
            target=target,
            replace=body.replace_finished,
            now=now,
        )
        for item in body.items
    ]
    _validate_and_place(changes, graph, nodes, stored)
    revision = workflow.revision
    settings_changed = (target, ratio) != (old_target, old_ratio)
    if settings_changed or any(c.changed for c in changes):
        if settings_changed or not stored:
            store.write_settings(connection, workflow_id, target, ratio, now.isoformat())
        revision += 1
        _write_changes(graph, changes, revision, now, body.agent)
    summary = store.plan_summary(connection, workflow_id)
    return CodexPlanResultV1(
        workflow_id=workflow_id,
        workflow_revision=revision,
        replayed=False,
        items=tuple(c.result for c in changes),
        target_seconds=target,
        shot_count=summary.shot_count,
        planned_seconds=summary.planned_seconds,
    )


def apply_plan(
    runtime: AgentCanvasRuntime,
    workflow_id: str,
    body: CodexPlanRequestV1,
) -> CodexPlanResultV1:
    receipt = dict(
        operation=f"codex_plan:{workflow_id}",
        idempotency_key=body.request_key,
        request_fingerprint=digest(body.model_dump(mode="json")),
    )
    try:
        with runtime.database.engine.begin() as connection:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            store.require_project(connection, workflow_id)
            saved = _load_idempotency(connection, **receipt)
            if saved is not None:
                return CodexPlanResultV1.model_validate_json(saved).model_copy(
                    update={"replayed": True}
                )
            now = datetime.now(timezone.utc)
            result = _apply(runtime, connection, workflow_id, body, now)
            _store_idempotency(
                connection,
                **receipt,
                response_json=result.model_dump_json(),
                created_at=now.isoformat(),
            )
            return result
    except SQLAlchemyError as error:
        raise V2PersistenceError(
            "agent_canvas_unavailable", "Could not save the storyboard plan.", stage="codex_plan"
        ) from error
