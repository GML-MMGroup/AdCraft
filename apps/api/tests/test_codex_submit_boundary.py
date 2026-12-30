"""No spooling before claim checks or beyond the size declared by a task."""

import json

import httpx
import pytest
from starlette.datastructures import UploadFile
from starlette.requests import Request

from app.schemas.agent_canvas_codex import CODEX_MAX_FILE_BYTES
from app.services.agent_canvas_codex_recovery import CodexResultRecovery
from test_codex_tasks_helpers import AGENT, canvas as canvas
from test_codex_tasks_results import _picture


def observe_uploads(monkeypatch):
    """Sizes of every piece of an uploaded file that reaches memory or disk."""
    stored = []
    write = UploadFile.write

    async def observe(self, data):
        stored.append(len(data))
        return await write(self, data)

    monkeypatch.setattr(UploadFile, "write", observe)
    return stored


def test_unknown_unclaimed_and_excessive_length_store_nothing(canvas, monkeypatch):
    canvas.run(canvas.add("image"))
    task = canvas.tasks()[0]
    url = canvas.path(task) + "/submit"
    stored = observe_uploads(monkeypatch)
    for endpoint, code in (
        (f"{canvas.url}/codex/tasks/missing/submit", "codex_task_not_found"),
        (url, "codex_claim_lost"),
    ):
        rejected = canvas.client.post(
            endpoint, data={"submission": "{}"}, files={"file": ("x.png", bytes(200_000))}
        )
        assert rejected.json()["detail"]["code"] == code
    claim = canvas.claim(task)
    monkeypatch.setitem(CODEX_MAX_FILE_BYTES, "image", 100)
    oversized = canvas.submit(claim, bytes(1_048_592))
    assert oversized.status_code in (413, 422)
    assert oversized.json()["detail"]["code"] == "codex_result_invalid"
    assert stored == []


@pytest.mark.parametrize("header", [None, "1"])
def test_chunked_or_incorrect_length_never_writes_excess_bytes(canvas, monkeypatch, header):
    canvas.run(canvas.add("image"))
    task = canvas.tasks()[0]
    claim = canvas.claim(task)
    limit = 100
    monkeypatch.setitem(CODEX_MAX_FILE_BYTES, "image", limit)
    submission = {
        "claim_id": claim["claim_id"],
        "input_version": task["input_version"],
        "execution": {"agent": AGENT, "tool": "offline.tool", "method": "native_tool"},
        "review_note": "Reviewed",
    }
    wire = httpx.Request(
        "POST",
        "https://synthetic.invalid",
        data={"submission": json.dumps(submission)},
        files={"file": ("big.png", b"x" * 1_048_592)},
    )
    body = wire.read()
    headers = {"Content-Type": wire.headers["Content-Type"]}
    if header:
        headers["Content-Length"] = header
    read = Request.stream

    async def split(self):
        async for chunk in read(self):
            for i in range(0, len(chunk), 96):
                yield chunk[i : i + 96]

    writes = observe_uploads(monkeypatch)
    monkeypatch.setattr(Request, "stream", split)
    result = canvas.client.post(
        canvas.path(task) + "/submit", content=iter([body]), headers=headers
    )
    assert result.status_code in (413, 422), result.text
    assert result.json()["detail"]["details"]["problems"][0]["code"] == "file_too_large"
    assert sum(writes) <= limit
    assert canvas.claim(task)["claim_id"] == claim["claim_id"]


def test_cancelled_publication_stores_nothing_of_another_upload(canvas, monkeypatch):
    """The digest of a cancelled hand-over stays until clean-up, but it opens nothing."""
    canvas.run(canvas.add("image"))
    claim = canvas.claim(canvas.tasks()[0])
    picture = _picture(canvas)
    monkeypatch.setattr(CodexResultRecovery, "recover", lambda *_: False)
    assert canvas.submit(claim, picture).json()["task"]["status"] == "publishing"
    canvas.client.post(canvas.path(claim["task"]) + "/cancel").raise_for_status()
    stored = observe_uploads(monkeypatch)
    late = canvas.submit(claim, picture)
    assert late.status_code == 409, late.text
    assert late.json()["detail"]["code"] == "codex_task_closed"
    assert late.json()["detail"]["details"]["status"] == "cancelled"
    assert stored == []


def test_failed_text_publication_does_not_log_sql_values(canvas, caplog):
    canvas.run(canvas.add("text", prompt="private prompt marker"))
    claim = canvas.claim(canvas.tasks()[0])
    engine = canvas.runtime.database.engine
    with engine.begin() as db:
        db.exec_driver_sql(
            "CREATE TRIGGER fail_version BEFORE INSERT ON agent_canvas_node_text_versions "
            "BEGIN SELECT RAISE(FAIL, 'controlled failure'); END"
        )
    marker = str(canvas.settings.media_data_dir / "secret-source.txt")
    result = canvas.submit(claim, text="private text marker", review_note="private note " + marker)
    assert result.status_code == 200 and result.json()["task"]["status"] == "publishing"
    assert "private" not in caplog.text and "secret-source" not in caplog.text
    assert engine.hide_parameters
    with engine.begin() as db:
        db.exec_driver_sql("DROP TRIGGER fail_version")
    assert canvas.submit(claim, text="private text marker").json()["task"]["status"] == "succeeded"


def test_incomplete_upload_never_publishes_and_closes_partial_file(canvas, monkeypatch):
    canvas.run(canvas.add("image"))
    task = canvas.tasks()[0]
    claim = canvas.claim(task)
    files = []
    write = UploadFile.write

    async def observe(self, data):
        files.append(self.file)
        await write(self, data)

    monkeypatch.setattr(UploadFile, "write", observe)
    response = canvas.client.post(
        canvas.path(task) + "/submit",
        headers={"Content-Type": "multipart/form-data; boundary=b"},
        content=b'--b\r\nContent-Disposition: form-data; name="file"; filename="bad"\r\n\r\npartial',
    )
    assert response.status_code == 422
    assert files and all(file.closed for file in files)
    assert canvas.claim(task)["claim_id"] == claim["claim_id"]


def test_recovery_logs_do_not_include_exception_payloads(canvas, caplog, monkeypatch):
    from app import main

    def fail(*args):
        raise ValueError("private prompt " + str(canvas.settings.media_data_dir))

    monkeypatch.setattr(main, "_recover_agent_canvas_prompt_preparations", fail)
    main._recover_agent_canvas_continuations(canvas.settings)
    assert "prompt-preparation recovery slot failed: ValueError at" in caplog.text
    assert "private prompt" not in caplog.text
    assert str(canvas.settings.media_data_dir) not in caplog.text
    assert all(record.exc_info is None for record in caplog.records)
