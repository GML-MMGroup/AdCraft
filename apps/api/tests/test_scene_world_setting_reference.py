"""Scene briefs may cite the environment authority without adding subjects."""

from datetime import datetime, timezone

import pytest

from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_role_prompt_preparation import (
    RoleBindingSnapshotV2,
    RolePromptPreparationContextV2,
)
from app.services.agent_canvas_role_prompt_authoring import deterministic_role_brief
from app.services.agent_canvas_role_prompt_compiler import AgentCanvasRolePromptCompiler


def scene_context(*roles):
    return RolePromptPreparationContextV2(
        workflow_id="wf",
        node_id="scene",
        node_revision=1,
        role_variant="scene_board",
        requirement_revision_id="r1",
        requirement_revision_no=1,
        model_policy_revision=1,
        internal_skill_ref="agent/skills/video_agent_scene_design/SKILL.md",
        scene_projection_required=False,
        node_parameters={"scene_asset_kind": "main"},
        bindings=tuple(
            RoleBindingSnapshotV2(
                binding_id=f"binding-{role}",
                binding_revision=1,
                source_node_id=f"node-{role}",
                source_node_revision=1,
                source_role=role,
                reference_purpose="identity_reference",
                display_order=index,
            )
            for index, role in enumerate(roles)
        ),
        created_at=datetime.now(timezone.utc),
    )


def test_world_reference_preserves_environment_projection():
    context = scene_context("world_setting")
    compiler = AgentCanvasRolePromptCompiler()
    brief = deterministic_role_brief(context).root
    plain = compiler.compile_with_projections(brief, context)
    cited = compiler.compile_with_projections(
        brief.model_copy(update={"entity_references": ("node-world_setting",)}), context
    )
    assert cited.scene_environment_projection == plain.scene_environment_projection
    assert cited.compiled_prompt.prompt == plain.compiled_prompt.prompt


@pytest.mark.parametrize("other", ["product", "prop", "character", "unknown", "action"])
@pytest.mark.parametrize("frozen", [False, True])
def test_scene_rejects_subjects_and_actions_even_with_world(other, frozen):
    roles = () if other in {"unknown", "action"} else (other,)
    context = scene_context("world_setting", *roles)
    compiler = AgentCanvasRolePromptCompiler()
    brief = deterministic_role_brief(context).root
    if frozen:
        projection = compiler.compile_with_projections(brief, context).scene_environment_projection
        context = context.model_copy(update={"scene_environment_projection": projection})
    changes = (
        {"action_references": ("node-world_setting",)}
        if other == "action"
        else {"entity_references": ("node-world_setting", f"node-{other}")}
    )
    with pytest.raises(V2PersistenceError) as error:
        compiler.compile(brief.model_copy(update=changes), context)
    assert error.value.code == "scene_environment_projection_invalid"
