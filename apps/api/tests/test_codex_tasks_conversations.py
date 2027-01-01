"""A conversation's project coverage and its choice to return a user's file."""

from uuid import uuid4

from fastapi.testclient import TestClient

from app.main import create_app
from test_codex_tasks_helpers import AGENT, SESSION, canvas as canvas, report
from test_codex_tasks_results import _picture, _submit
from test_codex_tasks_sessions import OTHER, SESSIONS, _age_session, _error


def _other_project(canvas):
    response = canvas.client.post(
        "/api/v2/projects",
        json={"name": "Second project"},
        headers={"Idempotency-Key": uuid4().hex},
    )
    response.raise_for_status()
    return response.json()["workflow_id"]


def _report(canvas, session_id, workflow_id, **abilities):
    result = canvas.client.post(
        SESSIONS, json={**report(session_id, **abilities), "workflow_id": workflow_id}
    )
    result.raise_for_status()
    return result.json()


def _connection(client, workflow_id):
    response = client.get(f"/api/v2/workflows/{workflow_id}/codex")
    response.raise_for_status()
    return response.json()["connection"]


def test_connections_follow_reported_projects_and_keep_earlier_reports(canvas):
    first, second = canvas.workflow_id, _other_project(canvas)
    missing = {"state": "unavailable", "reason": "No video tool"}
    a = _report(canvas, SESSION, first, video=missing)
    b = _report(canvas, OTHER, second, video={"state": "available", "tool": "Studio"})
    assert _connection(canvas.client, first)["session"] == a
    assert _connection(canvas.client, second)["session"] == b

    updated = _report(canvas, SESSION, second, video=missing)
    with TestClient(create_app(canvas.settings)) as restarted:
        assert _connection(restarted, first)["session"] == updated
        assert _connection(restarted, second)["session"] == updated
    canvas.client.delete(f"{SESSIONS}/{SESSION}").raise_for_status()
    assert _connection(canvas.client, second)["session"] == b
    offline = _connection(canvas.client, first)
    assert not offline["connected"] and offline["session"]["session_id"] == SESSION


def test_open_claim_counts_for_its_project_until_release(canvas):
    first, second = canvas.workflow_id, _other_project(canvas)
    _report(canvas, SESSION, second)
    assert _connection(canvas.client, first) == {"connected": False, "session": None}
    canvas.run(canvas.add("text"))
    (task,) = canvas.tasks()
    claim = canvas.claim(task)
    _report(canvas, OTHER, second)
    assert _connection(canvas.client, first)["session"]["session_id"] == SESSION
    canvas.client.post(
        f"{canvas.path(task)}/release", json={"claim_id": claim["claim_id"]}
    ).raise_for_status()
    assert _connection(canvas.client, first)["session"] is None


def test_project_keeps_last_known_session_after_recent_list_expires(canvas):
    _report(canvas, SESSION, canvas.workflow_id)
    _age_session(canvas, hours=25)
    assert canvas.client.get(SESSIONS).json()["sessions"] == []
    connection = _connection(canvas.client, canvas.workflow_id)
    assert not connection["connected"]
    assert connection["session"] and connection["session"]["session_id"] == SESSION
    assert not connection["session"]["connected"]


def test_unscoped_session_remains_available_to_every_project(canvas):
    second = _other_project(canvas)
    for project in (canvas.workflow_id, second):
        assert _connection(canvas.client, project)["session"]["session_id"] == SESSION
    _report(canvas, OTHER, second)
    global_report = _report(canvas, OTHER, None)
    for project in (canvas.workflow_id, second):
        assert _connection(canvas.client, project)["session"] == global_report


def test_own_file_needs_only_file_return_even_with_a_reference(canvas):
    source = canvas.add("image")
    canvas.run(source)
    _submit(canvas, canvas.claim(canvas.tasks()[0]), _picture(canvas))
    canvas.run(canvas.add("image", inputs=(source,)))
    (task,) = canvas.tasks()
    _report(
        canvas,
        SESSION,
        canvas.workflow_id,
        image={"state": "unavailable", "reason": "No generator"},
        reference_input={"state": "unknown"},
    )
    claim = canvas.claim(task, own_file=True)
    assert claim["task"]["claim"]["own_file"]
    response = canvas.submit(
        claim, _picture(canvas, "testsrc"), execution={"method": "user_file", "agent": AGENT}
    )
    assert response.status_code == 200, response.text
    assert response.json()["task"]["status"] == "succeeded"


def test_own_file_requires_file_return_even_for_text(canvas):
    canvas.run(canvas.add("text"))
    (task,) = canvas.tasks()
    for state, code in (
        ("unknown", "codex_ability_unchecked"),
        ("unavailable", "codex_ability_missing"),
    ):
        _report(
            canvas, SESSION, canvas.workflow_id, file_return={"state": state, "reason": "No files"}
        )
        response = canvas.client.post(
            f"{canvas.path(task)}/claim",
            json={"session_id": SESSION, "agent": AGENT, "own_file": True},
        )
        assert _error(response, code)["ability"] == "file_return"


def test_own_file_is_frozen_on_replay_and_reset_by_takeover_and_release(canvas):
    canvas.run(canvas.add("image"))
    (task,) = canvas.tasks()
    original = canvas.claim(task, own_file=True)
    assert original["task"]["claim"]["own_file"]
    assert "user_file" in original["task"]["brief"]["full_prompt"]
    assert original["task"]["brief"]["request"] == task["brief"]["request"]
    assert original["task"]["input_version"] == task["input_version"]
    with TestClient(create_app(canvas.settings)) as restarted:
        assert restarted.get(canvas.path(task)).json() == original["task"]
    replay = canvas.claim(task, own_file=False)
    assert replay["replayed"] and replay["claim_id"] == original["claim_id"]
    assert replay["task"] == original["task"]

    _report(canvas, OTHER, canvas.workflow_id)
    replacement = canvas.claim(task, OTHER, take_over=True)
    assert not replacement["task"]["claim"]["own_file"]
    assert replacement["task"]["brief"] == task["brief"]
    assert replacement["task"]["input_version"] == original["task"]["input_version"]
    own = canvas.claim(task, take_over=True, own_file=True)
    freed = canvas.client.post(
        f"{canvas.path(task)}/release", json={"claim_id": own["claim_id"]}
    ).json()
    assert freed["claim"] is None and freed["brief"] == task["brief"]
    assert not canvas.claim(task)["task"]["claim"]["own_file"]
