"""HTTP ownership, capability checks, handoff and terminal attempt transitions."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import subprocess
from threading import Barrier

import pytest
from sqlalchemy import update

from app.persistence.models import AgentCanvasCodexSessionRow, AgentCanvasCodexTaskRow
from app.schemas.agent_canvas_codex import CODEX_CLAIM_TTL_SECONDS, CODEX_SESSION_TTL_SECONDS
from test_codex_tasks_helpers import AGENT, SESSION, canvas as canvas, report


SESSIONS = "/api/v2/codex/sessions"
OTHER = "cxs_offline002"


def _error(response, code, status=409):
    assert response.status_code == status, response.text
    detail = response.json()["detail"]
    assert detail["code"] == code and detail["message"]
    return detail["details"]


@pytest.mark.parametrize(
    "used,status",
    [("gpt-6.3-astra", 200), ("GPT 6.3 ASTRA", 200), ("gpt-6.3-sol", 422), (None, 422)],
)
def test_a_model_may_be_named_the_way_people_write_it(canvas, used, status):
    body = {**report(), "agent_model": {"requested": "GPT 6.3 Astra", "used": used}}
    assert canvas.client.post(SESSIONS, json=body).status_code == status


def _report(canvas, session=SESSION, **abilities):
    response = canvas.client.post(SESSIONS, json=report(session, **abilities))
    assert response.status_code == 200, response.text
    assert response.json()["connected"]
    return response.json()


def _claim(canvas, task, session=SESSION):
    return canvas.client.post(
        f"{canvas.path(task)}/claim", json={"session_id": session, "agent": AGENT}
    )


def _ago(**kwargs):
    return (datetime.now(timezone.utc) - timedelta(**kwargs)).isoformat()


def _age_session(canvas, **kwargs):
    with canvas.runtime.database.engine.begin() as conn:
        conn.execute(
            update(AgentCanvasCodexSessionRow)
            .where(AgentCanvasCodexSessionRow.session_id == SESSION)
            .values(last_seen_at=_ago(**kwargs))
        )


def _expire(canvas, task):
    with canvas.runtime.database.engine.begin() as conn:
        conn.execute(
            update(AgentCanvasCodexTaskRow)
            .where(AgentCanvasCodexTaskRow.task_id == task["task_id"])
            .values(claim_expires_at=_ago(seconds=1))
        )
    assert canvas.client.get(canvas.path(task)).json()["claim"]["expired"]


def _task_events(canvas, node_id):
    return [
        event.payload
        for event in canvas.runtime.event_repository.list_after(canvas.workflow_id)
        if event.event_type == "codex_task_updated" and event.node_id == node_id
    ]


def test_session_reports_reconnect_and_only_recent_reports_are_listed(canvas):
    missing = f"{SESSIONS}/{OTHER}/heartbeat"
    _error(canvas.client.post(missing), "codex_session_not_found", 404)
    _error(canvas.client.get(f"{canvas.url}/codex/tasks/missing"), "codex_task_not_found", 404)
    first = _report(canvas, OTHER)
    replaced = _report(canvas, OTHER, video={"state": "unknown"})
    assert first["created_at"] == replaced["created_at"]
    assert replaced["abilities"]["video"]["state"] == "unknown"
    _age_session(canvas, seconds=CODEX_SESSION_TTL_SECONDS + 1)
    sessions = canvas.client.get(SESSIONS).json()["sessions"]
    assert [s["session_id"] for s in sessions] == [OTHER, SESSION]
    assert not sessions[1]["connected"]
    assert canvas.client.post(f"{SESSIONS}/{SESSION}/heartbeat").json()["connected"]
    _age_session(canvas, hours=25)
    assert canvas.client.get(SESSIONS).json()["sessions"] == [replaced]
    assert canvas.client.delete(f"{SESSIONS}/{OTHER}").status_code == 204
    assert not canvas.client.get(f"{canvas.url}/codex").json()["connection"]["connected"]
    _error(canvas.client.post(missing), "codex_session_not_found", 404)
    assert _report(canvas, OTHER)["ended_at"] is None


def test_two_connected_sessions_race_for_one_claim(canvas):
    canvas.run(canvas.add("text"))
    task = canvas.tasks()[0]
    _error(_claim(canvas, task, OTHER), "codex_session_not_found", 404)
    _report(canvas, OTHER)
    start = Barrier(2)

    def compete(session):
        start.wait(timeout=10)
        return _claim(canvas, task, session)

    with ThreadPoolExecutor(max_workers=2) as pool:
        winner, loser = sorted(pool.map(compete, [SESSION, OTHER]), key=lambda r: r.status_code)
    assert winner.status_code == 200, winner.text
    conflict = _error(loser, "codex_task_claimed")
    claim = winner.json()["task"]["claim"]
    assert conflict["claimed_by"] == claim["session_id"]
    assert conflict["expires_at"] and claim["count"] == 1
    replay = canvas.claim(task, claim["session_id"])
    assert replay["replayed"] and replay["claim_id"] == winner.json()["claim_id"]
    assert len(_task_events(canvas, task["node_id"])) == 2


@pytest.mark.parametrize("reason", ["expired", "disconnected", "take_over"])
def test_replacement_revokes_every_action_of_the_previous_claim(canvas, reason):
    canvas.run(canvas.add("text"))
    task = canvas.tasks()[0]
    first = canvas.claim(task)
    _report(canvas, OTHER)
    if reason == "expired":
        _expire(canvas, task)
    elif reason == "disconnected":
        _age_session(canvas, seconds=CODEX_SESSION_TTL_SECONDS + 1)
    second = canvas.claim(task, OTHER, take_over=reason == "take_over")
    assert second["claim_id"] != first["claim_id"] and not second["replayed"]
    assert second["task"]["claim"]["count"] == 2
    assert second["task"]["input_version"] == first["task"]["input_version"]
    for action, fields in (
        ("progress", {"stage": "designing"}),
        ("release", {}),
        (
            "fail",
            {"session_id": SESSION, "outcome": "failed", "problem": "other", "message": "Late"},
        ),
    ):
        result = canvas.client.post(
            f"{canvas.path(task)}/{action}", json={"claim_id": first["claim_id"], **fields}
        )
        _error(result, "codex_claim_lost")
    _error(canvas.submit(first, text="late", input_version="0" * 64), "codex_claim_lost")
    assert canvas.client.get(canvas.path(task)).json() == second["task"]
    accepted = canvas.submit(second, text="new")
    assert accepted.status_code == 200 and accepted.json()["task"]["status"] == "succeeded"
    _error(canvas.submit(first, text="new"), "codex_claim_lost")
    node = canvas.runtime.workflows.get_node(canvas.workflow_id, task["node_id"])
    assert node.structured_content["content"] == "new"


def test_expired_unreplaced_claim_can_still_submit(canvas):
    canvas.run(canvas.add("text"))
    claim = canvas.claim(canvas.tasks()[0])
    _expire(canvas, claim["task"])
    _age_session(canvas, seconds=CODEX_SESSION_TTL_SECONDS + 1)
    _error(canvas.submit(claim, text="  "), "codex_result_invalid", 422)
    assert canvas.client.get(SESSIONS).json()["sessions"][0]["connected"]
    assert canvas.client.get(canvas.path(claim["task"])).json()["claim"]["expired"]
    _age_session(canvas, seconds=CODEX_SESSION_TTL_SECONDS + 1)
    receipt = canvas.submit(claim, text="Done")
    assert receipt.status_code == 200 and receipt.json()["task"]["status"] == "succeeded"
    sessions = canvas.client.get(SESSIONS).json()["sessions"]
    assert sessions[0]["connected"]
    assert canvas.submit(claim, text="Done").json()["replayed"]
    assert canvas.client.get(SESSIONS).json()["sessions"] == sessions


def test_a_refused_file_is_not_held_against_the_next_claim(canvas):
    canvas.run(canvas.add("text"))
    task = canvas.tasks()[0]
    _report(canvas, OTHER)
    first = canvas.claim(task)
    _error(canvas.submit(first, text=" "), "codex_result_invalid", 422)
    assert canvas.client.get(canvas.path(task)).json()["error"]
    second = canvas.claim(task, OTHER, take_over=True)
    assert second["task"]["error"] is None
    _error(canvas.submit(second, text=" "), "codex_result_invalid", 422)
    released = canvas.client.post(
        f"{canvas.path(task)}/release", json={"claim_id": second["claim_id"]}
    ).json()
    assert released["status"] == "waiting" and released["error"] is None


def test_heartbeat_does_not_renew_claim_progress_does_and_release_revokes_it(canvas):
    node_id = canvas.add("text")
    canvas.run(node_id)
    task = canvas.tasks()[0]
    claim = canvas.claim(task)
    _expire(canvas, task)
    canvas.client.post(f"{SESSIONS}/{SESSION}/heartbeat").raise_for_status()
    assert canvas.client.get(canvas.path(task)).json()["claim"]["expired"]
    agent = {"role": "review", "label": "Reviewer", "model": "offline"}
    updated = canvas.client.post(
        f"{canvas.path(task)}/progress",
        json={"claim_id": claim["claim_id"], "stage": "checking", "note": "Read", "agent": agent},
    ).json()
    assert updated["stage_note"] == "Read" and updated["claim"]["agent"] == agent
    assert not updated["claim"]["expired"]
    expires = datetime.fromisoformat(updated["claim"]["expires_at"].replace("Z", "+00:00"))
    changed = datetime.fromisoformat(updated["updated_at"].replace("Z", "+00:00"))
    assert (expires - changed).total_seconds() == CODEX_CLAIM_TTL_SECONDS
    released = canvas.client.post(
        f"{canvas.path(task)}/release", json={"claim_id": claim["claim_id"], "note": "Available"}
    ).json()
    assert released["status"] == "waiting" and released["claim"] is None
    _error(canvas.submit(claim, text="late"), "codex_claim_lost")
    assert _task_events(canvas, node_id) == [
        {"task_id": task["task_id"], "status": status, "stage": stage, "revision": revision}
        for revision, (status, stage) in enumerate(
            [
                ("waiting", None),
                ("claimed", "preparing"),
                ("claimed", "checking"),
                ("waiting", None),
            ],
            start=1,
        )
    ]
    assert canvas.claim(task)["claim_id"] != claim["claim_id"]


def test_ending_a_session_frees_only_its_open_claims(canvas):
    _report(canvas, OTHER)
    canvas.run(canvas.add("text"), canvas.add("image"), canvas.add("audio"))
    a, b, c = canvas.tasks()
    first = canvas.claim(a)
    canvas.claim(b)
    third = canvas.claim(c, OTHER)
    assert canvas.client.delete(f"{SESSIONS}/{SESSION}").status_code == 204
    states = {t["node_id"]: t for t in canvas.tasks()}
    for task in (a, b):
        current = states[task["node_id"]]
        assert current["status"] == "waiting" and current["claim"] is None
    assert states[c["node_id"]] == third["task"]
    _error(canvas.submit(first), "codex_claim_lost")
    assert canvas.claim(a, OTHER)["task"]["claim"]["count"] == 2


@pytest.mark.parametrize(
    ("kind", "ability"),
    [
        ("video", "video"),
        ("script", "text"),
        ("audio", "file_return"),
        ("image", "reference_input"),
    ],
)
def test_unchecked_ability_changes_nothing_missing_ability_blocks_attempt(canvas, kind, ability):
    reference = None
    if ability == "reference_input":
        reference = canvas.add("image")
        canvas.run(reference)
        png = subprocess.check_output(
            [
                canvas.settings.ffmpeg_path,
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=160x90",
                "-frames:v",
                "1",
                "-c:v",
                "png",
                "-f",
                "image2pipe",
                "-",
            ],
            timeout=15,
        )
        result = canvas.submit(canvas.claim(canvas.tasks()[0]), png).json()["task"]["result"]
    node_id = canvas.add(kind, inputs=(reference,) if reference else ())
    canvas.run(node_id)
    task = canvas.tasks()[0]
    _report(canvas, **{ability: {"state": "unknown"}})
    _error(_claim(canvas, task), "codex_ability_unchecked")
    assert canvas.client.get(canvas.path(task)).json() == task
    assert len(_task_events(canvas, node_id)) == 1
    reason = "No matching tool in this session"
    _report(canvas, **{ability: {"state": "unavailable", "reason": reason}})
    details = _error(_claim(canvas, task), "codex_ability_missing")
    assert details == {"task_id": task["task_id"], "ability": ability, "reason": reason}
    blocked = canvas.client.get(canvas.path(task)).json()
    assert blocked["status"] == "blocked" and blocked["error"]["message"] == reason
    assert blocked["error"]["code"] == "codex_ability_missing" and blocked["finished_at"]
    assert not canvas.tasks()
    assert canvas.runtime.runtime_repository.get_active_execution(canvas.workflow_id) is None
    assert canvas.runtime.workflows.get_node(canvas.workflow_id, node_id).status != "ready"
    if reference:
        previous = canvas.runtime.workflows.get_node(canvas.workflow_id, reference)
        assert (
            previous.status == "ready" and previous.output_asset_version_id == result["version_id"]
        )


@pytest.mark.parametrize(
    ("outcome", "problem"), [("blocked", "permission_denied"), ("failed", "quota_exhausted")]
)
def test_block_without_claim_and_failed_claim_end_the_member_and_allow_retry(
    canvas, outcome, problem
):
    node_id = canvas.add("text")
    canvas.run(node_id)
    task = canvas.tasks()[0]
    body = {
        "session_id": SESSION,
        "problem": problem,
        "message": "Cannot continue",
        "retryable": True,
        "outcome": outcome,
    }
    path = f"{canvas.path(task)}/fail"
    if outcome == "failed":
        claim = canvas.claim(task)
        _error(canvas.client.post(path, json=body), "codex_claim_lost")
        body["claim_id"] = claim["claim_id"]
    response = canvas.client.post(path, json=body)
    assert response.status_code == 200, response.text
    ended = response.json()
    assert ended["status"] == outcome and ended["finished_at"]
    assert ended["error"]["code"] == f"codex_{problem}" and ended["error"]["retryable"]
    if outcome == "failed":
        _error(canvas.submit(claim, text="late"), "codex_task_closed")
    repo = canvas.runtime.runtime_repository
    assert repo.get_active_execution(canvas.workflow_id) is None
    member = repo.list_members(task["execution_id"])[0]
    assert member.state in {"failed", "blocked"} and member.error.code == f"codex_{problem}"
    assert member.error.retryable
    canvas.run(node_id)
    retry = canvas.tasks()[0]
    assert retry["task_id"] != task["task_id"] and retry["attempt_no"] == 2
    query = f"{canvas.url}/codex/tasks?status=all&node_id={node_id}"
    history = canvas.client.get(query).json()["tasks"]
    assert [t["status"] for t in history] == ["waiting", outcome]
    assert history[0]["brief"] and history[1]["brief"] is None
    assert canvas.client.get(f"{query}&limit=1").json()["tasks"] == [retry]
