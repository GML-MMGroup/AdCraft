"""Semantic-role registry and structured Draft validation for Agent Canvas."""

from __future__ import annotations

from dataclasses import dataclass

from pydantic import BaseModel, ValidationError

from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import CanvasNodePatchRequestV2, CanvasNodeV2
from app.schemas.agent_canvas_ad_media import (
    AdMediaRoleContractV2,
    BgmContentV2,
    CharacterDesignAssetContentV2,
    DesignAssetContentV2,
    SceneDesignBoardContentV2,
    StoryboardGridContentV2,
    VideoSegmentContentV2,
)


@dataclass(frozen=True, slots=True)
class _RegisteredRole:
    contract: AdMediaRoleContractV2
    content_model: type[BaseModel] | None


class AdMediaRoleRegistry:
    """Resolve one immutable advertising contract per semantic role."""

    def __init__(self) -> None:
        self._roles = _role_registry()

    def get(self, semantic_role: str) -> AdMediaRoleContractV2:
        registered = self._roles.get(semantic_role)
        if registered is None:
            raise _error("invalid_semantic_role", "Semantic role is not registered.")
        return registered.contract

    def validate_node_type(self, node_type: str, semantic_role: str) -> None:
        contract = self.get(semantic_role)
        if contract.node_type != node_type:
            raise _error(
                "semantic_role_node_type_mismatch",
                "Semantic role is incompatible with the node type.",
            )

    def validate_structured_content(
        self,
        semantic_role: str,
        content: dict[str, object],
    ) -> BaseModel | None:
        registered = self._roles.get(semantic_role)
        if registered is None:
            raise _error("invalid_semantic_role", "Semantic role is not registered.")
        if registered.content_model is None:
            return None
        try:
            return registered.content_model.model_validate(content)
        except ValidationError as error:
            code = {
                "scene": "scene_design_board_contract_invalid",
                "storyboard_sequence": "storyboard_grid_contract_invalid",
            }.get(semantic_role, "invalid_role_content")
            raise _error(code, "Structured role content is invalid.") from error


class AdMediaDraftValidationService:
    """Validate role compatibility without rewriting creative prose."""

    def __init__(self, registry: AdMediaRoleRegistry | None = None) -> None:
        self._registry = registry or AdMediaRoleRegistry()

    def complete_manual_prompt(
        self, node: CanvasNodeV2, request: CanvasNodePatchRequestV2
    ) -> CanvasNodePatchRequestV2:
        """A failed role brief can leave only the draft kind on the node."""
        prompt = (request.generation_prompt or "").strip()
        if not prompt:
            return request
        style = {"style_prompt": prompt[:8192], "source": "user"}
        direction = "As directed in the user prompt."
        defaults: dict[str, object]
        if node.semantic_role in {"product", "prop", "character"}:
            defaults = {
                "subject_identity": prompt[:4096],
                "design_summary": prompt[:8192],
                "style": style,
            }
        elif node.semantic_role == "scene":
            count = 9 if node.structured_content.get("scene_asset_kind") == "multi_view" else 1
            defaults = {
                "scene_identity": prompt[:4096],
                "environment_summary": prompt[:2048],
                "layout": direction,
                "lighting": direction,
                "materials": direction,
                "time_of_day": direction,
                "style": style,
                "panels": [
                    {
                        "panel_index": index,
                        "view_or_zone": str(index),
                        "spatial_description": prompt[:4096],
                        "lighting_material_detail": direction,
                    }
                    for index in range(1, count + 1)
                ],
            }
        elif node.semantic_role == "bgm":
            defaults = {
                "music_summary": prompt[:8192],
                "duration_seconds": node.parameters.get("duration_seconds", 30),
                "pace": direction,
                "energy_curve": direction,
                "instrumentation": direction,
                "mood": direction,
            }
        else:
            return request
        return request.model_copy(
            update={"structured_content": {**defaults, **node.structured_content}}
        )

    def validate(
        self,
        *,
        node_type: str,
        semantic_role: str,
        structured_content: dict[str, object],
    ) -> AdMediaRoleContractV2:
        self._registry.validate_node_type(node_type, semantic_role)
        self._registry.validate_structured_content(
            semantic_role,
            structured_content,
        )
        return self._registry.get(semantic_role)


def _role_registry() -> dict[str, _RegisteredRole]:
    roles: dict[str, _RegisteredRole] = {}

    def add(
        role: str,
        node_type: str,
        media_type: str,
        model: type[BaseModel] | None = None,
    ) -> None:
        roles[role] = _RegisteredRole(
            contract=AdMediaRoleContractV2(
                semantic_role=role,
                node_type=node_type,
                output_media_type=media_type,
                content_schema_ref=model.__name__ if model else "FreeformContentV2",
            ),
            content_model=model,
        )

    for role in ("creative_brief", "world_setting", "general_text"):
        add(role, "text", "text")
    add("script", "script", "text")
    add("general_image", "image", "image")
    for role in ("product", "prop"):
        add(role, "image", "image", DesignAssetContentV2)
    add("character", "image", "image", CharacterDesignAssetContentV2)
    add("scene", "image", "image", SceneDesignBoardContentV2)
    add("storyboard_sequence", "image", "image", StoryboardGridContentV2)
    add("general_video", "video", "video")
    add(
        "storyboard_video",
        "video",
        "video",
        VideoSegmentContentV2,
    )
    add("general_audio", "audio", "audio")
    add("bgm", "audio", "audio", BgmContentV2)
    add("editing", "editing", "video")
    return roles


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="ad_media_role_registry")
