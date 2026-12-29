"""Generate models.json with the API venv, or validate captured director POSTs on stdin.

Run python -B models.py generate to rebuild the offline snapshots.
Run python -B models.py validate with a JSON array of {path, json} requests.
"""

import json
import os
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

from pydantic import TypeAdapter


API = Path(__file__).resolve().parents[4] / "apps" / "api"
sys.path[:0] = [str(API), str(API / "tests")]
sys.dont_write_bytecode = True
os.environ.pop("DATABASE_URL", None)

# Importing the API configuration normally loads the developer's local provider settings.
with patch("dotenv.load_dotenv", return_value=False):
    from app.core.config import Settings
    from app.schemas import agent_canvas_conversation as chat
    from app.schemas.agent_canvas import AgentCanvasWorkflowV2
    from app.schemas.agent_canvas_decision_bundles import DecisionBundleActionRequestV1, DecisionBundleV1
    from app.schemas.agent_canvas_guidance import GuidanceAdvanceRequestV1
    from app.schemas.agent_canvas_guided_interactions import (
        GuidedInteractionSubmitRequestV1,
        GuidedInteractionV1,
    )
    from app.schemas.agent_canvas_runtime import CanvasRunRequestV2


REQUESTS = {
    "chat/messages": chat.ChatMessageRequestV2,
    "chat/turns/[^/]+/retry": chat.ChatTurnRetryRequestV1,
    "chat/interactions/[^/]+/submit": GuidedInteractionSubmitRequestV1,
    "chat/proposals/[^/]+/actions": chat.ProposalActionRequestV2,
    "chat/decision-bundles/[^/]+/answers": DecisionBundleActionRequestV1,
    "chat/command-plans/[^/]+/actions": chat.AgentCommandPlanActionRequestV2,
    "chat/guided-actions/[^/]+/apply": chat.GuidedActionApplyRequestV2,
    "chat/guidance/advance": GuidanceAdvanceRequestV1,
    "runs": CanvasRunRequestV2,
}


def validate(requests):
    if not requests:
        raise ValueError("No requests captured")
    for request in requests:
        for route, model in REQUESTS.items():
            if re.fullmatch(r"/api/v2/workflows/[^/]+/" + route, request["path"]):
                TypeAdapter(model).validate_python(request["json"])
                break
        else:
            raise ValueError(f"Unrecognized director POST {request['path']}")
    print(len(requests))


NOW = "2026-04-07T09:17:00Z"
TIMES = dict(created_at=NOW, updated_at=NOW)
WF = "wf_director"
CHAT = dict(workflow_id=WF, conversation_id="conv_director")
SESSION = dict(workflow_id=WF, session_id="session_1")
TURN = "turn_1"
REVISION = 9
STAGE_REVISION = 5
QUESTIONS = (
    ("tone", "Which tone fits the brand?", ["bright", "quiet", "bold"]),
    ("setting", "Where should we shoot?", ["city", "park", "cafe"]),
)
DESCRIPTIONS = {
    "bright": "Lively and optimistic.",
    "quiet": "Soft and reflective.",
    "bold": "High contrast.",
    "city": "Busy streets.",
    "park": "Green space.",
    "cafe": "A small local coffee shop.",
}
DIRECTIONS = [
    dict(option_id="sunrise", title="Dawn", summary="First light through a misted window."),
    dict(option_id="market", title="Market", summary="Fruit stalls opening for the day.", recommended=True),
    dict(option_id="rooftop", title="Rooftop", summary="City lights at blue hour."),
]


def product_card():
    """Run the server tests' Product factory, without starting any lifespan workers."""
    with TemporaryDirectory(prefix="director-product-") as folder:
        settings = Settings(
            media_data_dir=Path(folder) / "media",
            agent_runtime_mode="fake",
            media_mode="mock",
            agent_runtime_base_url="http://127.0.0.1:0",
        )
        with (
            patch("app.core.config.get_settings", return_value=settings),
            patch("app.services.provider_model_bootstrap.PROJECT_ROOT", Path(folder)),
        ):
            from test_agent_canvas_guided_product_probe_api import (
                create_product_api,
                prepare_product_question,
            )

            client = create_product_api(settings)
            try:
                created = client.post(
                    "/api/v2/projects",
                    json={"name": "Director fixture"},
                    headers={"Idempotency-Key": "director-fixture"},
                )
                created.raise_for_status()
                return prepare_product_question(settings, created.json()["workflow_id"])
            finally:
                client.close()


def entry(kind, content, metadata, **fields):
    return chat.ChatTimelineEntryV2(
        **CHAT,
        entry_id=f"entry_{kind}",
        sequence_no=1,
        entry_type=kind,
        speaker="adcraft_video_agent",
        content=content,
        metadata=metadata,
        created_at=NOW,
        **fields,
    )


def snapshot(
    stage="intake",
    *,
    stage_status="waiting_user",
    session=None,
    timeline=None,
    item=None,
    failed=False,
    **responses,
):
    state = chat.GuidedSessionStateV2(
        **SESSION,
        revision=REVISION,
        updated_at=NOW,
        response_locale="en",
        goal=dict(requested_output="video", delivery_scope="generated_media", summary="Coffee spot"),
        journey=dict(stage=stage, stage_status=stage_status, stage_revision=STAGE_REVISION),
        **{"status": "active", **(session or {})},
    )
    turn = chat.ChatTurnV2(
        **CHAT,
        **TIMES,
        turn_id=TURN,
        turn_kind="next_action" if failed else "message",
        status="failed" if failed else "completed",
        request={} if failed else {"text": "Plan a coffee spot."},
        guidance_session_revision=REVISION,
        retryable=failed,
        error_code="gateway_timeout" if failed else None,
        actionable_failure=item.actionable_failure if failed else None,
    )
    message = item or entry("message", "Let's plan the next step.", dict(turn_id=TURN))
    return dict(
        timeline=chat.ChatTimelineListResponseV2(
            **CHAT,
            guidance_session=state,
            items=[message],
            next_cursor=1,
            **(timeline or {}),
        ),
        turn=turn,
        **responses,
    )


def guided(stage, kind, content, actions, title, context, **responses):
    iid = f"interaction_{kind}"
    checkpoint = f"checkpoint_{kind}"
    card = GuidedInteractionV1(
        **SESSION,
        **TIMES,
        interaction_id=iid,
        checkpoint_id=checkpoint,
        revision=4,
        kind="clarification_questionnaire" if kind == "questionnaire" else kind,
        response_locale="en",
        status="open",
        expected_session_revision=REVISION,
        title=title,
        context=context,
        allowed_actions=actions,
        content=dict(content_kind=kind, **content),
        submit_path=f"/api/v2/workflows/{WF}/chat/interactions/{iid}/submit",
    )
    wait = dict(
        **SESSION,
        awaiting_id=f"awaiting_{kind}",
        checkpoint_id=checkpoint,
        kind={"questionnaire": "clarification", "concept_choice": "concept_selection"}.get(kind, kind),
        requires_user_action=True,
        resume_policy="submit_interaction",
        interaction_id=iid,
        stage=stage,
        stage_revision=STAGE_REVISION,
        created_at=NOW,
    )
    return snapshot(
        stage,
        session=dict(interaction=card, awaiting=wait, active_proposal_id=content.get("proposal_id")),
        **responses,
    )


def workflow(*, ready=False, scene=False):
    media = "image" if scene else "video"
    return AgentCanvasWorkflowV2(
        workflow_id=WF,
        project_id="proj_director",
        revision=17,
        nodes=[
            dict(
                **TIMES,
                workflow_id=WF,
                revision=7,
                node_id="node_scene" if scene else "node_video",
                node_type=media,
                creative_role="scene" if scene else "storyboard_video",
                title="City morning",
                position=dict(x=32, y=40),
                generation_prompt=None if scene else "Market at sunrise",
                prompt_preparation=(
                    dict(status="queued", attempt_no=0, updated_at=NOW)
                    if scene
                    else dict(status="ready", attempt_no=0, prompt_digest="0" * 64, updated_at=NOW)
                ),
                parameters={} if scene else dict(duration_seconds=6, resolution="720p"),
                status="ready" if ready else "draft",
                output_asset_id="asset_clip" if ready else None,
                output_asset_version_id="version_clip" if ready else None,
            )
        ],
    )


def proposal(pid, kind, capability):
    from app.persistence.agent_canvas_conversation_repository import _proposal_action_descriptors

    record = chat.ConceptProposalV2(
        **TIMES,
        workflow_id=WF,
        turn_id=TURN,
        proposal_id=pid,
        proposal_kind=kind,
        proposal_revision=2,
        capability_id=capability,
        guidance_session_id=SESSION["session_id"],
        guidance_session_revision=REVISION,
        proposal_purpose="Choose the opening shot.",
        options=[
            dict(option_id=o["option_id"], title=o["title"], public_summary=o["summary"]) for o in DIRECTIONS
        ],
        actions=_proposal_action_descriptors(
            proposal_id=pid,
            expected_session_revision=REVISION,
            proposal_kind=kind,
        ),
    )
    metadata = dict(
        proposal_id=pid,
        proposal_revision=2,
        capability_id=capability,
        capability_display_name=record.capability_display_name,
        options=[dict(**o.model_dump(), recommended=i == 1) for i, o in enumerate(record.options)],
    )
    return dict(proposal=record, item=entry("concept_proposal", "Review 3 option(s).", metadata))


def decision_bundle():
    bundle = DecisionBundleV1(
        **CHAT,
        **TIMES,
        bundle_id="bundle_1",
        source_turn_id=TURN,
        status="open",
        revision=3,
        title="Campaign details",
        introduction="Set the tone and location.",
        questions=[
            dict(
                question_id=qid,
                prompt=prompt,
                selection_mode="single" if i else "multiple",
                allow_custom_answer=True,
                allow_skip=bool(i),
                options=[
                    dict(option_id=key, label=key.title(), description=DESCRIPTIONS[key]) for key in keys[:2]
                ],
            )
            for i, (qid, prompt, keys) in enumerate(QUESTIONS)
        ],
    )
    metadata = dict(bundle_id=bundle.bundle_id, status="open", revision=3, question_count=2)
    return snapshot(bundle=bundle, item=entry("decision_bundle", bundle.introduction, metadata))


def command_plan():
    plan = chat.AgentCommandPlanV2(
        **CHAT,
        **TIMES,
        plan_id="plan_video",
        source_turn_id=TURN,
        context_snapshot_id="snapshot_1",
        base_workflow_revision=17,
        expires_at="2099-01-01T00:00:00Z",
        risk="external_effect",
        confirmation_required=True,
        status="pending_confirmation",
        target_summary="Run the video draft.",
        operation_fingerprint="fixture",
        idempotency_key="fixture",
        operations=[
            dict(
                operation_type="request_node_run",
                operation_id="render",
                node=dict(kind="node_id", node_id="node_video"),
            )
        ],
    )
    metadata = dict(command_plan=plan.model_dump(mode="json"))
    item = entry("command_plan", plan.target_summary, metadata, command_plan=plan)
    return snapshot("videos", item=item, workflow=workflow())


def guided_actions(resume=False):
    actions = [
        dict(
            workflow_id=WF,
            logical_key=key,
            action_id="action_" + key,
            expected_session_revision=REVISION,
            state="pending",
            creating_turn_id=TURN,
            action="resume_guidance" if resume else "set_creative_authority",
            authority=None if resume else key,
            label=label,
            confirmation_required=True,
            reason="Continue the campaign." if resume else "Choose who makes creative decisions.",
        )
        for key, label in (
            [("resume", "Resume guidance")]
            if resume
            else [("user", "I will decide"), ("director", "Let the director choose")]
        )
    ]
    return snapshot(
        session=dict(status="paused" if resume else "active"),
        timeline=dict(current_session_actions=actions),
    )


def waiting(run):
    stage = "videos" if run else "scene"
    kind = "manual_node_run" if run else "milestone_idle"
    wait = dict(
        **SESSION,
        awaiting_id=f"awaiting_{kind}",
        checkpoint_id=f"checkpoint_{kind}",
        kind=kind,
        requires_user_action=run,
        resume_policy="node_terminal" if run else "next_user_message",
        node_ids=["node_video"] if run else [],
        stage=stage,
        stage_revision=STAGE_REVISION,
        created_at=NOW,
    )
    return snapshot(stage, session=dict(awaiting=wait), **({"workflow": workflow()} if run else {}))


# The server withholds an advance precondition when an awaiting record owns this stage.
def advance():
    precondition = dict(
        **SESSION,
        workflow_revision=17,
        session_revision=REVISION,
        session_status="active",
        journey_stage="scene",
        journey_stage_revision=STAGE_REVISION,
        journey_stage_status="ready",
        source_id="source_1",
        requirement_revision_id="requirement_1",
        requirement_digest="1" * 64,
        active_action_digest="2" * 64,
        owner_state_digest="3" * 64,
        authority_digest="sha256:" + "4" * 64,
    )
    return snapshot("scene", stage_status="ready", timeline=dict(guidance_advance_precondition=precondition))


def fixtures():
    product = product_card()
    multiview = product.content.model_dump(exclude={"content_kind"})
    multiview.update(expected_guidance_revision=REVISION)
    main = dict(
        multiview,
        input_kind="main",
        question_id="product_main_source",
        min_asset_count=1,
        max_asset_count=1,
        prompt="Provide one Product Main image.",
    )
    questionnaire = dict(
        questions=[
            dict(
                question_id=qid,
                prompt=prompt,
                allow_custom=True,
                required=not i,
                allow_skip=bool(i),
                options=[
                    dict(option_id=key, title=key.title(), summary=DESCRIPTIONS[key]) for key in keys[:2]
                ],
            )
            for i, (qid, prompt, keys) in enumerate(QUESTIONS)
        ]
    )
    form = dict(
        form_id="form_brand",
        stage="campaign",
        revision=STAGE_REVISION,
        response_locale="en",
        context_digest="0" * 64,
        title="Brand campaign",
        instructions="Confirm each row together.",
        rows=[
            dict(
                question_id=qid,
                slot_id=f"slot_{qid}",
                prompt=prompt,
                custom_option_id="other",
                options=[
                    dict(option_id=key, label=key.title(), why=DESCRIPTIONS.get(key))
                    for key in keys + ["other"]
                ],
            )
            for qid, prompt, keys in QUESTIONS
        ],
    )
    failure = dict(failure_class="transient", retry_scope="turn", user_action="retry", retryable=True)
    failed = entry(
        "message",
        "The next creative step failed.",
        dict(
            turn_id=TURN,
            status="failed",
            error_code="gateway_timeout",
            retryable=True,
            actionable_failure=failure,
        ),
        actionable_failure=failure,
    )
    return dict(
        questionnaire=guided(
            "intake",
            "questionnaire",
            questionnaire,
            ["answer", "custom", "skip"],
            "Clarify campaign requirements",
            "Choose an overall mood and optionally a location.",
        ),
        concept_choice=guided(
            "world_view",
            "concept_choice",
            dict(
                stage="world_view",
                stage_revision=STAGE_REVISION,
                action_id="action_scene",
                proposal_id="proposal_scene",
                capability_id="world_setting",
                options=DIRECTIONS,
                allow_custom=True,
                allow_exclusion=True,
            ),
            ["select", "custom", "revise", "defer", "exclude", "delegate"],
            "Dawn / Market / Rooftop",
            "Choose the opening shot.",
            **proposal("proposal_scene", "world_setting", "world_setting"),
        ),
        media_review=guided(
            "videos",
            "media_review",
            dict(
                node_id="node_video",
                node_revision=7,
                asset_id="asset_clip",
                asset_version_id="version_clip",
                summary="City morning",
            ),
            ["accept", "retry", "replace", "exclude"],
            "City morning",
            "Review this video.",
            workflow=workflow(ready=True),
        ),
        product_source=guided(
            "product",
            "product_source",
            multiview,
            product.allowed_actions,
            product.title,
            product.context,
        ),
        product_main=guided(
            "product",
            "product_source",
            main,
            product.allowed_actions,
            product.title,
            product.context,
        ),
        character_source=guided(
            "character",
            "product_source",
            dict(
                multiview,
                source_role="character",
                occurrence_id="character_one",
                source_label="Lead actor",
                question_id="character_source",
                prompt="Use existing character images or design a new character?",
                min_asset_count=1,
                max_asset_count=None,
            ),
            ["select_source"],
            "Character images",
            "Choose the lead actor.",
        ),
        reference_source=guided(
            "scene",
            "reference_source",
            dict(
                reference_kind="scene_main",
                target_node_id="node_scene",
                target_node_revision=7,
                question="Use a photo of the location?",
                use_reference_label="Use a photo",
                skip_reference_label="Skip the photo",
                expected_guidance_revision=REVISION,
            ),
            ["use_reference", "skip_reference"],
            "Location",
            "Optional reference for this scene.",
            workflow=workflow(scene=True),
        ),
        brand_form=guided(
            "intake", "brand_form", form, ["select", "custom"], form["title"], form["instructions"]
        ),
        brand_route=guided(
            "intake",
            "concept_choice",
            dict(
                stage="intake",
                stage_revision=STAGE_REVISION,
                action_id="action_route",
                capability_id="brand_creative-route",
                allow_custom=False,
                allow_exclusion=False,
                options=[
                    dict(option_id="guided", title="Guided", summary="Decide together.", recommended=True),
                    dict(option_id="full-script", title="Full script", summary="Write the whole script."),
                ],
            ),
            ["select"],
            "Creative route",
            "Choose how to plan the campaign.",
        ),
        proposal=snapshot(
            "videos",
            session=dict(active_proposal_id="proposal_video"),
            **proposal("proposal_video", "video", "video_direction"),
        ),
        decision_bundle=decision_bundle(),
        command_plan=command_plan(),
        guided_action=guided_actions(),
        resume_guidance=guided_actions(resume=True),
        manual_node_run=waiting(run=True),
        milestone_idle=waiting(run=False),
        guidance_advance=advance(),
        failed=snapshot(stage_status="failed", failed=True, item=failed),
    )


if __name__ == "__main__":
    if sys.argv[1:] == ["validate"]:
        validate(json.load(sys.stdin.buffer))
    elif sys.argv[1:] == ["generate"]:
        cases = {
            name: {key: obj.model_dump(mode="json", exclude_none=True) for key, obj in case.items()}
            for name, case in fixtures().items()
        }
        Path(__file__).with_suffix(".json").write_text(
            json.dumps(cases, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
            newline="\n",
        )
    else:
        raise SystemExit("Expected generate or validate.")
