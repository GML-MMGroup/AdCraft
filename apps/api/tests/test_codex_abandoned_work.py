"""What a stopped or failing API leaves behind: no blocked project, no content in the log."""

from datetime import datetime, timedelta, timezone

from sqlalchemy import insert, select

from app.core.failure_summary import failure_summary
from app.persistence.errors import V2PersistenceError
from app.persistence.models import AgentRunRow
from app.services.agent_request_admission import drop_abandoned_remakes
from test_codex_tasks_helpers import canvas as canvas


def test_a_stopped_remake_does_not_keep_its_project_busy(canvas):
    now = datetime.now(timezone.utc)

    def add(name, operation, seconds):
        expires = (now + timedelta(seconds=seconds)).isoformat()
        with canvas.runtime.database.engine.begin() as connection:
            connection.execute(
                insert(AgentRunRow).values(
                    run_id=name,
                    request_id=name,
                    workflow_id=canvas.workflow_id,
                    agent_name="video_agent",
                    operation=operation,
                    status="running",
                    deadline_at=expires,
                    lease_owner_id=name,
                    lease_expires_at=expires,
                    created_at=now.isoformat(),
                    updated_at=now.isoformat(),
                    audit_metadata_json="{}",
                )
            )

    def runs():
        with canvas.runtime.database.engine.connect() as connection:
            return set(connection.scalars(select(AgentRunRow.run_id)))

    def delete():
        return canvas.client.delete(f"{project}/permanent", headers=trashed)

    project = canvas.runtime.workflows.get_workflow(canvas.workflow_id).project_id
    project = f"/api/v2/projects/{project}"
    trashed = canvas.client.delete(
        project, headers={"If-Match": canvas.client.get(project).headers["etag"]}
    )
    trashed = {"If-Match": trashed.headers["etag"]}
    add("remake_stopped", "remake_vision", -1)
    add("remake_active", "remake_script", 60)
    add("chat_interrupted", "decide_turn_intent", -1)
    drop_abandoned_remakes(canvas.runtime.database)
    # Recovery of ordinary runs belongs to the turns that own them.
    assert runs() == {"remake_active", "chat_interrupted"}
    assert delete().json()["detail"]["code"] == "project_deletion_busy"
    with canvas.runtime.database.engine.begin() as connection:
        connection.exec_driver_sql("DELETE FROM agent_runs")
    add("remake_stopped", "remake_script", -1)
    assert delete().json()["detail"]["code"] == "project_deletion_busy"
    drop_abandoned_remakes(canvas.runtime.database)
    assert delete().status_code == 204


def test_failure_summary_names_the_place_without_the_content():
    def fail():
        try:
            raise ValueError("private prompt")
        except ValueError as error:
            raise V2PersistenceError("codex_result_invalid", "C:/private/file.png") from error

    try:
        fail()
    except V2PersistenceError as error:
        text = failure_summary(error)
    assert text.startswith(
        "V2PersistenceError codex_result_invalid at test_codex_abandoned_work.py:"
    )
    assert " from ValueError at test_codex_abandoned_work.py:" in text
    assert "private" not in text

    unsafe = V2PersistenceError("codex_result_invalid", "hidden")
    unsafe.code = "a prompt used as a code"
    assert failure_summary(unsafe) == "V2PersistenceError"
