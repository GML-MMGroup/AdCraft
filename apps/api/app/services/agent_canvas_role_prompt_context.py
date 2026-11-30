"""Bounded authority projection and parameter resolution for role prompts."""

from __future__ import annotations

from datetime import datetime, timezone
from hashlib import sha256
import json
import re
from typing import cast

from pydantic import JsonValue, ValidationError

from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import CanvasNodeV2
from app.schemas.agent_canvas_progressive_authoring import StageAuthoringContextV1
from app.schemas.agent_canvas_video_skills import VideoStyleExpressionV2
from app.schemas.agent_canvas_role_prompt_preparation import (
    CharacterIdentityAuthorityProjectionV1,
    ProductIdentityAuthorityProjectionV1,
    ResolvedNodeParameterV2,
    RoleBoundTextControlV2,
    RoleBindingSnapshotV2,
    RolePromptContextBlockV2,
    RoleParameterSourceKindV2,
    RolePromptPreparationContextV2,
    RolePromptVariantV2,
    SceneEnvironmentProjectionV1,
    SceneEnvironmentViewV1,
)
from app.services.agent_canvas_role_prompt_recipes import RolePromptRecipeRegistration
from app.services.agent_canvas_human_style_rules import IMAGE25_TURNAROUND_MODEL_REF
from app.services.agent_canvas_video_representation import resolve_video_representation_mode
from app.services.brand_production_context import (
    BrandProductionContextBudgetError,
    project_brand_production_context,
)
from app.schemas.agent_canvas_storyboard_sequences import StoryboardGridAuthoringContextV2
from app.services.agent_canvas_role_stage_context import (
    StyleSnapshotLoader,
    scope_role_stage_context,
)
from app.services.agent_canvas_video_subtitles import without_managed_video_subtitles
from app.services.agent_canvas_selected_reference import (
    SELECTED_REFERENCE_APPEARANCE,
    selected_reference_facts,
)


_GLOBAL_REQUIREMENT_FIELDS = frozenset(
    {
        "aspect_ratio",
        "audio_mode",
        "creative_direction",
        "duration_seconds",
        "output_resolution",
        "response_locale",
        "spoken_language",
        "visual_style",
        "video_representation_mode",
    }
)
_SCENE_GLOBAL_REQUIREMENT_FIELDS = frozenset(
    {
        "aspect_ratio",
        "output_resolution",
        "response_locale",
    }
)
_ROLE_REQUIREMENT_PREFIXES: dict[RolePromptVariantV2, tuple[str, ...]] = {
    "world_view": ("world_",),
    "product_main": ("product_",),
    "product_multiview": ("product_",),
    "prop": ("prop_",),
    "character_main": ("character_",),
    "character_turnaround": ("character_",),
    "scene_board": ("scene_",),
    "script": ("script_", "narrative_"),
    "storyboard_grid": ("storyboard_", "sequence_"),
    "video_segment": ("video_", "sequence_"),
    "bgm": ("bgm_", "music_"),
    "free_text": ("text_",),
    "free_image": ("image_",),
    "free_video": ("video_",),
    "free_audio": ("audio_",),
}
_STYLE_CONTROL_FIELDS = (
    "aspect_ratio",
    "audio_mode",
    "duration_seconds",
    "frame_rate",
    "model_ref",
    "output_resolution",
    "resolution",
    "size",
    "video_representation_mode",
)
_ASPECT_RATIO = re.compile(r"^(?P<width>[1-9][0-9]*):(?P<height>[1-9][0-9]*)$")
_SIZE = re.compile(r"^(?P<width>[1-9][0-9]*)x(?P<height>[1-9][0-9]*)$")
ROLE_PARAMETER_CONTROL_NAMES = frozenset(
    {
        "aspect_ratio",
        "audio_mode",
        "duration_seconds",
        "generate_audio",
        "frame_rate",
        "model_ref",
        "output_resolution",
        "resolution",
        "size",
        "video_representation_mode",
    }
)


def resolve_role_prompt_variant(node: CanvasNodeV2) -> RolePromptVariantV2:
    """Resolve one canonical role recipe from the current Node contract."""

    role = node.creative_role
    if role == "world_setting":
        return "world_view"
    if role == "product":
        asset_kind = str(node.structured_content.get("asset_kind") or "main")
        return "product_multiview" if asset_kind == "multi_view" else "product_main"
    if role == "prop":
        return "prop"
    if role == "character":
        asset_kind = str(node.structured_content.get("character_asset_kind") or "identity_master")
        return "character_turnaround" if asset_kind == "turnaround" else "character_main"
    mapping: dict[str, RolePromptVariantV2] = {
        "scene": "scene_board",
        "script": "script",
        "storyboard_sequence": "storyboard_grid",
        "storyboard_video": "video_segment",
        "bgm": "bgm",
        "general_text": "free_text",
        "general_image": "free_image",
        "general_video": "free_video",
        "general_audio": "free_audio",
    }
    try:
        return mapping[role]
    except KeyError as error:
        raise _error(
            "node_prompt_role_unsupported",
            "The Node role does not support prompt preparation.",
        ) from error


class RolePromptContextProjector:
    """Project only current, role-compatible authority into prompt preparation."""

    def __init__(self, *, style_snapshot_loader: StyleSnapshotLoader | None = None) -> None:
        self._style_snapshot_loader = style_snapshot_loader

    def project(
        self,
        node: CanvasNodeV2,
        stage_context: StageAuthoringContextV1,
        *,
        requirement_revision_id: str,
        requirement_revision_no: int,
        document_revisions: dict[str, int],
        bindings: tuple[RoleBindingSnapshotV2, ...],
        model_policy_revision: int,
        explicit_controls: dict[str, JsonValue] | None = None,
        bound_text_controls: tuple[RoleBoundTextControlV2, ...] = (),
        storyboard_parameters: dict[str, JsonValue] | None = None,
        style_parameters: dict[str, JsonValue] | None = None,
        installation_parameters: dict[str, JsonValue] | None = None,
        world_view_projection: str | None = None,
        world_view_appearance_only: bool = False,
        context_blocks: tuple[RolePromptContextBlockV2, ...] = (),
        character_identity_projection: CharacterIdentityAuthorityProjectionV1 | None = None,
        scene_environment_projection: SceneEnvironmentProjectionV1 | None = None,
        product_identity_projection: ProductIdentityAuthorityProjectionV1 | None = None,
        allow_uninitialized_scene: bool = False,
        turnaround_model_ref: str | None = None,
    ) -> RolePromptPreparationContextV2:
        if stage_context.workflow_id != node.workflow_id:
            raise _error(
                "node_prompt_context_stale",
                "Prompt context does not belong to the target Workflow.",
            )
        if any(
            binding.source_node_id and binding.source_node_revision is None for binding in bindings
        ):
            raise _error(
                "node_prompt_context_stale",
                "A bound Node reference is missing its exact revision.",
            )
        role_variant = resolve_role_prompt_variant(node)
        stage_context = scope_role_stage_context(
            stage_context, role_variant, snapshot_loader=self._style_snapshot_loader
        )
        occurrence_id: str | None = None
        character_phase = None
        if role_variant in {"character_main", "character_turnaround"}:
            occurrence_value = node.metadata.get("occurrence_id")
            phase_value = node.metadata.get("character_phase")
            ledger_revision_id = node.metadata.get("requirement_revision_id")
            ledger_revision_no = node.metadata.get("requirement_revision_no")
            if (
                not isinstance(occurrence_value, str)
                or stage_context.occurrence_id != occurrence_value
            ):
                raise _error(
                    "character_occurrence_invalid",
                    "Character prompt context does not match the current occurrence.",
                )
            expected_phase = "main" if role_variant == "character_main" else "turnaround"
            if phase_value != expected_phase:
                raise _error(
                    "character_authoring_phase_invalid",
                    "Character prompt context does not match the current phase.",
                )
            if (
                ledger_revision_id != requirement_revision_id
                or ledger_revision_no != requirement_revision_no
            ):
                raise _error(
                    "node_prompt_context_stale",
                    "Character prompt context does not match the frozen Requirement Ledger.",
                )
            if (
                stage_context.internal_skill_ref
                != "agent/skills/video_agent_character_design/SKILL.md"
            ):
                raise _error(
                    "node_prompt_context_stale",
                    "Character prompt context requires the internal Character Skill.",
                )
            occurrence_id = occurrence_value
            character_phase = expected_phase
        selected = stage_context.selected_concept
        selected_direction = node.summary_prompt or (
            selected.public_summary if selected is not None else None
        )
        user_prompt = _authoring_user_prompt(node)
        projected_bindings = bindings
        projected_world_view = world_view_projection
        if role_variant == "scene_board":
            if scene_environment_projection is None and not allow_uninitialized_scene:
                raise _error(
                    "scene_environment_projection_invalid",
                    "Scene prompt context requires typed environment authority.",
                )
            if scene_environment_projection is not None:
                if (
                    scene_environment_projection.entity_references
                    or scene_environment_projection.action_references
                ):
                    raise _error(
                        "scene_environment_projection_invalid",
                        "Scene prompt context must be environment-only.",
                    )
                selected_direction = scene_environment_projection.environment_identity
            projected_bindings = tuple(
                binding
                for binding in bindings
                if binding.source_role not in {"character", "product", "prop"}
            )
            projected_world_view = None
        projected_requirements = _role_requirement_facts(
            stage_context.requirement_facts,
            role_variant,
        )
        scene_guidance = stage_context.style_guidance if role_variant == "scene_board" else None
        if scene_guidance is not None and scene_guidance.role != "scene":
            raise _error("node_prompt_context_stale", "Scene style guidance has the wrong role.")
        projected_style = _aesthetic_style_projection(
            scene_guidance.role_guidance
            if scene_guidance is not None
            else stage_context.style_projection,
            role_variant=role_variant,
        )
        response_locale = stage_context.requirement_facts.get("response_locale")
        resolved_context_blocks = context_blocks or _default_context_blocks(
            requirement_revision_id=requirement_revision_id,
            requirement_revision_no=requirement_revision_no,
            requirement_facts=projected_requirements,
            selected_direction=selected_direction,
            user_prompt=user_prompt,
            style_projection=stage_context.style_projection
            if scene_guidance is not None
            else projected_style,
            world_view_projection=projected_world_view,
            document_revisions=document_revisions,
            bindings=projected_bindings,
        )
        world_view_block_id = next(
            (item.block_id for item in resolved_context_blocks if item.source_kind == "world_view"),
            None,
        )
        is_video_role = role_variant in {"video_segment", "free_video"}
        representation = (
            resolve_video_representation_mode(
                explicit_control=(explicit_controls or {}).get("video_representation_mode"),
                skill_mode=(
                    (style_parameters or {}).get("video_representation_mode")
                    or stage_context.video_representation_mode
                ),
                skill_source_id=(
                    stage_context.video_representation_source_id
                    or (style_parameters or {}).get("video_representation_source_id")
                    or "video-skill"
                ),
                identity_safety_decision=stage_context.requirement_facts.get(
                    "identity_safety_decision"
                ),
            )
            if is_video_role
            else None
        )
        try:
            brand_decisions = project_brand_production_context(
                stage_context.brand_decisions, role=role_variant
            )
        except BrandProductionContextBudgetError as error:
            raise _error(
                "node_prompt_context_too_large",
                "The role-specific Brand context exceeds its safe input budget.",
            ) from error
        return RolePromptPreparationContextV2(
            brand_decisions=brand_decisions,
            workflow_id=node.workflow_id,
            node_id=node.node_id,
            node_revision=node.revision,
            role_variant=role_variant,
            requirement_revision_id=requirement_revision_id,
            requirement_revision_no=requirement_revision_no,
            occurrence_id=occurrence_id,
            character_phase=character_phase,
            character_identity_projection=character_identity_projection,
            scene_environment_projection=scene_environment_projection,
            product_identity_projection=product_identity_projection,
            scene_projection_required=not (
                role_variant == "scene_board"
                and scene_environment_projection is None
                and allow_uninitialized_scene
            ),
            requirement_facts=projected_requirements,
            document_revisions=document_revisions,
            selected_direction=selected_direction,
            user_prompt=user_prompt,
            response_locale=(response_locale if isinstance(response_locale, str) else "und"),
            prior_editable_prompt=_prior_image_prompt(node, role_variant),
            internal_skill_ref=stage_context.internal_skill_ref,
            style_projection=projected_style,
            global_style_guidance=(
                scene_guidance.global_guidance if scene_guidance is not None else None
            ),
            style_projection_digest=(
                _prefixed_digest(stage_context.style_projection or "")
                if role_variant == "scene_board"
                else None
            ),
            world_view_projection=projected_world_view,
            world_view_appearance_only=world_view_appearance_only,
            bindings=projected_bindings,
            binding_digest=(
                _prefixed_digest([item.model_dump(mode="json") for item in projected_bindings])
                if role_variant == "scene_board"
                else None
            ),
            explicit_controls=explicit_controls or {},
            bound_text_controls=bound_text_controls,
            node_parameters={
                **({"generate_subtitles": True} if is_video_role else {}),
                **{
                    key: value
                    for key, value in node.parameters.items()
                    if role_variant != "character_turnaround" or key != "model_ref"
                },
                **(
                    {"model_ref": turnaround_model_ref}
                    if role_variant == "character_turnaround"
                    and turnaround_model_ref == IMAGE25_TURNAROUND_MODEL_REF
                    else {}
                ),
                **(
                    {"scene_asset_kind": node.structured_content.get("scene_asset_kind")}
                    if role_variant == "scene_board"
                    and node.structured_content.get("scene_asset_kind") is not None
                    else {}
                ),
            },
            storyboard_parameters=storyboard_parameters or {},
            storyboard_projection=_storyboard_projection(node, stage_context, role_variant),
            style_parameters=style_parameters or {},
            installation_parameters=installation_parameters or {},
            context_blocks=resolved_context_blocks,
            world_view_block_id=world_view_block_id,
            video_representation_mode=(
                representation.mode
                if representation is not None and representation.source != "platform_default"
                else None
            ),
            style_expression=(
                VideoStyleExpressionV2(
                    allows_meme_captions=stage_context.allows_meme_captions,
                    allows_comedic_sound_effects=stage_context.allows_comedic_sound_effects,
                )
                if is_video_role
                and (
                    stage_context.allows_meme_captions or stage_context.allows_comedic_sound_effects
                )
                else None
            ),
            video_representation_source=(
                representation.source if role_variant in {"video_segment", "free_video"} else None
            ),
            video_representation_source_id=(
                representation.source_id if representation is not None else None
            ),
            video_representation_digest=(
                representation.digest if role_variant in {"video_segment", "free_video"} else None
            ),
            identity_safety_decision=(
                representation.identity_safety_decision
                if role_variant in {"video_segment", "free_video"}
                else None
            ),
            identity_safety_digest=(
                representation.identity_safety_digest
                if role_variant in {"video_segment", "free_video"}
                else None
            ),
            model_policy_revision=model_policy_revision,
            created_at=datetime.now(timezone.utc),
        )


class RolePromptParameterResolver:
    """Resolve provider-neutral parameters with fixed, auditable precedence."""

    def resolve(
        self,
        context: RolePromptPreparationContextV2,
        recipe: RolePromptRecipeRegistration,
        *,
        model_capability: dict[str, JsonValue] | None = None,
    ) -> tuple[ResolvedNodeParameterV2, ...]:
        resolved: dict[str, ResolvedNodeParameterV2] = {}
        sources = (
            (
                "explicit_user",
                context.explicit_controls,
                context.requirement_revision_id,
                context.requirement_revision_no,
            ),
            ("node_parameter", context.node_parameters, context.node_id, context.node_revision),
            (
                "storyboard_plan",
                context.storyboard_parameters,
                "storyboard_plan",
                _document_revision(context, "storyboard_plan"),
            ),
            ("style_advice", context.style_parameters, "style_projection", None),
            (
                "installation_default",
                context.installation_parameters,
                "installation_policy",
                context.model_policy_revision,
            ),
        )
        for name in recipe.parameter_names:
            if "size" in recipe.parameter_names and name in {"size", "aspect_ratio"}:
                # Image dimensions default to auto. Only a saved node selection
                # sets output dimensions; campaign, style and shot ratios remain
                # prompt context and must not silently replace the size control.
                if name in context.node_parameters:
                    resolved[name] = ResolvedNodeParameterV2(
                        name=name,
                        value=_validate_parameter(
                            name, context.node_parameters[name], context.role_variant
                        ),
                        source_kind="node_parameter",
                        source_id=context.node_id,
                        source_revision=context.node_revision,
                    )
                continue
            if name == "video_representation_mode" and context.video_representation_mode:
                source_kind = (
                    "explicit_user"
                    if context.video_representation_source == "explicit_user"
                    else "style_advice"
                )
                resolved[name] = ResolvedNodeParameterV2(
                    name=name,
                    value=context.video_representation_mode,
                    source_kind=cast(RoleParameterSourceKindV2, source_kind),
                    source_id=(
                        context.requirement_revision_id
                        if source_kind == "explicit_user"
                        else (context.video_representation_source_id or "video-skill")
                    ),
                    source_revision=(
                        context.requirement_revision_no if source_kind == "explicit_user" else None
                    ),
                )
                continue
            explicit = context.explicit_controls.get(name)
            if explicit is not None:
                resolved[name] = ResolvedNodeParameterV2(
                    name=name,
                    value=_validate_parameter(name, explicit, context.role_variant),
                    source_kind="explicit_user",
                    source_id=context.requirement_revision_id,
                    source_revision=context.requirement_revision_no,
                )
                continue
            bound = next(
                (item for item in context.bound_text_controls if item.name == name),
                None,
            )
            if bound is not None:
                resolved[name] = ResolvedNodeParameterV2(
                    name=name,
                    value=_validate_parameter(name, bound.value, context.role_variant),
                    source_kind="bound_text",
                    source_id=bound.source_node_id,
                    source_revision=bound.source_node_revision,
                )
                continue
            for source_kind, values, source_id, source_revision in sources:
                if name not in values:
                    continue
                value = _validate_parameter(name, values[name], context.role_variant)
                resolved[name] = ResolvedNodeParameterV2(
                    name=name,
                    value=value,
                    source_kind=cast(RoleParameterSourceKindV2, source_kind),
                    source_id=source_id,
                    source_revision=source_revision,
                )
                break
        if (
            "size" in recipe.parameter_names
            and "aspect_ratio" in resolved
            and "size" not in resolved
        ):
            resolved["size"] = _resolve_image_size(
                resolved["aspect_ratio"],
                model_capability or {},
            )
        return tuple(resolved[name] for name in recipe.parameter_names if name in resolved)


def _role_requirement_facts(
    facts: dict[str, JsonValue],
    role_variant: RolePromptVariantV2,
) -> dict[str, JsonValue]:
    prefixes = _ROLE_REQUIREMENT_PREFIXES[role_variant]
    global_fields = (
        _SCENE_GLOBAL_REQUIREMENT_FIELDS
        if role_variant == "scene_board"
        else _GLOBAL_REQUIREMENT_FIELDS
    )
    projected = {
        key: value
        for key, value in sorted(facts.items())
        if (key in global_fields or key.startswith(prefixes))
        and key not in {"character_occurrences", "character_roster"}
    }
    return projected


def _storyboard_projection(
    node: CanvasNodeV2,
    stage_context: StageAuthoringContextV1,
    role_variant: RolePromptVariantV2,
) -> StoryboardGridAuthoringContextV2 | None:
    if role_variant not in {"storyboard_grid", "video_segment"}:
        return None
    excerpts = tuple(
        item
        for item in stage_context.working_document_excerpts
        if item.document_kind == "storyboard_production_plan"
    )
    if not excerpts:
        return None
    sequence_id = node.metadata.get("source_sequence_id")
    document_id = node.metadata.get("source_agent_document_id")
    if len(excerpts) != 1:
        raise _error("node_prompt_context_stale", "Storyboard context requires one exact sequence.")
    excerpt = excerpts[0]
    segments = excerpt.content.get("segments")
    if (
        excerpt.document_id != document_id
        or excerpt.selector != f"sequence:{sequence_id}"
        or not isinstance(segments, list)
        or len(segments) != 1
        or not isinstance(segments[0], dict)
        or segments[0].get("sequence_id") != sequence_id
    ):
        raise _error("node_prompt_context_stale", "Storyboard context does not match its Node.")
    try:
        return StoryboardGridAuthoringContextV2(
            workflow_id=node.workflow_id,
            plan_document_id=excerpt.document_id,
            plan_revision=excerpt.revision,
            plan_content_digest=excerpt.content_digest,
            sequence=segments[0],
            rows=excerpt.content.get("rows", []),
            response_locale=stage_context.requirement_facts.get("response_locale", "und"),
            style_excerpt=stage_context.style_projection,
        )
    except ValidationError as error:
        raise _error(
            "node_prompt_context_stale", "Storyboard sequence context is invalid."
        ) from error


def _aesthetic_style_projection(
    value: str | None,
    *,
    role_variant: RolePromptVariantV2,
) -> str | None:
    if value is None:
        return None
    retained = []
    for line in value.splitlines():
        lowered = line.casefold()
        # Strip explicit parameter assignments, not prose such as "ordinary-size".
        # Removing one line of multiline advice can invert its remaining condition.
        if any(
            re.match(rf"\s*(?:[-*]\s*)?{re.escape(field)}\s*[:=]", lowered)
            for field in _STYLE_CONTROL_FIELDS
        ):
            continue
        if role_variant in {"character_main", "character_turnaround"} and any(
            term in lowered
            for term in (
                "photorealistic",
                "photo-realistic",
                "live action",
                "live-action",
                "group portrait",
                "whole cast",
                "text label",
                "labels",
            )
        ):
            continue
        if line.strip():
            retained.append(line.strip())
    return "\n".join(retained) or None


def _prior_image_prompt(node: CanvasNodeV2, role_variant: RolePromptVariantV2) -> str | None:
    """Expose only the same Node's verified creative presentation as baseline data."""

    if node.node_type != "image" or role_variant == "storyboard_grid":
        return None
    presentation = node.prompt_presentation
    if (
        presentation is None
        or presentation.source == "deterministic_projection"
        or presentation.revision > node.revision
        or presentation.prompt_digest
        != f"sha256:{sha256(presentation.text.encode('utf-8')).hexdigest()}"
    ):
        return None
    return presentation.text


def _authoring_user_prompt(node: CanvasNodeV2) -> str | None:
    prompt = node.generation_prompt
    if not prompt:
        return None
    authored_prompt = (
        without_managed_video_subtitles(prompt) if node.node_type == "video" else prompt
    )
    presentation = node.prompt_presentation
    if presentation is not None:
        if presentation.source == "user_edited":
            return authored_prompt or None
        if (
            presentation.text == prompt
            and presentation.prompt_digest == f"sha256:{sha256(prompt.encode('utf-8')).hexdigest()}"
        ):
            return None
    prepared_digest = node.metadata.get("prompt_digest")
    if (
        node.metadata.get("prompt_recipe_id")
        and isinstance(prepared_digest, str)
        and prepared_digest == sha256(prompt.encode("utf-8")).hexdigest()
    ):
        return None
    return authored_prompt or None


def character_identity_projection_from_node(
    node: CanvasNodeV2,
    *,
    occurrence_id: str | None = None,
    source_asset_id: str | None = None,
    source_asset_version_id: str | None = None,
    allow_uninitialized_main: bool = False,
) -> CharacterIdentityAuthorityProjectionV1 | None:
    """Project only explicit structured Character Main authority."""

    content = node.structured_content
    facets = {
        name: content.get(name)
        for name in (
            "face_and_hair",
            "silhouette_and_proportions",
            "wardrobe",
            "accessories",
            "gender_presentation",
        )
    }
    if (
        allow_uninitialized_main
        and node.metadata.get("character_phase") == "main"
        and node.output_asset_id is None
        and not node.metadata.get("prompt_recipe_id")
        and node.prompt_preparation.brief_digest is None
        and all(value is None for value in facets.values())
    ):
        return None
    identity = content.get("subject_identity")
    if (
        not isinstance(identity, str)
        or not identity.strip()
        or any(value is None for value in facets.values())
    ):
        raise _error(
            "character_parent_identity_projection_invalid",
            "Character Main lacks complete typed identity authority.",
        )
    try:
        return CharacterIdentityAuthorityProjectionV1.build(
            source_node_id=node.node_id,
            source_node_revision=node.revision,
            source_asset_id=(source_asset_id if source_asset_version_id is not None else None),
            source_asset_version_id=source_asset_version_id,
            occurrence_id=occurrence_id or str(node.metadata.get("occurrence_id") or "unknown"),
            identity=identity,
            human_face=content.get("human_face"),
            **facets,
        )
    except ValidationError as error:
        raise _error(
            "character_parent_identity_projection_invalid",
            "Character Main typed identity authority is invalid.",
        ) from error


def scene_environment_projection_from_node(
    node: CanvasNodeV2,
    *,
    allow_uninitialized_seed: bool = False,
    prefer_persisted: bool = False,
) -> SceneEnvironmentProjectionV1 | None:
    """Project typed environment fields without parsing narrative text."""

    if prefer_persisted:
        persisted = node.metadata.get("scene_environment_projection")
        if isinstance(persisted, dict):
            try:
                projection = SceneEnvironmentProjectionV1.model_validate(persisted)
            except ValidationError as error:
                raise _error(
                    "scene_environment_projection_invalid",
                    "Scene Main persisted environment authority is invalid.",
                ) from error
            if projection.source_node_id != node.node_id:
                raise _error(
                    "scene_environment_projection_invalid",
                    "Scene Main persisted environment authority has the wrong source.",
                )
            return projection

    content = node.structured_content
    if (
        allow_uninitialized_seed
        and node.output_asset_id is None
        and not node.metadata.get("prompt_recipe_id")
        and node.prompt_preparation.brief_digest is None
        and not isinstance(content.get("panels"), list)
        and not content.get("explicit_entity_reference_ids")
        and not content.get("action_references")
        and content.get("no_narrative_progression") is not False
    ):
        return None
    identity = _required_text(content.get("scene_identity")) or _required_text(node.summary_prompt)
    summary = _required_text(content.get("environment_summary")) or identity
    if not identity or not summary:
        raise _error(
            "scene_environment_projection_invalid",
            "Scene source lacks typed environment authority.",
        )
    panels = content.get("panels")
    views: list[SceneEnvironmentViewV1] = []
    if isinstance(panels, list):
        for panel in panels:
            if not isinstance(panel, dict):
                continue
            zone = _required_text(panel.get("view_or_zone"))
            details = _required_text(panel.get("spatial_description"))
            if zone and details:
                views.append(
                    SceneEnvironmentViewV1(
                        view_or_zone=zone,
                        spatial_details=details,
                        allowed_environment_elements=(),
                    )
                )
    if not views:
        raise _error(
            "scene_environment_projection_invalid",
            "Authored Scene source lacks explicit environment views.",
        )
    lighting = _required_text(content.get("lighting"))
    materials = _required_text(content.get("materials"))
    if lighting is None or materials is None:
        raise _error(
            "scene_environment_projection_invalid",
            "Authored Scene source lacks explicit lighting or materials.",
        )
    spatial_logic = summary
    first_view = views[0]
    suffix = f" View: {first_view.view_or_zone}."
    if first_view.spatial_details.endswith(suffix):
        spatial_logic = first_view.spatial_details[: -len(suffix)].rstrip()
    atmosphere = summary
    if spatial_logic and summary.startswith(spatial_logic):
        atmosphere = summary[len(spatial_logic) :].strip() or spatial_logic
    return SceneEnvironmentProjectionV1.build(
        source_node_id=node.node_id,
        source_node_revision=node.revision,
        environment_identity=identity,
        spatial_logic=spatial_logic,
        lighting=lighting,
        materials=materials,
        atmosphere=atmosphere,
        views=tuple(views[:9]),
        entity_references=tuple(
            str(item) for item in content.get("explicit_entity_reference_ids", ())
        ),
        action_references=tuple(str(item) for item in content.get("action_references", ())),
        environment_only=content.get("no_narrative_progression") is not False,
    )


def product_identity_projection_from_node(
    node: CanvasNodeV2,
) -> ProductIdentityAuthorityProjectionV1 | None:
    """Project only explicit structured Product Main identity authority."""

    if selected_reference_facts(node):
        return ProductIdentityAuthorityProjectionV1.build(
            source_node_id=node.node_id,
            source_node_revision=node.revision,
            subject_identity="The product in the selected reference image",
            design_summary=SELECTED_REFERENCE_APPEARANCE,
        )
    subject_identity = _required_text(node.structured_content.get("subject_identity"))
    design_summary = _required_text(node.structured_content.get("design_summary"))
    if subject_identity is None or design_summary is None:
        return None
    return ProductIdentityAuthorityProjectionV1.build(
        source_node_id=node.node_id,
        source_node_revision=node.revision,
        subject_identity=subject_identity,
        design_summary=design_summary,
    )


def _required_text(value: object) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _validate_parameter(
    name: str,
    value: JsonValue,
    role_variant: RolePromptVariantV2,
) -> JsonValue:
    if name == "duration_seconds":
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
            raise _parameter_error()
        if role_variant in {"video_segment", "free_video"} and value > 15:
            raise _parameter_error()
        return value
    if name == "aspect_ratio":
        if not isinstance(value, str) or _ASPECT_RATIO.fullmatch(value) is None:
            raise _parameter_error()
        return value
    if name == "resolution":
        if not isinstance(value, str) or not value.strip():
            raise _parameter_error()
        return value.strip()
    if name == "size":
        if value == "auto":
            return value
        if not isinstance(value, str) or _SIZE.fullmatch(value) is None:
            raise _parameter_error()
        return value
    if name == "audio_mode":
        if value not in {"none", "bgm_only", "full"}:
            raise _parameter_error()
        return value
    if name == "generate_audio":
        if not isinstance(value, bool):
            raise _parameter_error()
        return value
    return value


def _resolve_image_size(
    aspect: ResolvedNodeParameterV2,
    capability: dict[str, JsonValue],
) -> ResolvedNodeParameterV2:
    match = _ASPECT_RATIO.fullmatch(str(aspect.value))
    if match is None:
        raise _parameter_error()
    ratio_width = int(match.group("width"))
    ratio_height = int(match.group("height"))
    max_width = _positive_int(capability.get("max_width"), default=1024)
    max_height = _positive_int(capability.get("max_height"), default=1024)
    width = max_width
    height = round(width * ratio_height / ratio_width)
    if height > max_height:
        height = max_height
        width = round(height * ratio_width / ratio_height)
    return ResolvedNodeParameterV2(
        name="size",
        value=f"{width}x{height}",
        source_kind=aspect.source_kind,
        source_id=aspect.source_id,
        source_revision=aspect.source_revision,
    )


def _positive_int(value: JsonValue | None, *, default: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        return default
    return value


def _document_revision(context: RolePromptPreparationContextV2, key: str) -> int | None:
    return context.document_revisions.get(key)


def _parameter_error() -> V2PersistenceError:
    return _error(
        "node_prompt_parameter_conflict",
        "A role prompt parameter conflicts with its canonical contract.",
    )


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="role_prompt_context_projector")


def _default_context_blocks(
    *,
    requirement_revision_id: str,
    requirement_revision_no: int,
    requirement_facts: dict[str, JsonValue],
    selected_direction: str | None,
    user_prompt: str | None,
    style_projection: str | None,
    world_view_projection: str | None,
    document_revisions: dict[str, int],
    bindings: tuple[RoleBindingSnapshotV2, ...],
) -> tuple[RolePromptContextBlockV2, ...]:
    blocks: list[RolePromptContextBlockV2] = []

    def add(
        *,
        block_id: str,
        source_kind: str,
        source_id: str,
        value: object,
        ownership: str,
        precedence: int,
        disposition: str = "preserve",
    ) -> None:
        digest = _prefixed_digest(value)
        blocks.append(
            RolePromptContextBlockV2(
                block_id=block_id,
                source_kind=source_kind,  # type: ignore[arg-type]
                source_id=source_id,
                source_digest=digest,
                ownership=ownership,  # type: ignore[arg-type]
                precedence=precedence,
                effective_constraints_digest=digest,
                disposition=disposition,  # type: ignore[arg-type]
            )
        )

    add(
        block_id=f"requirements:{requirement_revision_id}:{requirement_revision_no}",
        source_kind="requirements",
        source_id=f"{requirement_revision_id}:{requirement_revision_no}",
        value=requirement_facts,
        ownership="compiler",
        precedence=0,
    )
    if selected_direction:
        add(
            block_id="selected-direction",
            source_kind="selected_direction",
            source_id="selected_direction",
            value=selected_direction,
            ownership="compiler",
            precedence=1,
        )
    if user_prompt:
        add(
            block_id="user-prompt",
            source_kind="user_prompt",
            source_id="user_prompt",
            value=user_prompt,
            ownership="user",
            precedence=2,
        )
    if style_projection:
        add(
            block_id="style-projection",
            source_kind="style",
            source_id="style_projection",
            value=style_projection,
            ownership="unknown",
            precedence=3,
        )
    if world_view_projection:
        world_digest = _prefixed_digest(world_view_projection)
        add(
            block_id=f"world_view:{world_digest[7:39]}",
            source_kind="world_view",
            source_id=f"world_view:{world_digest[7:39]}",
            value=world_view_projection,
            ownership="unknown",
            precedence=4,
            disposition="retain_unknown",
        )
    if document_revisions:
        add(
            block_id="documents",
            source_kind="documents",
            source_id="documents",
            value=document_revisions,
            ownership="compiler",
            precedence=5,
        )
    if bindings:
        add(
            block_id="bindings",
            source_kind="bindings",
            source_id="bindings",
            value=[item.model_dump(mode="json") for item in bindings],
            ownership="compiler",
            precedence=6,
        )
    return tuple(sorted(blocks, key=lambda item: (item.precedence, item.block_id)))


def _prefixed_digest(value: object) -> str:
    payload = json.dumps(
        value,
        ensure_ascii=True,
        separators=(",", ":"),
        sort_keys=True,
        default=lambda item: item.model_dump(mode="json"),
    )
    return f"sha256:{sha256(payload.encode('utf-8')).hexdigest()}"
