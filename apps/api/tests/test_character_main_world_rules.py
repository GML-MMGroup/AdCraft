from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

import pytest

from app.persistence.agent_canvas_repository import (
    AgentCanvasWorkflowRepository,
)
from app.persistence.database import create_v2_database
from app.persistence.event_repository import EventRepository
from app.persistence.project_repository import ProjectRepository
from app.persistence.schema import upgrade_v2_schema
from app.schemas.agent_canvas import (
    CanvasBindingSourceNodeV2,
    CanvasBindingV2,
    CanvasNodeV2,
    CanvasPositionV2,
)
from app.schemas.agent_canvas_conversation import ConceptOptionRecordV2
from app.schemas.agent_canvas_creative_session import CreativeGoalV2
from app.schemas.agent_canvas_progressive_authoring import StageAuthoringContextV1
from app.schemas.agent_canvas_prompt_preparation import (
    NodePromptPreparationV1,
)
from app.schemas.agent_canvas_role_prompt_preparation import (
    RoleCreativeBriefV2,
    RolePromptPreparationContextV2,
)
from app.schemas.workflow_v2_projects import ProjectCreate
from app.services.agent_canvas_prompt_preparation import (
    NodePromptPreparationService,
)
from app.services.agent_canvas_role_prompt_authoring import deterministic_role_brief


def _repository(data_dir: Path) -> AgentCanvasWorkflowRepository:
    database = create_v2_database(data_dir)
    upgrade_v2_schema(database)
    repository = AgentCanvasWorkflowRepository(
        database,
        ProjectRepository(database),
        EventRepository(database),
    )
    return repository


def _create_workflow(
    repository: AgentCanvasWorkflowRepository, *, mode: Literal["creation", "brand"] = "creation"
) -> None:
    repository.create_empty(
        project=ProjectCreate(
            project_id="project-prompt-preparation",
            name="Prompt preparation",
            mode=mode,
            created_at="2026-08-10T00:00:00+00:00",
            updated_at="2026-08-10T00:00:00+00:00",
        ),
        workflow_id="workflow-prompt-preparation",
        idempotency_key="create-prompt-preparation",
        request_fingerprint="create-prompt-preparation",
    )


def _queued_node(now: datetime) -> CanvasNodeV2:
    return CanvasNodeV2(
        node_id="node-prompt-preparation",
        workflow_id="workflow-prompt-preparation",
        node_type="image",
        creative_role="product",
        title="Product Main",
        status="draft",
        summary_prompt="A transparent sparkling-tea bottle.",
        prompt_preparation=NodePromptPreparationV1(
            status="queued",
            operation_id="prepare-product-main",
            attempt_no=0,
            context_snapshot_id=None,
            prompt_digest=None,
            error=None,
            updated_at=now,
        ),
        position=CanvasPositionV2(x=0, y=0),
        revision=1,
        created_at=now,
        updated_at=now,
    )


def _stage_context() -> StageAuthoringContextV1:
    return StageAuthoringContextV1(
        workflow_id="workflow-prompt-preparation",
        session_id="session-prompt-preparation",
        session_revision=1,
        stage="product",
        creative_goal=CreativeGoalV2(
            requested_output="image",
            delivery_scope="draft",
            summary="Create one campaign image.",
        ),
        selected_concept=ConceptOptionRecordV2(
            option_id="option-image",
            title="Campaign image",
            public_summary="A bounded campaign image direction.",
            key_decisions=("Clean composition",),
        ),
        internal_skill_ref="agent/skills/video_agent_quick_media/SKILL.md",
    )


@pytest.mark.integration
@pytest.mark.parametrize("mode", ["creation", "brand"])
def test_character_main_world_rules_are_authoring_context_in_creation_mode(
    tmp_path: Path, mode: Literal["creation", "brand"]
) -> None:
    (tmp_path / "v2").mkdir()
    repository = _repository(tmp_path)
    try:
        _create_workflow(repository, mode=mode)
        now = datetime.now(timezone.utc)
        office_rule = "After eating spicy food, commuters breathe fire."
        appearance = "The courier has permanently luminous eyes."
        world_text = f"{appearance} {office_rule}"
        world = CanvasNodeV2(
            workflow_id="workflow-prompt-preparation",
            node_id="world",
            node_type="text",
            creative_role="world_setting",
            title="World",
            status="ready",
            structured_content={"content": world_text},
            position=CanvasPositionV2(x=0, y=0),
            revision=1,
            created_at=now,
            updated_at=now,
        )
        repository.add_node_with_bindings(world, (), expected_revision=1)
        main = _queued_node(now).model_copy(
            update={
                "creative_role": "character",
                "title": "Courier Main",
                "summary_prompt": "A city courier.",
                "structured_content": {"character_asset_kind": "identity_master"},
                "metadata": {
                    "occurrence_id": "character-1",
                    "character_phase": "main",
                    "requirement_revision_id": "ledger-1",
                    "requirement_revision_no": 1,
                },
            }
        )
        binding = CanvasBindingV2(
            binding_id="world-to-main",
            workflow_id=main.workflow_id,
            source=CanvasBindingSourceNodeV2(source_node_id=world.node_id),
            target_node_id=main.node_id,
            input_role="text_context",
            order=0,
            metadata={"semantic_reference_role": "world_setting_reference"},
            created_at=now,
            updated_at=now,
        )
        repository.add_node_with_bindings(main, (binding,), expected_revision=2)

        def author(context: RolePromptPreparationContextV2, _: str) -> RoleCreativeBriefV2:
            assert context.world_view_projection == world_text
            brief = deterministic_role_brief(context)
            return RoleCreativeBriefV2.model_validate(
                brief.root.model_copy(update={"face_and_hair": appearance})
            )

        prepared = NodePromptPreparationService(repository, role_brief_author=author).prepare(
            main.workflow_id,
            main.node_id,
            operation_id="prepare-main",
            context=_stage_context().model_copy(
                update={
                    "stage": "character",
                    "occurrence_id": "character-1",
                    "internal_skill_ref": "agent/skills/video_agent_character_design/SKILL.md",
                }
            ),
        )
        assert prepared.prompt_preparation.status == "ready"
        assert appearance in prepared.generation_prompt
        assert (office_rule in prepared.generation_prompt) == (mode == "brand")
    finally:
        repository.database.dispose()
