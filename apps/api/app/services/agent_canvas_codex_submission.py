"""Validate outside the write lock, then accept exactly one fenced handoff."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
from tempfile import mkstemp
from typing import BinaryIO

from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.engine import Connection, RowMapping

from app.core.config import Settings
from app.persistence.agent_canvas_codex_results import receipt_details, require_current_output
from app.persistence.agent_canvas_codex_sessions import mark_seen
from app.persistence.agent_canvas_codex_tasks import (
    change_task,
    digest,
    get_row,
    require_claim,
    require_open,
    task_view,
    transaction,
)
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import AssetVersionRow
from app.schemas.agent_canvas_codex import (
    CODEX_MAX_FILE_BYTES,
    CodexSubmissionReceiptV1,
    CodexTaskErrorV1,
    CodexTaskResultV1,
    CodexTaskSubmissionV1,
)
from app.services.agent_canvas_codex_recovery import CodexResultRecovery, handoff_path
from app.services.agent_canvas_codex_validation import validate_result


def _invalid(problems: list[dict]) -> V2PersistenceError:
    return V2PersistenceError(
        "codex_result_invalid", "Invalid Codex submission.", details={"problems": problems}
    )


def _submission(raw: dict) -> CodexTaskSubmissionV1:
    try:
        return CodexTaskSubmissionV1.model_validate(raw)
    except ValidationError as error:
        raise _invalid(
            [
                {
                    "code": item["type"],
                    "expected": item["msg"],
                    "actual": ".".join(map(str, item["loc"])),
                }
                for item in error.errors(include_input=False)
            ]
        ) from error


def _receipt(conn: Connection, row: RowMapping, *, replayed: bool) -> CodexSubmissionReceiptV1:
    task, released = receipt_details(conn, row)
    return CodexSubmissionReceiptV1(replayed=replayed, task=task, released_node_ids=released)


def _check(
    conn: Connection, row: RowMapping, raw: dict, checksum: str
) -> CodexSubmissionReceiptV1 | None:
    require_claim(row, raw.get("claim_id") or "")
    if row["result_digest"] and row["status"] in {"publishing", "succeeded"}:
        if row["result_digest"] != checksum:
            raise V2PersistenceError(
                "codex_task_already_finished", "Another result was already accepted."
            )
        return _receipt(conn, row, replayed=True)
    require_open(row)
    if raw.get("input_version") != row["input_version"]:
        raise V2PersistenceError(
            "codex_input_version_mismatch", "The assignment version does not match."
        )
    return None


def _duplicate_notice(
    conn: Connection, checksum: str, node_id: str
) -> tuple[CodexTaskErrorV1, ...]:
    duplicate = conn.scalar(
        select(AssetVersionRow.version_id)
        .where(AssetVersionRow.sha256 == checksum, AssetVersionRow.source_node_id != node_id)
        .limit(1)
    )
    if duplicate:
        return (
            CodexTaskErrorV1(
                code="file_already_used", message="Another node already uses this file."
            ),
        )
    return ()


def submit_result(
    workflow_id: str,
    task_id: str,
    submission: str,
    file: BinaryIO | None,
    *,
    settings: Settings,
    events: EventRepository,
    recovery: CodexResultRecovery,
) -> CodexSubmissionReceiptV1:
    try:
        raw = json.loads(submission)
        if not isinstance(raw, dict):
            raise ValueError
    except (ValueError, RecursionError) as error:
        raise _invalid(
            [{"code": "invalid_json", "expected": "submission object", "actual": "invalid"}]
        ) from error
    with transaction(events.database, write=False) as conn:
        row = get_row(conn, workflow_id, task_id)
        require_claim(row, raw.get("claim_id") or "")
        if not row["result_digest"]:
            require_open(row)
            if raw.get("input_version") != row["input_version"]:
                raise V2PersistenceError(
                    "codex_input_version_mismatch", "The assignment version does not match."
                )
        task = task_view(row)
    data = file.read(CODEX_MAX_FILE_BYTES.get(task.kind, 0) + 1) if file else None
    structured = raw.get("structured_content")
    if structured is None:
        structured = {"content": raw.get("text")}
    checksum = hashlib.sha256(data).hexdigest() if data is not None else digest(structured)
    if row["result_digest"]:
        with transaction(events.database, write=False) as conn:
            replay = _check(conn, get_row(conn, workflow_id, task_id), raw, checksum)
            if replay:
                return replay
    try:
        request = _submission(raw)
        facts, content, notices = validate_result(settings, task, request, data)
    except V2PersistenceError as error:
        if error.code != "codex_result_invalid":
            raise
        with transaction(events.database) as conn:
            current = get_row(conn, workflow_id, task_id)
            replay = _check(conn, current, raw, checksum)
            if replay:
                return replay
            now = datetime.now(timezone.utc)
            mark_seen(conn, current["session_id"], now)
            change_task(
                conn,
                events,
                task_id,
                now,
                error_json=CodexTaskErrorV1(
                    code=error.code, message=str(error), details=error.details, retryable=True
                ).model_dump_json(),
            )
        raise

    path = handoff_path(settings.media_data_dir, task_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = mkstemp(dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data if data is not None else json.dumps(content).encode())
            stream.flush()
            os.fsync(stream.fileno())
        del data
        with transaction(events.database) as conn:
            current = get_row(conn, workflow_id, task_id)
            replay = _check(conn, current, raw, checksum)
            if replay:
                return replay
            require_current_output(conn, task)
            now = datetime.now(timezone.utc)
            mark_seen(conn, current["session_id"], now)
            if facts:
                notices += _duplicate_notice(conn, checksum, task.node_id)
            result = CodexTaskResultV1(
                execution=request.execution,
                review_note=request.review_note,
                submitted_at=now,
                media=facts,
                notices=notices,
            )
            change_task(
                conn,
                events,
                task_id,
                now,
                status="publishing",
                stage="submitting",
                stage_note=None,
                error_json=None,
                result_digest=checksum,
                result_json=result.model_dump_json(),
            )
            os.replace(temporary, path)
    except V2PersistenceError as error:
        if error.code == "node_version_changed" and recovery.supersede(task, error):
            recovery.recover(workflow_id, task_id)
        raise
    finally:
        temporary.unlink(missing_ok=True)
    recovery.recover(workflow_id, task_id)
    with transaction(events.database, write=False) as conn:
        accepted = get_row(conn, workflow_id, task_id)
        if accepted["status"] not in {"publishing", "succeeded"}:
            require_open(accepted)
        return _receipt(conn, accepted, replayed=False)
