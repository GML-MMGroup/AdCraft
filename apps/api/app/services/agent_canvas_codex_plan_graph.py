"""Resolve a plan against the live canvas, preserving independently authored edges."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from graphlib import CycleError, TopologicalSorter
from typing import TYPE_CHECKING
from uuid import uuid4

from sqlalchemy import Connection

from app.persistence.agent_canvas_codex_plan import plan_image
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import (
    CanvasBindingSourceImageAssetV2,
    CanvasBindingSourceNodeV2,
    CanvasBindingSourceV2,
    CanvasBindingV2,
    CanvasCreativeRoleV2,
    CanvasNodeTypeV2,
)
from app.schemas.agent_canvas_codex import CodexPlanInputV1, CodexPlanItemV1, CodexPlanPurposeV1
from app.services.agent_canvas_authoring_validation import (
    BindingValidationState,
    validate_node_binding,
)
from app.services.agent_canvas_world_setting import (
    WORLD_SETTING_AUDIENCE_BY_CREATIVE_ROLE,
    WorldSettingBindingPolicy,
)

if TYPE_CHECKING:
    from app.api.v2.endpoints.agent_canvas import AgentCanvasRuntime

PURPOSE: dict[CodexPlanPurposeV1, tuple[CanvasNodeTypeV2, CanvasCreativeRoleV2]] = {
    "script": ("script", "script"),
    "note": ("text", "general_text"),
    "product_main": ("image", "product"),
    "product_view": ("image", "product"),
    "keyframe": ("image", "general_image"),
    "picture": ("image", "general_image"),
    "clip": ("video", "general_video"),
    "music": ("audio", "bgm"),
    "voice": ("audio", "general_audio"),
    "film": ("editing", "editing"),
}


def invalid(message: str, **details: object) -> V2PersistenceError:
    return V2PersistenceError("codex_plan_invalid", message, stage="codex_plan", details=details)


_WORLD_SETTING_KEYS = WorldSettingBindingPolicy().metadata_for_target("script").keys()


def _world_setting_metadata(metadata: dict, role: CanvasCreativeRoleV2) -> dict:
    """AdCraft compiles a world setting for certain roles. The others read it like any text."""
    if role in WORLD_SETTING_AUDIENCE_BY_CREATIVE_ROLE:
        return WorldSettingBindingPolicy().metadata_for_target(role, metadata)
    return {key: value for key, value in metadata.items() if key not in _WORLD_SETTING_KEYS}


def _with_metadata(binding: CanvasBindingV2, metadata: dict, now: datetime) -> CanvasBindingV2:
    if metadata == binding.metadata:
        return binding
    return binding.model_copy(update={"metadata": metadata, "updated_at": now})


def _identity(source: CanvasBindingSourceV2, role: str) -> tuple:
    if source.kind == "node_output":
        return (source.node_id, role)
    return (source.asset_id, source.source_asset_version_id, role)


@dataclass
class PlanGraph:
    runtime: AgentCanvasRuntime
    connection: Connection
    workflow_id: str
    ids: dict[str, str]
    types: dict[str, tuple[CanvasNodeTypeV2, CanvasCreativeRoleV2]]
    voices: set[str]
    incoming: dict[str, tuple[CanvasBindingV2, ...]]
    verified: set[tuple[str, str]] = field(default_factory=set)

    def _source(self, ref: CodexPlanInputV1) -> tuple[CanvasBindingSourceV2, CanvasNodeTypeV2]:
        if ref.asset_id and ref.version_id:
            pair = (ref.asset_id, ref.version_id)
            if pair not in self.verified:
                try:
                    image = plan_image(self.connection, self.workflow_id, *pair)
                    # Reuse the ordinary binding's storage and checksum checks without
                    # loading its version on a second database connection.
                    self.runtime.assets._reference_resolver._validate_bound_asset(*pair, image)
                except (OSError, V2PersistenceError) as error:
                    raise invalid(
                        "Image reference is unavailable in this project.", asset_id=ref.asset_id
                    ) from error
                self.verified.add(pair)
            return CanvasBindingSourceImageAssetV2(
                source_asset_id=ref.asset_id, source_asset_version_id=ref.version_id
            ), "image"
        node_id = self.ids.get(ref.item_key) if ref.item_key else ref.node_id
        if not node_id or node_id not in self.types:
            raise invalid("Unknown plan input.", item_key=ref.item_key, node_id=ref.node_id)
        return CanvasBindingSourceNodeV2(source_node_id=node_id), self.types[node_id][0]

    def inputs(self, item: CodexPlanItemV1, now: datetime) -> tuple[CanvasBindingV2, ...]:
        target = self.ids[item.item_key]
        current = self.incoming[target]
        existing = {
            _identity(b.source, b.input_role): b for b in current if b.metadata.get("codex_plan")
        }
        retained = [b for b in current if not b.metadata.get("codex_plan")]
        owned = {_identity(b.source, b.input_role): i for i, b in enumerate(retained)}
        reserved = {b.order for b in retained}
        seen = set()
        order = 0
        for ref in item.inputs:
            source, source_type = self._source(ref)
            # Editing has one canonical audio binding. Voice stays a planned
            # source and is added as an asset entry only when no music exists.
            if (
                self.types[target][0] == "editing"
                and source_type == "audio"
                and source.kind == "node_output"
                and source.node_id in self.voices
            ):
                continue
            decision = self.runtime.connection_policy.decide(
                source_node_type=source_type,
                target_node_type=self.types[target][0],
                input_role=None,
                is_image_asset=source.kind == "image_asset",
            )
            if not decision.accepted or not decision.input_role:
                raise invalid("Plan input types cannot be connected.", item_key=item.item_key)
            role = decision.input_role
            key = _identity(source, role)
            if key in seen:
                raise invalid("Duplicate plan input.", item_key=item.item_key)
            seen.add(key)
            if key in owned:
                # The edge stays its author's. Only the instruction for this work is new.
                if ref.instruction:
                    edge = retained[owned[key]]
                    metadata = {**edge.metadata, "codex_instruction": ref.instruction}
                    retained[owned[key]] = _with_metadata(edge, metadata, now)
                continue
            while order in reserved:
                order += 1
            old = existing.get(key)
            metadata = dict(old.metadata) if old else {}
            metadata.update(codex_plan=True, instruction=ref.instruction)
            binding = CanvasBindingV2(
                binding_id=old.binding_id if old else f"binding_{uuid4().hex}",
                workflow_id=self.workflow_id,
                source=source,
                target_node_id=target,
                input_role=role,
                enabled=old.enabled if old else True,
                order=order,
                label=(ref.instruction or "")[:160] or None,
                metadata=metadata,
                created_at=old.created_at if old else now,
                updated_at=old.updated_at if old else now,
            )
            if old and binding != old:
                binding.updated_at = now
            retained.append(binding)
            order += 1
        if len(retained) > 20:
            raise invalid("A plan item accepts at most 20 inputs.", item_key=item.item_key)
        creative_role = PURPOSE[item.purpose][1]
        edges = (
            _with_metadata(b, _world_setting_metadata(b.metadata, creative_role), now)
            if self._is_world_setting(b.source)
            else b
            for b in retained
        )
        return tuple(sorted(edges, key=lambda b: (b.order, b.binding_id)))

    def _is_world_setting(self, source: CanvasBindingSourceV2) -> bool:
        return source.kind == "node_output" and (
            self.types.get(source.node_id, (None, None))[1] == "world_setting"
        )

    def _validate_editing(self) -> None:
        """Apply ordinary Editing input rules to retained and proposed edges together.

        Edges of nodes outside this request are not checked. An old one must not block a plan.
        """
        for target in self.ids.values():
            target_type = self.types[target][0]
            incoming = []
            for binding in self.incoming.get(target, ()):
                if binding.source.kind != "node_output":
                    continue
                source = binding.source.node_id
                kind, role = self.types[source]
                if target_type != "editing" and kind != "editing":
                    continue
                try:
                    validate_node_binding(
                        bindings=tuple(incoming),
                        source_node_id=source,
                        source_node_type=kind,
                        source_semantic_role=role,
                        target_node_id=target,
                        target_node_type=target_type,
                        binding_kind=binding.input_role,
                    )
                except V2PersistenceError as error:
                    raise invalid(str(error), node_id=target, reason=error.code) from error
                incoming.append(BindingValidationState(source, target, binding.input_role))

    def dependencies(self) -> dict[str, list[str]]:
        self._validate_editing()
        parents = {
            target: [b.source.node_id for b in bindings if b.source.kind == "node_output"]
            for target, bindings in self.incoming.items()
        }
        try:
            return {k: parents.get(k, []) for k in TopologicalSorter(parents).static_order()}
        except CycleError as error:
            raise invalid(
                "The proposed canvas contains a cycle.", node_ids=error.args[1]
            ) from error
