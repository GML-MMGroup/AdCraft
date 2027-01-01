"""Canvas projections for current assignments and the dependency queue."""

from __future__ import annotations

from collections import Counter
from collections.abc import Sequence
from datetime import datetime
import json

from sqlalchemy import func, select
from sqlalchemy.engine import Connection, RowMapping

from app.persistence.agent_canvas_codex_sessions import project_session
from app.persistence.agent_canvas_codex_tasks import task_query, task_view, transaction
from app.persistence.agent_canvas_executor_repository import (
    executor_in_transaction,
    live_node_choices,
    provider_node_ids,
)
from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.models import (
    AgentCanvasCodexPlanItemRow as Plan,
    AgentCanvasCodexTaskRow as Task,
    AgentCanvasDocumentRow as Document,
    AgentCanvasExecutionMemberRow as Member,
    AgentCanvasExecutionRow as Execution,
    AgentCanvasWorkflowRow as Workflow,
    ProjectRow,
)
from app.schemas.agent_canvas import AgentCanvasWorkflowV2, node_text
from app.schemas.agent_canvas_codex import (
    CODEX_OPEN_TASK_STATUSES,
    CodexConnectionV1,
    CodexNodeStateV1,
    CodexProjectStateV1,
    CodexQueuedNodeV1,
    CodexTaskListV1,
    CodexTaskV1,
)
from app.services.agent_canvas_codex_dispatch import codex_dependencies

# How a run without a task of its own ended, in the words of a task.
_ENDED_RUNS = {
    "skipped_dependency": "blocked",
    "blocked": "blocked",
    "failed": "failed",
    "cancelled": "cancelled",
}


def _queued(conn: Connection, workflow: AgentCanvasWorkflowV2) -> dict[str, CodexQueuedNodeV1]:
    nodes = {node.node_id: node for node in workflow.nodes}
    rows = conn.execute(
        select(Member, Plan.shot_number)
        .join(Execution, Member.execution_id == Execution.execution_id)
        .outerjoin(
            Plan, (Plan.node_id == Member.node_id) & (Plan.workflow_id == Member.workflow_id)
        )
        .where(
            Member.workflow_id == workflow.workflow_id,
            Member.state.in_(("waiting", "queued", "running")),
            Member.provider_task_id.is_(None),
            Execution.status.in_(("queued", "running", "waiting")),
        )
        .order_by(Member.member_order)
    ).mappings()
    queued = {}
    for row in rows:
        node = nodes.get(row["node_id"])
        if not node or node.node_type == "editing":
            continue
        meta = json.loads(row["prompt_metadata_json"])
        if "codex" not in (
            meta.get("generation_executor"),
            meta.get("dispatch_executor"),
            executor_in_transaction(conn, workflow.workflow_id, node.node_id),
        ):
            continue
        queued[node.node_id] = CodexQueuedNodeV1(
            node_id=node.node_id,
            title=node.title[:400],
            kind="text" if node.node_type == "script" else node.node_type,
            shot_number=row["shot_number"],
            waiting_for_node_ids=json.loads(row["waiting_for_node_ids_json"]),
        )
    return queued


def visible_tasks(
    workflow: AgentCanvasWorkflowV2,
    rows: Sequence[RowMapping],
    *,
    queue: dict[str, CodexQueuedNodeV1] | None = None,
    include_brief: bool = True,
) -> tuple[CodexTaskV1, ...]:
    """Only a first claim refreshes its inputs. Released claims keep the frozen brief."""
    targets = {
        row["node_id"] for row in rows if row["status"] == "waiting" and not row["claim_count"]
    }
    waiting, _, errors = codex_dependencies(workflow, {}, targets)
    tasks = []
    for row in rows:
        task = task_view(
            row,
            include_brief=include_brief
            and (queue is None or row["status"] in CODEX_OPEN_TASK_STATUSES),
        )
        if task.status == "waiting" and not row["claim_count"] and task.node_id in errors:
            error = errors[task.node_id]
            if queue is not None and error.code == "binding_source_not_ready":
                queue[task.node_id] = CodexQueuedNodeV1(
                    node_id=task.node_id,
                    title=task.title,
                    kind=task.kind,
                    shot_number=task.shot_number,
                    waiting_for_node_ids=waiting[task.node_id],
                )
                continue
            task = task.model_copy(update={"status": "blocked", "brief": None, "error": error})
        tasks.append(task)
    return tuple(tasks)


def list_tasks(
    workflows: AgentCanvasWorkflowRepository,
    workflow_id: str,
    *,
    status: str,
    node_id: str | None,
    limit: int,
) -> CodexTaskListV1:
    with transaction(workflows.database, write=False) as conn:
        workflow = workflows.get_workflow(workflow_id, connection=conn)
        queue = _queued(conn, workflow)
        query = task_query(workflow_id)
        if status == "open":
            query = query.where(Task.status.in_(CODEX_OPEN_TASK_STATUSES))
        if node_id:
            query = query.where(Task.node_id == node_id)
        rows = (
            conn.execute(query.order_by(Task.created_at.desc(), Task.task_id).limit(limit))
            .mappings()
            .all()
        )
        return CodexTaskListV1(
            workflow_id=workflow_id,
            tasks=visible_tasks(workflow, rows, queue=queue),
            queued=tuple(q for q in queue.values() if node_id is None or node_id == q.node_id),
        )


def project_state(
    workflows: AgentCanvasWorkflowRepository, workflow_id: str
) -> CodexProjectStateV1:
    with transaction(workflows.database, write=False) as conn:
        workflow = workflows.get_workflow(workflow_id, connection=conn)
        session = project_session(conn, workflow_id)
        project = conn.execute(
            select(ProjectRow.name, Workflow.updated_at)
            .join(Workflow, Workflow.project_id == ProjectRow.project_id)
            .where(Workflow.workflow_id == workflow_id)
        ).one()
        executor = executor_in_transaction(conn, workflow_id)
        overrides = live_node_choices(conn, workflow_id)
        newest = (
            select(Task.node_id, func.max(Task.attempt_no).label("attempt"))
            .where(Task.workflow_id == workflow_id)
            .group_by(Task.node_id)
            .subquery()
        )
        rows = (
            conn.execute(
                task_query(workflow_id).join(
                    newest,
                    (newest.c.node_id == Task.node_id) & (newest.c.attempt == Task.attempt_no),
                )
            )
            .mappings()
            .all()
        )
        queue = _queued(conn, workflow)
        latest = visible_tasks(workflow, rows, queue=queue, include_brief=False)
        with_task = set(
            conn.scalars(
                select(Member.member_id).where(
                    Member.workflow_id == workflow_id,
                    func.json_extract(Member.prompt_metadata_json, "$.dispatch_executor")
                    == "codex",
                )
            )
        )
        written = {
            node_id: datetime.fromisoformat(time)
            for node_id, time in conn.execute(
                select(Document.node_id, Document.updated_at).where(
                    Document.workflow_id == workflow_id
                )
            )
        }
    tasks = {task.node_id: task for task in latest}
    counts = Counter()
    nodes = []
    for node in workflow.nodes:
        node_id = node.node_id
        uses = overrides.get(node_id, executor)
        task = tasks.get(node_id)
        attempt = node.latest_attempt
        if node_id in queue or (attempt and attempt.member_id not in with_task):
            # The newest run has no task of its own, so an earlier one is history.
            task = None
        status = task.status if task else attempt and _ENDED_RUNS.get(attempt.status)
        rewritten = False
        if node_id in queue:
            status = None
        elif node.node_type in ("script", "text") and not (task and task.finished_at is None):
            # A new title or prompt also renews the node, but brings no result.
            changed = written.get(node_id)
            rewritten = bool(
                status not in (None, "succeeded")
                and changed
                and all(not run or changed > run.updated_at for run in (task, attempt))
            )
            if rewritten or status == "succeeded":
                blank = not (node_text(node.structured_content) or "").strip()
                status = None if blank else "succeeded"
            if task and task.status != status:
                task = None
        if status and (task or uses == "codex"):
            counts[status] += 1
        nodes.append(
            CodexNodeStateV1(
                node_id=node_id,
                executor=uses,
                executor_source="node" if node_id in overrides else "project",
                task=task,
                queued=queue.get(node_id),
                rewritten=rewritten,
            )
        )
    return CodexProjectStateV1(
        project_id=workflow.project_id,
        workflow_id=workflow_id,
        project_name=project.name,
        generation_executor=executor,
        provider_node_ids=provider_node_ids(overrides),
        nodes=tuple(nodes),
        queued_count=len(queue),
        connection=CodexConnectionV1(
            connected=bool(session and session.connected), session=session
        ),
        counts=counts,
        updated_at=max(
            [datetime.fromisoformat(project.updated_at), *(task.updated_at for task in latest)]
        ),
    )
