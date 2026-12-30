"""Canvas projections for current assignments and the dependency queue."""

from __future__ import annotations

from collections import Counter
from datetime import datetime
import json

from sqlalchemy import func, select
from sqlalchemy.engine import Connection

from app.persistence.agent_canvas_codex_sessions import CodexSessions
from app.persistence.agent_canvas_codex_tasks import task_query, task_view, transaction
from app.persistence.agent_canvas_executor_repository import executor_in_transaction
from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasCodexPlanItemRow as Plan,
    AgentCanvasCodexTaskRow as Task,
    AgentCanvasExecutionMemberRow as Member,
    AgentCanvasExecutionRow as Execution,
    AgentCanvasNodeExecutorRow as Choice,
    AgentCanvasWorkflowRow as Workflow,
    ProjectRow,
)
from app.schemas.agent_canvas import AgentCanvasWorkflowV2
from app.schemas.agent_canvas_codex import (
    CODEX_OPEN_TASK_STATUSES,
    CodexConnectionV1,
    CodexNodeStateV1,
    CodexProjectStateV1,
    CodexQueuedNodeV1,
    CodexTaskListV1,
)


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


def list_tasks(
    workflows: AgentCanvasWorkflowRepository,
    workflow_id: str,
    *,
    status: str,
    node_id: str | None,
    limit: int,
) -> CodexTaskListV1:
    workflow = workflows.get_workflow(workflow_id)
    with transaction(workflows.database, write=False) as conn:
        query = task_query(workflow_id)
        if status == "open":
            query = query.where(Task.status.in_(CODEX_OPEN_TASK_STATUSES))
        if node_id:
            query = query.where(Task.node_id == node_id)
        rows = conn.execute(
            query.order_by(Task.created_at.desc(), Task.task_id).limit(limit)
        ).mappings()
        return CodexTaskListV1(
            workflow_id=workflow_id,
            tasks=tuple(
                task_view(row, include_brief=row["status"] in CODEX_OPEN_TASK_STATUSES)
                for row in rows
            ),
            queued=tuple(
                q
                for q in _queued(conn, workflow).values()
                if node_id is None or node_id == q.node_id
            ),
        )


def project_state(
    workflows: AgentCanvasWorkflowRepository, events: EventRepository, workflow_id: str
) -> CodexProjectStateV1:
    workflow = workflows.get_workflow(workflow_id)
    sessions = CodexSessions(events).recent()
    session = next((s for s in sessions if s.connected), next(iter(sessions), None))
    with transaction(workflows.database, write=False) as conn:
        project = conn.execute(
            select(ProjectRow.name, Workflow.updated_at)
            .join(Workflow, Workflow.project_id == ProjectRow.project_id)
            .where(Workflow.workflow_id == workflow_id)
        ).one()
        executor = executor_in_transaction(conn, workflow_id)
        overrides = dict(
            conn.execute(
                select(Choice.node_id, Choice.executor).where(Choice.workflow_id == workflow_id)
            ).all()
        )
        newest = (
            select(Task.node_id, func.max(Task.attempt_no).label("attempt"))
            .where(Task.workflow_id == workflow_id)
            .group_by(Task.node_id)
            .subquery()
        )
        rows = conn.execute(
            task_query(workflow_id).join(
                newest, (newest.c.node_id == Task.node_id) & (newest.c.attempt == Task.attempt_no)
            )
        ).mappings()
        tasks = {row["node_id"]: task_view(row, include_brief=False) for row in rows}
        queue = _queued(conn, workflow)
    nodes = tuple(
        CodexNodeStateV1(
            node_id=n.node_id,
            executor=overrides.get(n.node_id, executor),
            executor_source="node" if n.node_id in overrides else "project",
            task=tasks.get(n.node_id),
            queued=queue.get(n.node_id),
        )
        for n in workflow.nodes
    )
    return CodexProjectStateV1(
        project_id=workflow.project_id,
        workflow_id=workflow_id,
        project_name=project.name,
        generation_executor=executor,
        provider_node_ids=tuple(
            sorted(n.node_id for n in nodes if overrides.get(n.node_id) == "provider")
        ),
        nodes=nodes,
        queued_count=len(queue),
        connection=CodexConnectionV1(
            connected=bool(session and session.connected), session=session
        ),
        counts=Counter(n.task.status for n in nodes if n.task),
        updated_at=max(
            [datetime.fromisoformat(project.updated_at), *(t.updated_at for t in tasks.values())]
        ),
    )
