"""Central versioned provider prompt compilation for Agent Canvas media roles."""

from __future__ import annotations

from app.services.agent_canvas_selected_reference import SELECTED_REFERENCE_APPEARANCE

from app.core.storyboard_layout import storyboard_layout_name

from app.services.agent_canvas_image_presentation import (
    AUTHORED_IMAGE_PRESENTATION,
    DEFAULT_IMAGE_OVERLAYS,
    SCENE_ENVIRONMENT_PRESENTATION,
    SCENE_ENVIRONMENT_EXCLUSIONS,
)

import hashlib
import json
import logging
from collections.abc import Mapping
from dataclasses import dataclass

from pydantic import ValidationError

from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import CanvasNodeV2
from app.schemas.agent_canvas_ad_media import (
    AdMediaRoleContractV2,
    AdReferenceBundleV2,
    BgmContentV2,
    CharacterDesignAssetContentV2,
    CompiledProviderPromptV2,
    ProviderReferenceInstructionV1,
    ResolvedAdReferenceV2,
    DesignAssetContentV2,
    SceneDesignBoardContentV2,
    StoryboardGridContentV2,
    StoryboardPanelV2,
    VideoSegmentContentV2,
    VisualStyleContractV2,
    resolve_visual_style,
)
from app.schemas.agent_canvas_codex import CODEX_MAX_FULL_PROMPT_CHARACTERS
from app.schemas.agent_canvas_world_setting import WorldSettingContextEnvelopeV2
from app.schemas.agent_canvas_prompt_assertion import ProviderPromptAssertionEvidenceV1
from app.schemas.agent_canvas_reference_conditioning import ReferenceConditioningPlanV1
from app.services.agent_canvas_ad_media import AdMediaRoleRegistry
from app.services.agent_canvas_prompt_projection_lag import projection_consistency
from app.services.agent_canvas_character_reference_prompt_policy import (
    CHARACTER_IDENTITY_SCOPE,
    CHARACTER_TURNAROUND_FRAMING,
    CharacterReferencePromptPolicy,
)
from app.services.agent_canvas_creative_direction import CreativeDirectionService
from app.services.agent_canvas_execution_mode import has_managed_prompt_preparation
from app.services.agent_canvas_role_prompt_compiler import (
    role_prompt_text_violation,
)
from app.services.agent_canvas_prompt_assertion_policy import (
    PromptAssertionEvidenceValidator,
    PromptAssertionPolicyRegistry,
    node_allows_comedic_sound_effects,
)
from app.services.agent_canvas_reference_semantics import (
    compile_provider_reference_instruction,
)


logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class AgentCanvasPromptRegistration:
    semantic_role: str
    registry_ref: str
    boundary: str
    negative_boundary: str
    registry_digest: str


_ROLE_BOUNDARIES = {
    "product": (
        "Render one product identity with exact geometry, materials, marks, and proportions.",
        "Do not add people or a narrative environment unless explicitly declared.",
    ),
    "prop": (
        "Render one prop identity and material design in the authored presentation.",
        DEFAULT_IMAGE_OVERLAYS,
    ),
    "character": (
        "Render one character identity, wardrobe and silhouette in the authored presentation.",
        "Do not add product placement or a narrative scene unless explicitly declared.",
    ),
    "scene": (
        "Render one consistent environment as a complete 3x3 spatial design board.",
        "Keep the authored views within the same environment. " + DEFAULT_IMAGE_OVERLAYS,
    ),
    "storyboard_sequence": (
        "Render one complete storyboard image using the authored grid layout. "
        "Keep all distinct frames in strict reading order with consistent "
        "identities, world details, visual style, and narrative continuity. "
        "Preserve non-dialogue authored text and original product marks. "
        "Do not render spoken dialogue as subtitles, speech bubbles or quoted lines in the grid. "
        "Allow packaging print, logos, environmental signs and other authored non-dialogue text "
        "at the approved story moment; text permission does not advance a product or brand reveal.",
        DEFAULT_IMAGE_OVERLAYS,
    ),
    "storyboard_video": (
        "Render one video segment from the written story beats, using the bound storyboard grid as loose guidance.",
        "Do not generate background music; preserve declared dialogue, ambience, and effects.",
    ),
    "bgm": (
        "Render one instrumental background music track.",
        "No vocals, lyrics, speech, or spoken words.",
    ),
    "general_image": (
        "Render one image from the saved Node prompt.",
        "Do not add undeclared identities or text.",
    ),
    "general_video": (
        "Render one video from the saved Node prompt and explicit Bindings.",
        "Do not add background music unless the prompt explicitly requests it.",
    ),
    "general_audio": (
        "Render one audio asset from the saved Node prompt.",
        "Do not add undeclared speech or lyrics.",
    ),
}
_SCENE_MAIN_BOUNDARIES = (
    "Render one single full-frame image of the scene's primary location.",
    "Do not compose a grid, contact sheet, storyboard, or multiple views.",
)
_STYLE_ROLE_BY_SEMANTIC_ROLE = {
    "product": "product",
    "prop": "prop",
    "character": "character",
    "scene": "scene",
    "storyboard_sequence": "storyboard",
    "storyboard_video": "video",
    "bgm": "bgm",
    "general_image": "quick_media",
    "general_video": "quick_media",
    "general_audio": "quick_media",
}
_WORLD_SETTING_ROLE_LABEL = {
    "product": "Product",
    "prop": "Prop",
    "character": "Character",
    "scene": "Scene",
    "storyboard": "Storyboard",
    "video": "Video",
    "bgm": "BGM",
}


def list_agent_canvas_prompt_registrations() -> tuple[AgentCanvasPromptRegistration, ...]:
    return tuple(
        _registration(role, boundary, negative)
        for role, (boundary, negative) in _ROLE_BOUNDARIES.items()
    )


class AgentCanvasProviderPromptCompiler:
    """Compile deterministic role prompts without an LLM or sibling context."""

    def __init__(self, roles: AdMediaRoleRegistry | None = None) -> None:
        self._roles = roles or AdMediaRoleRegistry()
        self._registrations = {
            item.semantic_role: item for item in list_agent_canvas_prompt_registrations()
        }

    def compile(
        self,
        node: CanvasNodeV2,
        role_contract: AdMediaRoleContractV2,
        reference_bundle: AdReferenceBundleV2,
        *,
        creative_direction_projection: Mapping[str, object] | None = None,
        world_setting: WorldSettingContextEnvelopeV2 | None = None,
        codex: bool = False,
    ) -> CompiledProviderPromptV2:
        reference_only = (
            node.semantic_role in {"general_image", "general_video", "general_audio"}
            and not has_managed_prompt_preparation(node)
            and bool(reference_bundle.references)
        )
        if not str(node.generation_prompt or "").strip() and not reference_only:
            raise _error(
                "node_prompt_empty",
                "A media Node requires a saved generation prompt before provider preparation.",
            )
        _validate_editable_prompt_authority(node)
        if node.semantic_role == "scene":
            scene_policy = PromptAssertionPolicyRegistry().resolve_for_video_audio(
                "adcraft.agent_canvas.scene_board",
                "1",
                native_audio_required=False,
                policy_version=(
                    node.prompt_preparation.assertion_evidence.policy_version
                    if node.prompt_preparation.assertion_evidence is not None
                    else None
                ),
                scene_asset_kind=(
                    node.structured_content.get("scene_asset_kind")
                    or node.parameters.get("scene_asset_kind")
                ),
            )
            # The compiler's exact canonical block is trusted constraint text,
            # not authored scene content. Keep it in the provider payload and
            # its evidence checks, while validating every other character.
            authored_scene_text = str(node.generation_prompt).replace(
                scene_policy.assertion_block, "\n"
            )
            violation = role_prompt_text_violation(
                "scene_board",
                authored_scene_text,
                field_path="generation_prompt",
            )
            if violation is not None:
                logger.warning(
                    "%s",
                    json.dumps(
                        {
                            "event": "role_prompt_soft_violation",
                            **violation.model_dump(mode="json"),
                            "call_site": "provider_submission",
                            "node_id": node.node_id,
                            "workflow_id": node.workflow_id,
                        },
                        sort_keys=True,
                    ),
                )
        if role_contract.semantic_role != node.semantic_role:
            raise _error(
                "provider_prompt_contract_failed",
                "Node role does not match the prompt contract.",
            )
        registration = self._registrations.get(node.semantic_role)
        if registration is None:
            raise _error(
                "provider_prompt_contract_failed",
                "Provider prompt registration is missing.",
            )
        assertion_evidence = None
        preparation = node.prompt_preparation
        if preparation.role_variant is not None or preparation.recipe_id is not None:
            if preparation.recipe_id is None or preparation.recipe_version is None:
                raise _error(
                    "node_prompt_assertion_contract_invalid",
                    "Guided prompt recipe identity is incomplete.",
                )
            evidence = preparation.assertion_evidence
            if evidence is None:
                raise _error(
                    "node_prompt_assertion_evidence_missing",
                    "Current prompt assertion evidence is required.",
                )
            native_audio_required = (
                any(
                    item.name == "generate_audio" and item.value is True
                    for item in preparation.parameter_origins
                )
                or node.parameters.get("generate_audio") is True
            )
            policy = PromptAssertionPolicyRegistry().resolve_for_video_audio(
                preparation.recipe_id,
                preparation.recipe_version,
                native_audio_required=native_audio_required,
                policy_version=evidence.policy_version,
                allows_comedic_sound_effects=node_allows_comedic_sound_effects(node),
                scene_asset_kind=(
                    node.structured_content.get("scene_asset_kind")
                    or node.parameters.get("scene_asset_kind")
                    if preparation.role_variant == "scene_board"
                    else None
                ),
            )
            PromptAssertionEvidenceValidator().validate_preparation(
                policy=policy,
                prompt_digest=hashlib.sha256(
                    str(node.generation_prompt).encode("utf-8")
                ).hexdigest(),
                evidence=evidence,
                current_sources=evidence.source_snapshots,
                current_document_revisions=evidence.document_revisions,
                current_sequence_id=evidence.sequence_id,
            )
            if str(node.generation_prompt).count(policy.assertion_block) != 1:
                raise _error(
                    "node_prompt_assertion_contract_invalid",
                    "Canonical prompt assertion block is missing or duplicated.",
                )
            if (
                node.metadata.get("prompt_assertion_policy_ref") != policy.policy_ref
                or node.metadata.get("prompt_assertion_policy_digest") != policy.policy_digest
                or node.metadata.get("prompt_assertion_evidence_digest") != evidence.evidence_digest
                or not _reference_evidence_matches(evidence.source_snapshots, reference_bundle)
            ):
                raise _error(
                    "node_prompt_assertion_contract_invalid",
                    "Prompt assertion evidence does not match provider input authority.",
                )
            if preparation.role_variant == "character_turnaround":
                projection_digest = preparation.character_identity_projection_digest
                if (
                    projection_digest is None
                    or evidence.character_identity_projection_digest != projection_digest
                    or node.structured_content.get("identity_projection_digest")
                    != projection_digest
                ):
                    raise _error(
                        "character_parent_identity_projection_invalid",
                        "Character Turnaround projection evidence is missing or stale.",
                    )
            if preparation.role_variant == "scene_board":
                projection_digest = preparation.scene_environment_projection_digest
                if (
                    projection_digest is None
                    or evidence.scene_environment_projection_digest != projection_digest
                    or node.structured_content.get("environment_projection_digest")
                    != projection_digest
                ):
                    raise _error(
                        "scene_environment_projection_invalid",
                        "Scene environment projection evidence is missing or stale.",
                    )
        if creative_direction_projection is not None:
            CreativeDirectionService().validate_role_projection(
                _STYLE_ROLE_BY_SEMANTIC_ROLE[node.semantic_role],
                creative_direction_projection,
            )
        if world_setting is not None:
            expected_audience = _STYLE_ROLE_BY_SEMANTIC_ROLE[node.semantic_role]
            if world_setting.target_audience != expected_audience:
                raise _error(
                    "world_setting_context_audience_invalid",
                    "World Setting context audience does not match the target role.",
                )
        try:
            structured_payload = {
                key: value
                for key, value in node.structured_content.items()
                if key not in {"reference_style_policy", "reference_conditioning_plan"}
            }
            structured = self._roles.validate_structured_content(
                node.semantic_role,
                structured_payload,
            )
        except V2PersistenceError as error:
            if node.semantic_role in {"storyboard_video", "general_video"} and (
                "style" in node.structured_content
            ):
                raise _error(
                    "provider_prompt_style_contract_invalid",
                    "Video style contract is invalid before provider dispatch.",
                ) from error
            raise
        if (
            isinstance(structured, SceneDesignBoardContentV2)
            and structured.scene_asset_kind == "main"
        ):
            registration = _registration("scene", *_SCENE_MAIN_BOUNDARIES)
        style = _style_from_content(
            node,
            structured,
            creative_direction_projection=creative_direction_projection,
        )
        character_policy = (
            CharacterReferencePromptPolicy().compile(structured)
            if isinstance(structured, CharacterDesignAssetContentV2)
            else None
        )
        creative_prompt = node.generation_prompt or node.summary_prompt or ""
        character_boundary = character_policy.positive_boundary if character_policy else ""
        if CHARACTER_TURNAROUND_FRAMING in creative_prompt:
            character_boundary = character_boundary.replace(CHARACTER_TURNAROUND_FRAMING, "")
        is_product = node.semantic_role == "product"
        product_multiview = (
            is_product
            and isinstance(structured, DesignAssetContentV2)
            and structured.asset_kind == "multi_view"
        )
        body = (
            _render_product_identity(structured, creative_prompt)
            if is_product and isinstance(structured, DesignAssetContentV2)
            else _render_content(structured, generation_prompt=creative_prompt)
        )
        reference_identities = _render_reference_identities(
            reference_bundle,
            target_semantic_role=node.semantic_role,
            ensure_ascii=not codex
            and node.semantic_role not in {"product", "storyboard_video", "general_video"},
            known_product_text=f"{creative_prompt}\n{body}" if is_product else "",
        )
        video_story_context = (
            _render_video_story_context(reference_bundle, f"{creative_prompt}\n{body}")
            if node.semantic_role in {"storyboard_video", "general_video"}
            and not (
                isinstance(structured, VideoSegmentContentV2)
                and structured.storyboard_content.strip()
            )
            else ""
        )
        references = "\n".join(
            f"- Image {index}: {_reference_description(item, node.semantic_role, product_multiview=product_multiview)}"
            for index, item in enumerate(reference_bundle.references, start=1)
        )
        try:
            conditioning_plan = _conditioning_plan_from_node(node)
            if conditioning_plan is not None:
                _validate_conditioning_plan(conditioning_plan, node, reference_bundle)
                reference_instructions = (_conditioning_instruction(conditioning_plan),)
            else:
                reference_instructions = tuple(
                    instruction
                    for item in reference_bundle.references
                    if (
                        instruction := item.reference_instruction
                        or compile_provider_reference_instruction(
                            reference_kind=item.reference_kind,
                            reference_purpose=item.reference_purpose,
                        )
                    )
                )
        except ValueError as error:
            raise _error(
                "provider_reference_instruction_invalid",
                "Guided reference semantics are invalid for provider delivery.",
            ) from error
        storyboard_anchor_clause = (
            _storyboard_visual_anchor_clause(reference_bundle)
            if node.semantic_role == "storyboard_sequence"
            else ""
        )
        is_video = node.semantic_role in {"storyboard_video", "general_video"}
        style_clause = (
            f"Authoritative target output style ({style.source}):\n{style.style_prompt}"
            if is_video
            else f"Visual style ({style.source}):\n{style.style_prompt}"
        )
        if (is_product or isinstance(structured, CharacterDesignAssetContentV2)) and _contains_text(
            creative_prompt, style.style_prompt
        ):
            style_clause = ""
        prompt_parts = (
            character_boundary,
            registration.boundary,
            AUTHORED_IMAGE_PRESENTATION if node.node_type == "image" else "",
            f"Creative prompt:\n{creative_prompt}",
            f"Structured role content:\n{body}" if body else "",
            reference_identities,
            "" if is_video else style_clause,
            video_story_context,
            storyboard_anchor_clause,
            (
                _render_world_setting(world_setting)
                if world_setting is not None and node.semantic_role != "character"
                else ""
            ),
            f"Explicit references:\n{references}" if references else "",
            style_clause if is_video else "",
        )
        prompt = "\n\n".join(filter(None, prompt_parts))
        if codex and len(prompt) > CODEX_MAX_FULL_PROMPT_CHARACTERS:
            # Large boards can repeat whole panels here. The assignment still pins
            # every original reference and carries its explicit instructions.
            prompt = "\n\n".join(
                part
                for part in prompt_parts
                if part and part not in (reference_identities, video_story_context)
            )
        negative = "\n".join(
            (
                character_policy.negative_boundary if character_policy is not None else "",
                registration.negative_boundary,
                *style.negative_style_constraints,
            )
        )
        registry_digest = (
            _digest(
                {
                    "role_registry_digest": registration.registry_digest,
                    "character_policy_digest": character_policy.policy_digest,
                }
            )
            if character_policy is not None
            else registration.registry_digest
        )
        if node.node_type == "image":
            registry_digest = _digest(
                {
                    "role_registry_digest": registry_digest,
                    "image_presentation_revision": 1,
                    "authored_presentation": AUTHORED_IMAGE_PRESENTATION,
                }
            )
        if is_product:
            registry_digest = _digest(
                {"role_registry_digest": registry_digest, "product_serialization_revision": 2}
            )
        if is_video:
            registry_digest = _digest(
                {
                    "role_registry_digest": registry_digest,
                    "video_narrative_serialization_revision": 2,
                }
            )
        if node.semantic_role == "scene":
            # Apply the current role boundary without rewriting historical preparation evidence.
            prompt += "\n\nScene environment boundary:\n" + SCENE_ENVIRONMENT_PRESENTATION
            prompt += "\n" + SCENE_ENVIRONMENT_EXCLUSIONS
            negative += "\n" + SCENE_ENVIRONMENT_EXCLUSIONS
            registry_digest = _digest(
                {
                    "role_registry_digest": registry_digest,
                    "scene_environment_presentation": SCENE_ENVIRONMENT_PRESENTATION,
                    "scene_environment_exclusions": SCENE_ENVIRONMENT_EXCLUSIONS,
                }
            )
        context = {
            "node_id": node.node_id,
            "node_revision": node.revision,
            "prompt_context_snapshot_id": node.prompt_context_snapshot_id,
            "role_contract_version": node.role_contract_version,
            "structured_content": node.structured_content,
            "world_setting_context": (
                {
                    "source_node_id": world_setting.source_node_id,
                    "source_node_revision": world_setting.source_node_revision,
                    "compiler_digest": world_setting.compiler_digest,
                    "context_digest": world_setting.context_digest,
                }
                if world_setting is not None
                else None
            ),
        }
        final_prompt_digest = hashlib.sha256(prompt.encode()).hexdigest()
        if preparation.assertion_evidence is not None:
            evidence = preparation.assertion_evidence
            assertion_evidence = ProviderPromptAssertionEvidenceV1(
                policy_ref=evidence.policy_ref,
                policy_version=evidence.policy_version,
                policy_digest=evidence.policy_digest,
                recipe_id=evidence.recipe_id,
                recipe_version=evidence.recipe_version,
                assertion_ids=evidence.assertion_ids,
                preparation_evidence_digest=evidence.evidence_digest,
                assertion_block_digest=evidence.assertion_block_digest,
                prepared_prompt_digest=evidence.prepared_prompt_digest,
                provider_prompt_digest=final_prompt_digest,
            )
        return CompiledProviderPromptV2(
            semantic_role=node.semantic_role,
            prompt_registry_ref=registration.registry_ref,
            prompt_registry_digest=registry_digest,
            render_context_digest=_digest(context),
            prompt_digest=final_prompt_digest,
            reference_bundle_digest=reference_bundle.bundle_digest,
            style_source=style.source,
            prompt=prompt,
            negative_prompt=negative,
            provider_parameters=_provider_parameters(node.semantic_role),
            reference_instructions=reference_instructions,
            assertion_evidence=assertion_evidence,
        )


def _reference_evidence_matches(source_snapshots, reference_bundle: AdReferenceBundleV2) -> bool:
    expected = tuple(item for item in source_snapshots if item.source_kind == "binding")
    expected_by_binding = {item.binding_id: item for item in expected}
    if None in expected_by_binding or len(expected_by_binding) != len(expected):
        return False
    actual_binding_ids: set[str] = set()
    for reference in reference_bundle.references:
        snapshot = expected_by_binding.get(reference.binding_id)
        if snapshot is None or reference.binding_id in actual_binding_ids:
            return False
        actual_binding_ids.add(reference.binding_id)
        if (
            snapshot.binding_revision != reference.binding_revision
            or snapshot.source_node_id != reference.source_node_id
            or snapshot.source_node_revision != reference.source_node_revision
            or snapshot.sequence_id != reference.source_sequence_id
        ):
            return False
        if snapshot.asset_id is not None and (
            snapshot.asset_id != reference.asset_id
            or snapshot.asset_version_id != reference.asset_version_id
        ):
            return False
    return all(
        snapshot.binding_id in actual_binding_ids
        for snapshot in expected
        if snapshot.asset_id is not None
    )


def _conditioning_plan_from_node(node: CanvasNodeV2) -> ReferenceConditioningPlanV1 | None:
    raw = node.metadata.get("prompt_reference_conditioning_plan")
    if raw is None:
        return None
    try:
        return ReferenceConditioningPlanV1.model_validate(raw)
    except ValidationError as error:
        raise _error(
            "reference_conditioning_plan_invalid",
            "Reference conditioning metadata is invalid before provider delivery.",
        ) from error


def _validate_conditioning_plan(
    plan: ReferenceConditioningPlanV1,
    node: CanvasNodeV2,
    reference_bundle: AdReferenceBundleV2,
) -> None:
    expected_role = {"character": "character_main", "scene": "scene_board"}.get(node.semantic_role)
    if expected_role != plan.target_role or len(reference_bundle.references) != 1:
        raise _error(
            "reference_conditioning_plan_invalid",
            "Conditioning plan role or reference cardinality is invalid.",
        )
    reference = reference_bundle.references[0]
    if (
        reference.display_order != plan.reference_position - 1
        or reference.binding_id != plan.provenance.binding_id
        or reference.binding_revision != plan.provenance.binding_revision
        or reference.asset_id != plan.provenance.asset_id
        or reference.asset_version_id != plan.provenance.asset_version_id
        or reference.source_node_id != plan.provenance.source_node_id
        or reference.source_node_revision != plan.provenance.source_node_revision
        or reference.reference_kind != plan.reference_kind
        or reference.reference_purpose != plan.reference_purpose
        or reference.semantic_reference_role != plan.semantic_reference_role
    ):
        raise _error(
            "reference_conditioning_plan_stale",
            "Conditioning plan does not match the current delivered reference.",
        )


def _conditioning_instruction(plan: ReferenceConditioningPlanV1):
    role_label = "Character Main" if plan.target_role == "character_main" else "Scene Main"
    protected = ", ".join(plan.protected_dimensions)
    allowed = ", ".join(plan.allowed_change_dimensions)
    override = (
        ", ".join(plan.explicit_override_dimensions)
        if plan.explicit_override_dimensions
        else "none"
    )
    return ProviderReferenceInstructionV1(
        reference_kind=plan.reference_kind,
        semantic_purpose=plan.reference_purpose,
        instruction=(
            f"Image 1 is the primary {role_label} reference. Preserve protected dimensions: "
            f"{protected}. Allowed changes: {allowed}. "
            f"Explicit structured overrides: {override}. Do not substitute an unrelated "
            "subject or environment."
        ),
    )


def _registration(
    role: str,
    boundary: str,
    negative: str,
) -> AgentCanvasPromptRegistration:
    version = 2 if role == "storyboard_sequence" else 1
    registry_ref = f"adcraft.agent_canvas.{role}.v{version}"
    return AgentCanvasPromptRegistration(
        semantic_role=role,
        registry_ref=registry_ref,
        boundary=boundary,
        negative_boundary=negative,
        registry_digest=hashlib.sha256(
            f"{registry_ref}\n{boundary}\n{negative}".encode()
        ).hexdigest(),
    )


def _is_storyboard_style_anchor(
    reference: ResolvedAdReferenceV2, target_semantic_role: str
) -> bool:
    return (
        target_semantic_role == "storyboard_sequence"
        and reference.storyboard_reference_purpose == "sequence_visual_anchor"
    )


def _reference_description(
    reference: ResolvedAdReferenceV2,
    target_semantic_role: str,
    *,
    product_multiview: bool = False,
) -> str:
    if _is_storyboard_style_anchor(reference, target_semantic_role):
        return (
            "Previous storyboard grid, style only: palette, rendering medium, texture, and "
            "lighting. Do not reuse its panels."
        )
    semantic_role = reference.semantic_reference_role
    if product_multiview and (
        reference.source_semantic_role == "product" or semantic_role == "product_reference"
    ):
        return (
            "Product Main identity reference: preserve shape, proportions, materials, colors, "
            "and existing packaging marks. Render this same product in the requested multi-view "
            "layout; the source image's composition does not determine the target layout. "
            "Keep markings on their actual surfaces and accept natural occlusion at each angle."
        )
    if semantic_role == "storyboard_visual_reference":
        if target_semantic_role in {"storyboard_video", "general_video"}:
            return (
                "Storyboard grid for this segment: use as loose narrative guidance. "
                "Follow the written action beats and target Video style. Do not match panels "
                "one-to-one or copy their exact framing, camera moves, or timing. "
                "Use it only as an off-screen sequence guide, never as the opening or closing frame. "
                "Begin directly with the first authored full-frame scene; never show the sheet "
                "and zoom into a cell, animate its panels, or transition through its layout. "
                "Do not show the grid itself."
            )
        return (
            "Storyboard grid for this segment: follow its panel order, composition, action, "
            "and timing. Do not show the grid itself."
        )
    if semantic_role == "subject_reference":
        if reference.source_semantic_role == "product":
            return (
                "Product reference: preserve the exact shape, proportions, materials, colors, and "
                "marks. Use this identity within the authored target layout."
            )
        if reference.source_semantic_role == "prop":
            return "Prop reference: preserve the exact shape, materials, and colors."
        if reference.source_identity_facts.get("character_asset_kind") == "turnaround":
            return (
                "Character turnaround sheet: use it only for this character's face, hair, "
                "wardrobe, body shape, and proportions. Do not reproduce the sheet layout or "
                "repeat the character."
            )
        return (
            "Character identity reference: use it only for face, hair, wardrobe, body shape, "
            "and proportions."
        )
    if semantic_role == "environment_reference":
        return (
            "Scene reference: use it only for spatial layout, materials, lighting, and "
            "atmosphere. Use this environment within the authored target layout."
        )
    if semantic_role == "product_reference":
        return (
            "Product reference: preserve the exact shape, proportions, materials, colors, and "
            "marks. Use this identity within the authored target layout."
        )
    if semantic_role == "prop_reference":
        return "Prop reference: preserve the exact shape, materials, and colors."
    if semantic_role in {"style_reference", "style_composition_reference"}:
        return "Style reference: use it only for palette, rendering medium, texture, and lighting."
    return "Additional reference image."


def _storyboard_visual_anchor_clause(reference_bundle: AdReferenceBundleV2) -> str:
    anchors = tuple(
        (index, item)
        for index, item in enumerate(reference_bundle.references, start=1)
        if item.storyboard_reference_purpose == "sequence_visual_anchor"
    )
    if not anchors:
        return ""
    if len(anchors) != 1:
        raise _error(
            "storyboard_visual_anchor_invalid",
            "A later storyboard grid requires exactly one sequence visual anchor.",
        )
    index, _ = anchors[0]
    return (
        f"Image {index} is a style-only reference for palette, rendering medium, "
        "linework, texture, and lighting treatment. It is not a storyboard to edit "
        "or continue by retaining its panels. Generate all target panels anew from the "
        "current Node's own panel text and layout, including each panel's content, action, "
        "composition, and camera. Do not copy, trace, or reuse the reference's panel "
        "images, narrative events, actions, poses, camera angles, shot compositions, or panel order. "
        "Do not import its subjects, objects, or locations unless the current text "
        "or separate subject/environment references require them. Resolve any conflict "
        "about panel content in favor of the current text; use separate bound character "
        "and scene references for identity and environment continuity."
    )


_STYLE_PROJECTION_FIELDS = (
    "style_prompt",
    "role_guidance",
    "global_guidance",
    "rendering_style",
    "summary",
)


def _style_from_content(
    node: CanvasNodeV2,
    structured: object,
    *,
    creative_direction_projection: Mapping[str, object] | None = None,
) -> VisualStyleContractV2:
    style = getattr(structured, "style", None)
    if isinstance(style, VisualStyleContractV2):
        return style
    if node.semantic_role in {"storyboard_video", "general_video"}:
        if creative_direction_projection is not None:
            return _style_from_projection(creative_direction_projection)
        return resolve_visual_style()
    return resolve_visual_style()


def _style_from_projection(
    projection: Mapping[str, object],
) -> VisualStyleContractV2:
    for field in _STYLE_PROJECTION_FIELDS:
        if field not in projection:
            continue
        value = projection[field]
        if not isinstance(value, str) or not value.strip():
            raise _error(
                "provider_prompt_style_contract_invalid",
                "Video style projection must contain one bounded non-empty string.",
            )
        normalized = value.strip()
        if normalized.startswith(("{", "[")):
            raise _error(
                "provider_prompt_style_contract_invalid",
                "Video style projection must not be a stringified mapping.",
            )
        try:
            return VisualStyleContractV2(
                style_prompt=normalized,
                source="user" if field == "style_prompt" else "video_skill",
            )
        except ValidationError as error:
            raise _error(
                "provider_prompt_style_contract_invalid",
                "Video style projection exceeds the bounded style contract.",
            ) from error
    return resolve_visual_style()


def _contains_text(prompt: str, value: str) -> bool:
    """Only elide text already present verbatim apart from whitespace."""

    normalized = " ".join(value.split())
    return bool(normalized) and normalized in " ".join(prompt.split())


def render_video_directions(content: Mapping[str, object], *, known: str) -> str:
    """Project authored Video directions without identity diagnostics or repeated prose."""
    lines: list[str] = []
    for label, field in (
        ("Segment", "segment_summary"),
        ("Storyboard", "storyboard_content"),
        ("Dialogue", "dialogue"),
        ("Voice style", "voice_style"),
        ("Environment sound", "environment_sound"),
        ("Action effects", "action_effects"),
    ):
        value = content.get(field)
        if isinstance(value, str):
            remaining = _unrepresented_lines(value, known + "\n" + "\n".join(lines))
            if remaining:
                lines.append(f"{label}: {remaining}")
    return "\n".join(lines)


def _render_product_identity(structured: DesignAssetContentV2, prompt: str) -> str:
    return "\n".join(
        f"{label}: {value}"
        for label, value in (
            ("Identity", structured.subject_identity),
            ("Design", structured.design_summary),
        )
        if not _contains_text(prompt, value)
    )


def _render_content(structured: object, *, generation_prompt: str = "") -> str:
    if isinstance(structured, CharacterDesignAssetContentV2):
        return _render_character_identity(structured, generation_prompt)
    if isinstance(structured, SceneDesignBoardContentV2):
        if structured.scene_asset_kind == "main":
            primary = structured.panels[0]
            return "\n".join(
                (
                    f"Environment: {structured.scene_identity}",
                    f"Description: {structured.environment_summary}",
                    f"Layout: {structured.layout}",
                    f"Lighting: {structured.lighting}",
                    f"Materials: {structured.materials}",
                    f"Time of day: {structured.time_of_day}",
                    f"Primary view: {primary.view_or_zone}; {primary.spatial_description}; "
                    f"{primary.lighting_material_detail}",
                )
            )
        return "\n".join(
            [
                f"Environment: {structured.scene_identity}",
                f"Layout: {structured.layout}",
                *[
                    (
                        f"Panel {panel.panel_index}: {panel.view_or_zone}; "
                        f"{panel.spatial_description}; {panel.lighting_material_detail}"
                    )
                    for panel in structured.panels
                ],
            ]
        )
    if isinstance(structured, StoryboardGridContentV2):
        frame_positions = (
            (
                "Top-left frame",
                "Top-center frame",
                "Top-right frame",
                "Middle-left frame",
                "Center frame",
                "Middle-right frame",
                "Bottom-left frame",
                "Bottom-center frame",
                "Bottom-right frame",
            )
            if len(structured.panels) == 9
            else (
                "Top-left frame",
                "Top-right frame",
                "Bottom-left frame",
                "Bottom-right frame",
            )
        )
        return "\n".join(
            [
                f"Layout: {storyboard_layout_name(len(structured.panels))}, exactly {len(structured.panels)} ordered panels.",
                f"Sequence: {structured.sequence_summary}",
                *[
                    (
                        f"{frame_positions[panel.panel_index - 1]} content: "
                        f"{_render_storyboard_panel(panel, generation_prompt=generation_prompt)}; "
                        f"continuity={panel.continuity_from_previous}"
                    )
                    for panel in structured.panels
                ],
            ]
        )
    if isinstance(structured, VideoSegmentContentV2):
        lines = [f"Duration: {structured.duration_seconds} seconds"]
        directions = render_video_directions(
            structured.model_dump(), known=generation_prompt + "\n" + lines[0]
        )
        if directions:
            lines.append(directions)
        return "\n".join(lines)
    if isinstance(structured, BgmContentV2):
        return "\n".join(
            (
                f"Music: {structured.music_summary}",
                f"Duration: {structured.duration_seconds} seconds",
                f"Pace: {structured.pace}",
                f"Energy: {structured.energy_curve}",
                f"Instrumentation: {structured.instrumentation}",
                f"Mood: {structured.mood}",
            )
        )
    if isinstance(structured, DesignAssetContentV2):
        return f"Identity: {structured.subject_identity}\nDesign: {structured.design_summary}"
    if structured is None:
        return ""
    return json.dumps(structured.model_dump(mode="json"), sort_keys=True)


def _render_character_identity(content: CharacterDesignAssetContentV2, prompt: str) -> str:
    """Keep identity facets, without repeating their exact display aggregation."""
    facets = (
        ("Face and hair", content.face_and_hair),
        ("Proportions", content.silhouette_and_proportions),
        ("Wardrobe", content.wardrobe),
        ("Accessories", content.accessories),
    )
    fields = [("Identity", content.subject_identity), *facets]
    # Only the compiler's exact aggregate is redundant. Retain other summaries
    # as authored facts; do not semantically filter or rewrite legacy prose.
    if content.design_summary != "; ".join(value or "" for _, value in facets):
        fields.append(("Additional design facts", content.design_summary))
    lines: list[str] = []
    for label, value in fields:
        if value and not _contains_text(prompt + "\n" + "\n".join(lines), value):
            lines.append(f"{label}: {value}")
    return "\n".join((CHARACTER_IDENTITY_SCOPE, *lines)) if lines else ""


def _render_storyboard_panel(panel: StoryboardPanelV2, *, generation_prompt: str) -> str:
    """Render each exact panel detail once without rewriting the saved creative prompt."""

    projected_row = f"Panel {panel.panel_index}: {panel.beat}; camera: {panel.camera}."
    already_projected = projected_row in generation_prompt
    projected_values = {panel.beat, panel.camera} if already_projected else set()
    details = list(
        dict.fromkeys(
            value
            for value in (panel.beat, panel.composition, panel.camera, panel.subject_action)
            if value not in projected_values
        )
    )
    if already_projected:
        details.insert(0, f"Use Panel {panel.panel_index} in the creative prompt")
    return "; ".join(details)


def _provider_parameters(semantic_role: str) -> dict[str, str | int | float | bool]:
    if semantic_role == "storyboard_sequence":
        return {"sequential_generation": False}
    return {}


def _render_world_setting(context: WorldSettingContextEnvelopeV2) -> str:
    parts = [
        "Authoritative World setting context "
        "(overrides conflicting model-authored details):\n"
        f"{context.shared_summary}"
    ]
    if context.relevant_world_rules:
        parts.append(
            "World rules:\n" + "\n".join(f"- {item}" for item in context.relevant_world_rules)
        )
    if context.relevant_visual_continuity:
        parts.append(
            "Visual continuity:\n"
            + "\n".join(f"- {item}" for item in context.relevant_visual_continuity)
        )
    return "\n\n".join(parts)


def _render_reference_identities(
    reference_bundle: AdReferenceBundleV2,
    *,
    target_semantic_role: str,
    ensure_ascii: bool,
    known_product_text: str = "",
) -> str:
    selected_appearance = []
    for index, reference in enumerate(reference_bundle.references, start=1):
        if (
            reference.media_type == "image"
            and reference.source_identity_facts.get("appearance_authority")
            == "selected_reference_image"
            and not _is_storyboard_style_anchor(reference, target_semantic_role)
        ):
            selected_appearance.append(
                f"Image {index}: {reference.source_semantic_role}"
                + (f" ({reference.occurrence_id})" if reference.occurrence_id else "")
            )
    appearance_clause = (
        "Selected appearance references: "
        + "; ".join(selected_appearance)
        + ".\n"
        + SELECTED_REFERENCE_APPEARANCE
        + " Each image governs only its assigned subject: Product geometry, materials, colors "
        "and packaging; Character face, hair, proportions and wardrobe; Scene architecture "
        "and spatial layout. Incidental objects in a Character or Scene image do not replace "
        "the dedicated Product reference. Storyboard panels guide events, not appearance "
        "overrides. Keep the target rendering medium and camera freedom.\n"
        if selected_appearance
        else ""
    )
    identities = [
        {
            "binding_id": reference.binding_id,
            "source_role": reference.source_semantic_role,
            "semantic_reference_role": reference.semantic_reference_role,
            "occurrence_id": reference.occurrence_id,
            "character_phase": reference.character_phase,
            "facts": {
                key: value
                for key, value in reference.source_identity_facts.items()
                if not (
                    target_semantic_role == "product"
                    and reference.source_semantic_role == "product"
                    and isinstance(value, str)
                    and _contains_text(known_product_text, value)
                )
            },
        }
        for reference in reference_bundle.references
        if reference.source_identity_facts
        and not _is_storyboard_style_anchor(reference, target_semantic_role)
        and not (
            target_semantic_role in {"storyboard_video", "general_video"}
            and _is_storyboard_reference(reference)
        )
    ]
    if target_semantic_role == "product":
        identities = [item for item in identities if item["facts"]]
        if not identities:
            return ""
    if not identities and not reference_bundle.references:
        return ""
    turnaround_clause = (
        "A Character Turnaround reference is one person shown across front, side, and back "
        "views. Preserve identity cues but render the target in its own requested medium.\n"
        if any(
            reference.source_identity_facts.get("character_asset_kind") == "turnaround"
            for reference in reference_bundle.references
        )
        else ""
    )
    video_semantics = ""
    if target_semantic_role in {"storyboard_video", "general_video"}:
        roles = {reference.semantic_reference_role for reference in reference_bundle.references}
        instructions = []
        if "subject_reference" in roles:
            instructions.append(
                "Subject references control identity, wardrobe, silhouette, and proportions."
            )
        if "environment_reference" in roles:
            instructions.append(
                "Scene references control spatial identity, layout, lighting, and materials."
            )
        if "storyboard_visual_reference" in roles:
            instructions.append(
                "Storyboard references provide loose narrative guidance; written action beats "
                "and the target Video style take priority over panel composition and camera matching."
            )
        if roles.intersection({"style_reference", "style_composition_reference"}):
            instructions.append(
                "Explicit style references are style-bearing inputs, subject to the final "
                "target output style."
            )
        instructions.append(
            "Non-style references do not transfer photographic, live-action, illustration, "
            "line-art, cel-shaded, animated, or 3D rendering medium to the target Video. "
            "Illustration, animation and 3D remain valid target styles; preserve the selected "
            "medium and its intentional texture. Remove illustration treatment only when "
            "the target Video explicitly requests live action."
        )
        video_semantics = "Video reference-use semantics:\n" + "\n".join(instructions) + "\n"
    return (
        appearance_clause + video_semantics + "Authoritative bound reference identities:\n"
        "These persisted Binding facts are base identity authority. Preserve them except for "
        "state changes explicitly approved in the written sequence, such as wardrobe or lighting "
        "transitions. Retain creative freedom for panel action, composition, and camera. "
        "Reference availability does not require every subject to appear in every shot.\n"
        + turnaround_clause
        + "\n".join(
            f"- {json.dumps(identity, sort_keys=True, ensure_ascii=ensure_ascii)}"
            for identity in identities
        )
    )


def _is_storyboard_reference(reference: ResolvedAdReferenceV2) -> bool:
    return reference.source_semantic_role in {"storyboard_sequence", "storyboard_grid"} or (
        reference.semantic_reference_role == "storyboard_visual_reference"
    )


def _unrepresented_lines(value: str, known: str) -> str:
    """Elide only exact repeated lines, ignoring whitespace, without interpreting prose."""
    remaining: list[str] = []
    for line in value.splitlines():
        if line.strip() and not _contains_text(known + "\n" + "\n".join(remaining), line):
            remaining.append(line)
    return "\n".join(remaining)


def _render_video_story_context(bundle: AdReferenceBundleV2, known: str) -> str:
    """Retain reference-driven story fallback without importing panel camera or layout."""
    lines: list[str] = []
    for reference in bundle.references:
        if not _is_storyboard_reference(reference):
            continue
        facts = reference.source_identity_facts
        values = [facts.get("sequence_summary"), facts.get("narrative_goal")]
        panels = facts.get("panels")
        if isinstance(panels, list):
            for panel in panels:
                if isinstance(panel, dict):
                    values.extend(
                        panel.get(field)
                        for field in ("beat", "subject_action", "continuity_from_previous")
                    )
        for value in values:
            if isinstance(value, str):
                remaining = _unrepresented_lines(value, known + "\n" + "\n".join(lines))
                if remaining:
                    lines.append(remaining)
    return (
        "Storyboard narrative context (subordinate to the Video prompt):\n" + "\n".join(lines)
        if lines
        else ""
    )


def _digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode()
    ).hexdigest()


def _validate_editable_prompt_authority(node: CanvasNodeV2) -> None:
    if projection_consistency(node) == "conflict":
        raise _error(
            "prompt_revision_conflict",
            "The editable prompt projection does not match the frozen Node revision.",
        )


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="agent_canvas_provider_prompt_compiler")
