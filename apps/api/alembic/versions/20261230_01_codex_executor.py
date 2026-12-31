"""Let a project be carried out by the user's own Codex conversation.

Adds the project and node executor choice, the tasks a Codex conversation claims,
the abilities it reports, the record of calls to outside model providers, a Codex
storyboard plan with its stable keys, and earlier versions of text results.
"""

from alembic import op
import sqlalchemy as sa

revision = "20261230_01"
down_revision = "20261113_01"
branch_labels = None
depends_on = None

_NEW_TABLES = (
    "agent_canvas_node_text_versions",
    "agent_canvas_codex_plan_items",
    "agent_canvas_codex_plans",
    "agent_canvas_outside_calls",
    "agent_canvas_codex_tasks",
    "agent_canvas_codex_sessions",
    "agent_canvas_node_executors",
)


def _workflow_id() -> sa.Column:
    return sa.Column(
        "workflow_id",
        sa.Text(),
        sa.ForeignKey("agent_canvas_workflows.workflow_id", ondelete="CASCADE"),
        nullable=False,
    )


def upgrade() -> None:
    op.add_column("agent_canvas_editing_exports", sa.Column("pending_storage_key", sa.Text()))
    op.add_column("agent_canvas_editing_exports", sa.Column("work_files_json", sa.Text()))
    with op.batch_alter_table("agent_canvas_execution_settings") as batch:
        batch.add_column(
            sa.Column("generation_executor", sa.Text(), nullable=False, server_default="provider")
        )
        batch.create_check_constraint(
            "ck_agent_canvas_execution_settings_executor",
            "generation_executor IN ('provider', 'codex')",
        )

    op.create_table(
        "agent_canvas_node_executors",
        sa.Column("node_id", sa.Text(), primary_key=True),
        _workflow_id(),
        sa.Column("executor", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.CheckConstraint(
            "executor IN ('provider', 'codex')",
            name="ck_agent_canvas_node_executors_executor",
        ),
    )
    op.create_index(
        "ix_agent_canvas_node_executors_workflow", "agent_canvas_node_executors", ["workflow_id"]
    )

    op.create_table(
        "agent_canvas_codex_sessions",
        sa.Column("session_id", sa.Text(), primary_key=True),
        sa.Column("report_json", sa.Text(), nullable=False),
        sa.Column("workflow_ids_json", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("last_seen_at", sa.Text(), nullable=False),
        sa.Column("ended_at", sa.Text(), nullable=True),
    )
    op.create_index(
        "ix_agent_canvas_codex_sessions_seen", "agent_canvas_codex_sessions", ["last_seen_at"]
    )

    op.create_table(
        "agent_canvas_codex_tasks",
        sa.Column("task_id", sa.Text(), primary_key=True),
        _workflow_id(),
        sa.Column("execution_id", sa.Text(), nullable=False),
        sa.Column("member_id", sa.Text(), nullable=False),
        sa.Column("node_id", sa.Text(), nullable=False),
        sa.Column("attempt_no", sa.Integer(), nullable=False),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("stage", sa.Text(), nullable=True),
        sa.Column("stage_note", sa.Text(), nullable=True),
        sa.Column("input_version", sa.Text(), nullable=False),
        sa.Column("brief_json", sa.Text(), nullable=False),
        sa.Column("claim_id", sa.Text(), nullable=True),
        sa.Column("own_file", sa.Boolean(), nullable=False, server_default="0"),
        sa.Column("claim_tool", sa.Text(), nullable=True),
        sa.Column("upload_name", sa.Text(), nullable=True),
        sa.Column("session_id", sa.Text(), nullable=True),
        sa.Column("agent_json", sa.Text(), nullable=True),
        sa.Column("claimed_at", sa.Text(), nullable=True),
        sa.Column("claim_expires_at", sa.Text(), nullable=True),
        sa.Column("claim_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("result_digest", sa.Text(), nullable=True),
        sa.Column("result_json", sa.Text(), nullable=True),
        sa.Column("asset_id", sa.Text(), nullable=True),
        sa.Column("version_id", sa.Text(), nullable=True),
        sa.Column("error_json", sa.Text(), nullable=True),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.Column("finished_at", sa.Text(), nullable=True),
        sa.CheckConstraint(
            "kind IN ('text', 'image', 'video', 'audio')",
            name="ck_agent_canvas_codex_tasks_kind",
        ),
        sa.CheckConstraint(
            "status IN ('waiting', 'claimed', 'publishing', 'succeeded', 'blocked', "
            "'failed', 'cancelled', 'superseded')",
            name="ck_agent_canvas_codex_tasks_status",
        ),
        sa.CheckConstraint(
            "attempt_no > 0 AND revision > 0 AND claim_count >= 0",
            name="ck_agent_canvas_codex_tasks_counters",
        ),
        sa.UniqueConstraint("node_id", "attempt_no", name="uq_agent_canvas_codex_tasks_attempt"),
    )
    op.create_index(
        "ix_agent_canvas_codex_tasks_workflow",
        "agent_canvas_codex_tasks",
        ["workflow_id", "status", "created_at"],
    )
    op.create_index(
        "ix_agent_canvas_codex_tasks_version", "agent_canvas_codex_tasks", ["version_id"]
    )
    op.create_index(
        "uq_agent_canvas_codex_tasks_open_node",
        "agent_canvas_codex_tasks",
        ["node_id"],
        unique=True,
        sqlite_where=sa.text("status IN ('waiting', 'claimed', 'publishing')"),
    )

    op.create_table(
        "agent_canvas_outside_calls",
        sa.Column("call_id", sa.Text(), primary_key=True),
        _workflow_id(),
        sa.Column("node_id", sa.Text(), nullable=True),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("operation", sa.Text(), nullable=False),
        sa.Column("provider", sa.Text(), nullable=True),
        sa.Column("model_id", sa.Text(), nullable=True),
        sa.Column("decision", sa.Text(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=True),
        sa.Column("executor", sa.Text(), nullable=False),
        sa.Column("event_seq", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.CheckConstraint(
            "decision IN ('sent', 'refused')", name="ck_agent_canvas_outside_calls_decision"
        ),
        sa.CheckConstraint(
            "executor IN ('provider', 'codex')", name="ck_agent_canvas_outside_calls_executor"
        ),
    )
    op.create_index(
        "ix_agent_canvas_outside_calls_workflow",
        "agent_canvas_outside_calls",
        ["workflow_id", "created_at"],
    )

    op.create_table(
        "agent_canvas_codex_plans",
        sa.Column(
            "workflow_id",
            sa.Text(),
            sa.ForeignKey("agent_canvas_workflows.workflow_id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("target_seconds", sa.Float(), nullable=True),
        sa.Column("aspect_ratio", sa.Text(), nullable=True),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
    )

    op.create_table(
        "agent_canvas_codex_plan_items",
        _workflow_id(),
        sa.Column("item_key", sa.Text(), nullable=False),
        sa.Column("node_id", sa.Text(), nullable=False),
        sa.Column("purpose", sa.Text(), nullable=False),
        sa.Column("shot_number", sa.Integer(), nullable=True),
        sa.Column("shot_seconds", sa.Float(), nullable=True),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("workflow_id", "item_key", name="pk_agent_canvas_codex_plan_items"),
        sa.UniqueConstraint("workflow_id", "node_id", name="uq_agent_canvas_codex_plan_items_node"),
    )

    op.create_table(
        "agent_canvas_node_text_versions",
        sa.Column("text_version_id", sa.Text(), primary_key=True),
        sa.Column("history_only", sa.Boolean(), nullable=False, server_default="0"),
        _workflow_id(),
        sa.Column("node_id", sa.Text(), nullable=False),
        sa.Column("version_no", sa.Integer(), nullable=False),
        sa.Column("content_json", sa.Text(), nullable=False),
        sa.Column("content_digest", sa.Text(), nullable=False),
        sa.Column("origin", sa.Text(), nullable=False),
        sa.Column("task_id", sa.Text(), nullable=True),
        sa.Column("detail_json", sa.Text(), nullable=False, server_default="{}"),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.CheckConstraint(
            "origin IN ('user', 'codex', 'provider', 'unknown')",
            name="ck_agent_canvas_node_text_versions_origin",
        ),
        sa.UniqueConstraint(
            "node_id", "version_no", name="uq_agent_canvas_node_text_versions_number"
        ),
    )
    op.create_index(
        "ix_agent_canvas_node_text_versions_workflow",
        "agent_canvas_node_text_versions",
        ["workflow_id", "node_id"],
    )


def downgrade() -> None:
    connection = op.get_bind()
    used = [
        table
        for table in ("agent_canvas_codex_tasks", "agent_canvas_node_text_versions")
        if connection.execute(sa.text(f"SELECT 1 FROM {table} LIMIT 1")).first()
    ]
    if used:
        raise RuntimeError("Restore a pre-upgrade backup before removing Codex task history.")
    for table in _NEW_TABLES:
        op.drop_table(table)
    op.drop_column("agent_canvas_editing_exports", "work_files_json")
    op.drop_column("agent_canvas_editing_exports", "pending_storage_key")
    with op.batch_alter_table("agent_canvas_execution_settings") as batch:
        batch.drop_constraint("ck_agent_canvas_execution_settings_executor", type_="check")
        batch.drop_column("generation_executor")
