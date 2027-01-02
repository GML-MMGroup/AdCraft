"""In a guided project every finished file is kept, whoever made it and wherever its node comes from."""

from datetime import datetime, timedelta, timezone
import json

import pytest
from sqlalchemy import select

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.core.config import Settings
from app.persistence.agent_canvas_auto_run_repository import AgentCanvasAutomaticRunRepository
from app.persistence.models import (
    AgentCanvasAutomaticRunCommandRow as AutomaticRun,
    AgentCanvasExecutionResultCommitRow as Commit,
    AgentCanvasGuidanceAwaitingRow as Awaiting,
    AgentCanvasPostReadyEffectRow as Effect,
)
from app.schemas.agent_canvas_creative_session import CreativeGoalV2
from app.services.local_maintenance import inspect_local_installation
from codex_boundary_support import block_sockets
from test_agent_canvas_guided_interaction_recovery import GuidedGateway, post, start_world
from test_agent_canvas_guided_product_probe_api import create_product_api
from test_agent_canvas_interrupted_journey import answer
from test_codex_boundary import create_node, new_project, run
from test_codex_projects_film import _tone, _tool
from test_codex_tasks_helpers import Canvas, report
from test_codex_tasks_results import _picture, _submit

pytestmark = [pytest.mark.integration, pytest.mark.media]

# What the page sends for a new audio node.
MUSIC = {
    "structured_content": {
        "music_summary": "Original background music",
        "duration_seconds": 5,
        "pace": "Moderate",
        "energy_curve": "Balanced",
        "instrumentation": "Piano",
        "mood": "Calm",
        "instrumental_only": True,
        "no_vocals": True,
    }
}


def director(settings):
    return create_agent_canvas_runtime(
        settings, bootstrap_model_policy=False, video_agent_gateway_override=GuidedGateway()
    )


@pytest.fixture
def offline(tmp_path_factory, monkeypatch):
    block_sockets(monkeypatch)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    root = tmp_path_factory.mktemp("guided")
    monkeypatch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", root)
    settings = Settings(media_data_dir=root, agent_runtime_mode="fake", media_mode="mock")
    client = create_product_api(settings)
    runtime = director(settings)
    client.app.dependency_overrides[get_agent_canvas_runtime] = lambda: runtime
    try:
        yield client, runtime, settings
    finally:
        client.close()
        runtime.database.dispose()


@pytest.fixture
def guided(offline):
    client, runtime, _ = offline
    workflow_id = new_project(client)
    runtime.conversation_repository.create_guidance_session(
        workflow_id,
        goal=CreativeGoalV2(
            requested_output="video", delivery_scope="generated_media", summary="Ad"
        ),
        element_decisions=(),
        active_style_skill_run_id=None,
        journey_policy_id="proposal_submit_auto_result_v1",
    )
    return client, runtime, workflow_id


def test_music_that_the_user_added_keeps_its_result(guided):
    client, runtime, workflow_id = guided
    node_id = create_node(client, workflow_id, "audio", creative_role="bgm", **MUSIC)
    node = run(client, workflow_id, node_id, node_id)
    assert node["status"] == "ready", node["error"]
    assert node["output_asset_id"]


class GuidedCanvas(Canvas):
    def __init__(self, offline, workflow_id):
        self.client, self.runtime, self.settings = offline
        self.workflow_id = workflow_id
        self.url = f"/api/v2/workflows/{workflow_id}"
        assert self.client.post("/api/v2/codex/sessions", json=report()).status_code == 200

    def pin(self, node_id, executor="codex"):
        response = self.client.put(
            f"{self.url}/nodes/{node_id}/executor",
            json={"executor": executor, "confirm_provider_billing": executor == "provider"},
        )
        assert response.status_code == 200, response.text

    def rows(self, table):
        with self.runtime.database.engine.connect() as connection:
            return (
                connection.execute(select(table).where(table.workflow_id == self.workflow_id))
                .mappings()
                .all()
            )

    def submit_media(self, node, data, *, pin=True):
        if pin:
            self.pin(node.node_id)
        self.run(node.node_id)
        claim = self.claim(next(t for t in self.tasks() if t["node_id"] == node.node_id))
        result = _submit(self, claim, data)
        assert self.submit(claim, data).json()["replayed"]
        return result["task"]["result"]


def drafts(offline, mode):
    client, runtime, _ = offline
    _, _, base, workflow_id = start_world((client, runtime), "project")
    canvas = GuidedCanvas(offline, workflow_id)
    if mode == "automatic":
        path = f"{base}/agent-settings"
        response = client.patch(
            path,
            headers={"If-Match": client.get(path).headers["etag"]},
            json={"media_execution_mode": mode},
        )
        assert response.status_code == 200, response.text
    choices = {}
    for _ in range(65):
        session = runtime.conversation_repository.get_guidance_session(workflow_id)
        if session.interaction:
            response = answer(client, base, session.interaction.model_dump(mode="json"), choices)
            assert response.status_code == 202, response.text
        else:
            prepared = runtime.prompt_preparation_worker.run_once()
            continued = runtime.continuation_worker.run_once()
            if not prepared.claimed and not continued.claimed:
                assert session.journey.stage == "editing"
                return canvas, runtime.workflows.get_workflow(workflow_id).nodes
    pytest.fail("The offline director did not settle")


def clip(canvas):
    path = canvas.settings.media_data_dir / "clip.mp4"
    _tool(
        canvas.settings.ffmpeg_path,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=160x90:rate=25:duration=15",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=15",
        "-c:v",
        "libx264",
        str(path),
    )
    return path.read_bytes()


@pytest.mark.parametrize("mode", ["manual", "automatic", "switch_back"])
def test_pinned_media_resumes_guidance_and_proves_final_inputs(offline, mode):
    canvas, nodes = drafts(offline, mode)
    runtime, workflow_id = canvas.runtime, canvas.workflow_id
    roles = {n.creative_role: n for n in nodes}
    grid, video, music = (roles[key] for key in ("storyboard_sequence", "storyboard_video", "bgm"))
    # Every request is a bill: the finished storyboard must not ask for waiting designs again.
    requested = [row["node_id"] for row in canvas.rows(AutomaticRun)]
    assert len(requested) == len(set(requested)) == (9 if mode == "automatic" else 0)
    for node in nodes:
        if node.node_type == "image" and node != grid:
            if node.creative_role == "prop":
                canvas.submit_media(node, _picture(canvas))
            else:
                result = run(canvas.client, workflow_id, node.node_id, node.node_id)
                assert result["status"] == "ready", result
            runtime.post_ready_effects.run_once()
    track = _tone(canvas.settings, canvas.settings.media_data_dir, 30).read_bytes()
    results = {}
    if mode != "automatic":
        assert any(
            grid.node_id in json.loads(row["node_ids_json"]) for row in canvas.rows(Awaiting)
        )
    else:
        results[music.node_id] = canvas.submit_media(music, track)["version_id"]
        assert runtime.post_ready_effects.run_once().completed == 1
        assert sum(row["node_id"] == grid.node_id for row in canvas.rows(AutomaticRun)) == 1
        assert not any(row["node_id"] == video.node_id for row in canvas.rows(AutomaticRun))

    if mode == "switch_back":
        canvas.executor("codex")
        canvas.submit_media(grid, _picture(canvas), pin=False)
        assert not any(row["node_id"] == grid.node_id for row in canvas.rows(Effect))
        assert runtime.post_ready_effects.run_once().claimed == 0
        canvas.executor("provider")
        response = post(canvas.client, workflow_id, {"text": "continue"}, "after-codex")
        assert response.status_code == 202, response.text
    else:
        canvas.submit_media(grid, _picture(canvas))
    # An update waits for this step: it starts without Codex and without the user.
    active = inspect_local_installation(canvas.settings.media_data_dir)["active_records"]
    assert active["agent_canvas_post_ready_effects"] == 1
    # A fresh worker must recover the result without a second submission or chat message.
    restarted = director(canvas.settings)
    try:
        cycle = restarted.post_ready_effects.run_once()
        assert restarted.post_ready_effects.run_once().claimed == 0
    finally:
        restarted.database.dispose()
    if mode != "automatic":
        assert not any(
            grid.node_id in json.loads(row["node_ids_json"]) for row in canvas.rows(Awaiting)
        )
    else:
        assert [
            row["node_id"] for row in canvas.rows(AutomaticRun) if row["node_id"] == video.node_id
        ] == [video.node_id]
    assert cycle.completed == 1

    if mode == "manual":
        extra = create_node(canvas.client, workflow_id, "audio", creative_role="bgm", **MUSIC)
        assert run(canvas.client, workflow_id, extra, extra)["output_asset_id"]
        assert runtime.post_ready_effects.run_once().completed == 1
        receipt = next(row for row in canvas.rows(Commit) if row["node_id"] == extra)
        assert not json.loads(receipt["receipt_json"])["guided_media_result_evidence"]

    for node, data in ((video, clip(canvas)), (music, track)):
        if node.node_id in results:
            continue
        results[node.node_id] = canvas.submit_media(node, data)["version_id"]
        assert runtime.post_ready_effects.run_once().completed == 1
    (plan,) = runtime.working_documents.list_documents(
        workflow_id, kind="storyboard_production_plan"
    ).items
    closure = runtime.guided_final_completion._closure.freeze(
        workflow_id, plan.document_id, expected_plan_revision=plan.revision
    )
    assert {item.node_id: item.asset_version_id for item in closure.ordered_inputs} == results
    assert all(item.result_evidence_id for item in closure.ordered_inputs)
    assert len(canvas.rows(Effect)) == len(canvas.rows(Commit))
    assert all(row["status"] == "completed" for row in canvas.rows(Effect))
    publications = [
        event.payload
        for event in runtime.event_repository.list_after(workflow_id)
        if event.event_type == "guided_media_result_published"
    ]
    assert len(publications) == 3
    assert {item["node_id"] for item in publications} == {
        grid.node_id,
        video.node_id,
        music.node_id,
    }
    if mode == "automatic":
        editor = roles["editing"].node_id
        manifest = runtime.editing_nodes.content(workflow_id, editor).manifest
        response = canvas.client.post(
            f"{canvas.url}/nodes/{editor}/export",
            headers={"Idempotency-Key": "finish"},
            json={"expected_manifest_revision": manifest.manifest_revision},
        )
        assert response.status_code == 202, response.text
        session = runtime.conversation_repository.get_guidance_session(workflow_id)
        assert session.status == "completed"
        assert session.completion.final_completion_receipt_id
        assert session.completion.final_asset_id


def ask(canvas, node_id, source):
    commands = AgentCanvasAutomaticRunRepository(
        canvas.runtime.database, canvas.runtime.event_repository
    )
    commands.enqueue(
        workflow_id=canvas.workflow_id,
        node_id=node_id,
        source_action_id=source,
        now=datetime.now(timezone.utc),
    )


def edit(canvas, node_id, change):
    response = canvas.client.patch(
        f"{canvas.url}/nodes/{node_id}",
        headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
        json=change,
    )
    assert response.status_code == 200, response.text


@pytest.mark.parametrize(
    "change,runs",
    [
        ({}, 1),
        ({"position": {"x": 40, "y": 0}}, 1),
        ({"generation_prompt": "A newer prompt"}, 2),
    ],
)
def test_a_result_answers_every_request_for_its_prompt(offline, guided, monkeypatch, change, runs):
    client, runtime, workflow_id = guided
    canvas = GuidedCanvas(offline, workflow_id)
    node_id = create_node(client, workflow_id, "image")
    dispatcher = runtime.auto_run_dispatcher
    resume = dispatcher._resume_execution
    changes = [change] if change else []

    def ask_again_during_the_run(execution_id):
        if changes:
            edit(canvas, node_id, changes.pop())
        ask(canvas, node_id, "during the run")
        resume(execution_id)

    monkeypatch.setattr(dispatcher, "_resume_execution", ask_again_during_the_run)
    ask(canvas, node_id, "design")
    ask(canvas, node_id, "storyboard")
    assert dispatcher.run_once().submitted == runs
    assert len(canvas.rows(Commit)) == runs
    assert {row["state"] for row in canvas.rows(AutomaticRun)} == {"submitted"}


@pytest.mark.parametrize("edited_after_claim", [False, True])
def test_a_codex_result_answers_the_requests_for_its_prompt(offline, guided, edited_after_claim):
    client, _, workflow_id = guided
    canvas = GuidedCanvas(offline, workflow_id)
    node_id = create_node(client, workflow_id, "image")
    canvas.pin(node_id)
    canvas.run(node_id)
    task = None
    if edited_after_claim:
        task = canvas.claim(canvas.tasks()[0])
    edit(canvas, node_id, {"generation_prompt": "A newer prompt"})
    ask(canvas, node_id, "newer prompt")
    _submit(canvas, task or canvas.claim(canvas.tasks()[0]), _picture(canvas))
    (request,) = canvas.rows(AutomaticRun)
    assert request["state"] == ("pending" if edited_after_claim else "submitted")


@pytest.mark.parametrize("interrupted", [False, True])
def test_finished_pin_does_not_run_again_on_return_to_providers(offline, guided, interrupted):
    client, runtime, workflow_id = guided
    canvas = GuidedCanvas(offline, workflow_id)
    node_id = create_node(client, workflow_id, "audio", creative_role="bgm", **MUSIC)
    node = runtime.workflows.get_node(workflow_id, node_id)
    commands = AgentCanvasAutomaticRunRepository(runtime.database, runtime.event_repository)
    before = datetime.now(timezone.utc) - timedelta(minutes=5)
    commands.enqueue(
        workflow_id=workflow_id,
        node_id=node_id,
        source_action_id="before-pin",
        now=before,
    )
    if interrupted:
        (claim,) = commands.claim_due(
            worker_id=runtime.auto_run_dispatcher._worker_id,
            now=before,
            batch_limit=1,
            lease_duration=timedelta(seconds=45),
        )
    result = canvas.submit_media(
        node, _tone(canvas.settings, canvas.settings.media_data_dir, 5).read_bytes()
    )
    canvas.pin(node_id, "provider")
    assert runtime.auto_run_dispatcher.run_once().claimed == 0
    if interrupted:
        # A paused worker can return with a copy of the same claim.
        runtime.auto_run_dispatcher._dispatch_one(claim)
        assert len(runtime.runtime_repository.list_executions()) == 1
    assert (
        runtime.workflows.get_node(workflow_id, node_id).output_asset_version_id
        == result["version_id"]
    )
    assert len(canvas.rows(Commit)) == 1


@pytest.mark.parametrize("first_executor", ["provider", "codex"])
def test_only_current_result_advances_after_active_run_redo(offline, guided, first_executor):
    client, runtime, workflow_id = guided
    canvas = GuidedCanvas(offline, workflow_id)
    first, other = [create_node(client, workflow_id, "image") for _ in range(2)]
    if first_executor == "codex":
        canvas.pin(first)
    canvas.pin(other)
    execution = canvas.run(first, other)["execution_id"]
    if first_executor == "codex":
        task = next(t for t in canvas.tasks() if t["node_id"] == first)
        _submit(canvas, canvas.claim(task), _picture(canvas))
    else:
        canvas.pin(first)
    assert canvas.run(first)["execution_id"] == execution
    task = next(t for t in canvas.tasks() if t["node_id"] == first)
    _submit(canvas, canvas.claim(task), _picture(canvas, "testsrc"))
    assert runtime.post_ready_effects.run_once().completed == 2
    assert runtime.post_ready_effects.run_once().claimed == 0
    outcomes = [
        event.payload["reason_code"]
        for event in runtime.event_repository.list_after(workflow_id)
        if event.event_type == "post_ready_effect_completed"
    ]
    assert outcomes == ["current_output_replaced", "not_current_guided_media"]


def test_project_codex_has_no_director_queue(offline, guided):
    client, runtime, workflow_id = guided
    canvas = GuidedCanvas(offline, workflow_id)
    node_id = create_node(client, workflow_id, "image")
    canvas.executor("codex")
    canvas.run(node_id)
    _submit(canvas, canvas.claim(canvas.tasks()[0]), _picture(canvas))
    assert not canvas.rows(Effect)
    assert runtime.post_ready_effects.run_once().claimed == 0
