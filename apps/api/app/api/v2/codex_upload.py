"""Bound Codex submissions before Starlette can spool an upload."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timezone
import json
from typing import BinaryIO

from starlette.concurrency import run_in_threadpool
from starlette.datastructures import FormData, UploadFile
from starlette.formparsers import FormParser, MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect, Request

from app.persistence.agent_canvas_codex_sessions import mark_seen
from app.persistence.agent_canvas_codex_tasks import (
    change_task,
    get_row,
    require_claim,
    require_open,
    task_view,
    transaction,
)
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.schemas.agent_canvas_codex import CODEX_MAX_FILE_BYTES, CodexTaskErrorV1

# Multipart framing and the JSON submission are separate from the file allowance.
_ENVELOPE = 1024 * 1024
_ACCEPTED = {"publishing", "succeeded"}
_DISCARD_SECONDS = 30
SUBMISSION_BODY = {
    "requestBody": {
        "required": True,
        "content": {
            "multipart/form-data": {
                "schema": {
                    "type": "object",
                    "required": ["submission"],
                    "properties": {
                        "submission": {"type": "string"},
                        "file": {"type": "string", "format": "binary"},
                    },
                }
            }
        },
    }
}


def _file_limit(events: EventRepository, workflow_id: str, task_id: str) -> int:
    with transaction(events.database, write=False) as conn:
        row = get_row(conn, workflow_id, task_id)
        if not row["claim_id"]:
            raise V2PersistenceError("codex_claim_lost", "This task claim is no longer current.")
        if row["status"] not in _ACCEPTED:
            require_open(row)
        task = task_view(row)
        limit = CODEX_MAX_FILE_BYTES.get(task.kind, 0)
        if task.brief and task.brief.output.maximum_bytes:
            limit = min(limit, task.brief.output.maximum_bytes)
        return limit


def _invalid(code: str, expected: object, actual: object) -> V2PersistenceError:
    return V2PersistenceError(
        "codex_result_invalid",
        "Invalid Codex submission.",
        details={"problems": [{"code": code, "expected": expected, "actual": actual}]},
    )


class _TooLarge(MultiPartException):
    def __init__(self, limit: int, size: int) -> None:
        super().__init__("Upload exceeds the task limit.")
        self.error = (
            _invalid("unexpected_file", "text", "file")
            if not limit
            else _invalid("file_too_large", limit, size)
        )


class _ResultParser(MultiPartParser):
    def __init__(self, request: Request, limit: int) -> None:
        super().__init__(
            request.headers, _bounded(request, limit + _ENVELOPE), max_files=1, max_fields=1
        )
        self.limit = limit
        self.size = 0
        self.complete = False

    def on_end(self) -> None:
        self.complete = True

    async def parse(self) -> FormData:
        # A disconnect or missing final boundary can leave a file outside FormData.
        try:
            form = await super().parse()
            if not self.complete:
                raise MultiPartException("Incomplete upload.")
            return form
        except BaseException:
            for file in self._files_to_close_on_error:
                file.close()
            raise

    def on_part_data(self, data: bytes, start: int, end: int) -> None:
        if self._current_part.file is not None:
            self.size += end - start
            if self.size > self.limit:
                raise _TooLarge(self.limit, self.size)
        super().on_part_data(data, start, end)


async def _bounded(request: Request, maximum: int) -> AsyncIterator[bytes]:
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > maximum:
            raise _TooLarge(maximum, total)
        yield chunk


def _record_refusal(
    events: EventRepository,
    workflow_id: str,
    task_id: str,
    submission: str,
    error: V2PersistenceError,
) -> None:
    # Only an authenticated submission may change the task's visible validation error.
    try:
        raw = json.loads(submission)
    except (ValueError, RecursionError):
        return
    if not isinstance(raw, dict):
        return
    with transaction(events.database) as conn:
        row = get_row(conn, workflow_id, task_id)
        require_claim(row, raw.get("claim_id") or "")
        if row["status"] in _ACCEPTED:
            raise V2PersistenceError(
                "codex_task_already_finished", "Another result was already accepted."
            )
        require_open(row)
        if row["input_version"] != raw.get("input_version"):
            raise V2PersistenceError(
                "codex_input_version_mismatch", "The assignment version does not match."
            )
        now = datetime.now(timezone.utc)
        mark_seen(conn, row["session_id"], now)
        change_task(
            conn,
            events,
            task_id,
            now,
            error_json=CodexTaskErrorV1(
                code=error.code, message=str(error), details=error.details, retryable=True
            ).model_dump_json(),
        )


async def _discard(request: Request) -> None:
    # Starlette refuses to read a body again that has already arrived completely.
    with suppress(ClientDisconnect, RuntimeError):
        async for _ in request.stream():
            pass


async def _form(
    request: Request, events: EventRepository, workflow_id: str, task_id: str
) -> FormData:
    limit = await run_in_threadpool(_file_limit, events, workflow_id, task_id)
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media_type == "application/x-www-form-urlencoded":
        limit = 0
    length = request.headers.get("content-length", "0")
    if not length.isdecimal() or len(length) > 20:
        raise _invalid("invalid_form", "content length", "invalid")
    if int(length) > limit + _ENVELOPE:
        raise _TooLarge(limit, int(length)).error
    if media_type == "multipart/form-data":
        parser = _ResultParser(request, limit)
    elif media_type == "application/x-www-form-urlencoded":
        parser = FormParser(request.headers, _bounded(request, _ENVELOPE))
    else:
        raise _invalid("invalid_form", "submission form", "invalid")
    try:
        return await parser.parse()
    except _TooLarge as exc:
        if isinstance(parser, _ResultParser):
            submission = dict(parser.items).get("submission")
            if isinstance(submission, str):
                await run_in_threadpool(
                    _record_refusal, events, workflow_id, task_id, submission, exc.error
                )
        raise exc.error from None
    except (MultiPartException, ValueError):
        raise _invalid("invalid_form", "submission form", "invalid") from None


@asynccontextmanager
async def read_submission(
    request: Request, events: EventRepository, workflow_id: str, task_id: str
) -> AsyncIterator[tuple[str, BinaryIO | None, str | None]]:
    try:
        form = await _form(request, events, workflow_id, task_id)
    except V2PersistenceError:
        # Closing a connection on which the client still sends resets it, and the reason for
        # the refusal is lost. The rest of the body is received without being stored.
        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(_discard(request), _DISCARD_SECONDS)
        raise
    try:
        submission = form.get("submission")
        file = form.get("file")
        if not isinstance(submission, str) or (
            file is not None and not isinstance(file, UploadFile)
        ):
            raise _invalid("invalid_form", "submission and optional file", "invalid")
        yield submission, file.file if file else None, file.filename if file else None
    finally:
        await form.close()
