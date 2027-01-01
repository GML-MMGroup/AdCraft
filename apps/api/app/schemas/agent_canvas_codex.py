"""Wire contracts for projects that the user's own Codex conversation carries out.

AdCraft offers tasks and keeps the results. The Codex conversation claims a task, does the
work with its own models and tools, and hands the finished file back. AdCraft never starts
Codex and never reads its login.
"""

from __future__ import annotations

from datetime import datetime
import re
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    JsonValue,
    StrictBool,
    model_validator,
)

from app.schemas.agent_canvas import CanvasCreativeRoleV2, CanvasNodeStatusV2, CanvasNodeTypeV2
from app.schemas.agent_canvas_execution_settings import (
    GenerationExecutorV1,
    MediaExecutionModeV2,
)


# A claim stays valid this long after the claim itself or its last progress report. A mere
# heartbeat does not extend it: an open but idle conversation must not hold tasks back.
CODEX_CLAIM_TTL_SECONDS = 30 * 60
# A conversation counts as connected this long after AdCraft last heard from it.
CODEX_SESSION_TTL_SECONDS = 3 * 60
CODEX_ASPECT_RATIO_TOLERANCE = 0.03
CODEX_MAX_TEXT_CHARACTERS = 60_000
CODEX_MAX_FULL_PROMPT_CHARACTERS = 2 * CODEX_MAX_TEXT_CHARACTERS
CODEX_MAX_FILE_BYTES = {"image": 40_000_000, "video": 600_000_000, "audio": 120_000_000}
CODEX_OPEN_TASK_STATUSES = frozenset({"waiting", "claimed", "publishing"})

NodeExecutorChoiceV1 = Literal["inherit", "provider", "codex"]
CodexTaskKindV1 = Literal["text", "image", "video", "audio"]
CodexTaskStatusV1 = Literal[
    "waiting",
    "claimed",
    "publishing",
    "succeeded",
    "blocked",
    "failed",
    "cancelled",
    "superseded",
]
CodexTaskStageV1 = Literal["preparing", "designing", "generating", "checking", "submitting"]
CodexAgentRoleV1 = Literal[
    "main", "planning", "storyboard", "image", "video", "audio", "review", "other"
]
CodexExecutionMethodV1 = Literal["native_tool", "model_text", "local_composition", "user_file"]
CodexAbilityNameV1 = Literal["text", "reference_input", "image", "video", "audio", "file_return"]
CodexAbilityStateV1 = Literal["available", "unavailable", "unknown"]
CodexTaskProblemV1 = Literal[
    "ability_missing",
    "permission_denied",
    "quota_exhausted",
    "model_unavailable",
    "content_refused",
    "input_unusable",
    "tool_error",
    "other",
]
ResultOriginV1 = Literal[
    "user_upload", "codex", "provider", "editing_export", "derived", "library", "unknown"
]

Identifier = Annotated[str, Field(min_length=1, max_length=160)]
ShortText = Annotated[str, Field(min_length=1, max_length=160)]
# A node may have a longer title. No task may fail over a name that is only shown.
ShownTitle = Annotated[
    str, Field(min_length=1, max_length=400), BeforeValidator(lambda title: title[:400])
]
Sha256 = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
SessionId = Annotated[str, Field(pattern=r"^cxs_[A-Za-z0-9_-]{8,80}$")]
ItemKey = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,59}$")]


class _CodexModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- What a Codex conversation can do -------------------------------------------------------


class CodexAbilityV1(_CodexModel):
    """One separately checked ability. ``unavailable`` always says why."""

    state: CodexAbilityStateV1
    tool: str | None = Field(default=None, max_length=160)
    model: str | None = Field(default=None, max_length=160)
    runs_in: Literal["main", "subagent", "both"] | None = None
    reason: str | None = Field(default=None, max_length=400)

    @model_validator(mode="after")
    def explain_missing_ability(self) -> "CodexAbilityV1":
        if self.state == "unavailable" and not (self.reason or "").strip():
            raise ValueError("An unavailable ability needs a reason.")
        return self


def _model_name(name: str | None) -> str:
    """People write "GPT 6.3 Astra" where the host lists "gpt-6.3-astra"."""
    return "-".join(re.split(r"[\s_-]+", (name or "").strip())).casefold()


class CodexAgentModelV1(_CodexModel):
    """The subagent model the user asked for, and the one really used."""

    requested: str | None = Field(default=None, max_length=160)
    used: str | None = Field(default=None, max_length=160)
    available: tuple[ShortText, ...] = Field(default=(), max_length=40)
    reason: str | None = Field(default=None, max_length=400)

    @model_validator(mode="after")
    def explain_model_change(self) -> "CodexAgentModelV1":
        changed = _model_name(self.used) != _model_name(self.requested)
        if self.requested and changed and not (self.reason or "").strip():
            raise ValueError("Using another model than the requested one needs a reason.")
        return self


class CodexSessionReportV1(_CodexModel):
    session_id: SessionId
    # The project this conversation takes over. Later reports can name further projects.
    workflow_id: Identifier | None = None
    label: str | None = Field(default=None, max_length=120)
    client_version: str | None = Field(default=None, max_length=80)
    abilities: dict[CodexAbilityNameV1, CodexAbilityV1]
    agent_model: CodexAgentModelV1 = CodexAgentModelV1()

    @model_validator(mode="after")
    def report_every_ability(self) -> "CodexSessionReportV1":
        missing = {"text", "reference_input", "image", "video", "audio", "file_return"}.difference(
            self.abilities
        )
        if missing:
            raise ValueError(f"Abilities missing from the report: {', '.join(sorted(missing))}.")
        return self


class CodexSessionV1(CodexSessionReportV1):
    connected: bool
    created_at: datetime
    last_seen_at: datetime
    ended_at: datetime | None = None


class CodexSessionListV1(_CodexModel):
    sessions: tuple[CodexSessionV1, ...] = ()


# --- The frozen assignment --------------------------------------------------------------------


class CodexTaskInputV1(_CodexModel):
    """One input the task may use, pinned to an exact version."""

    input_id: Identifier
    order: int = Field(ge=1)
    label: ShortText
    media_type: CodexTaskKindV1
    input_role: Literal["text_context", "image_reference", "video_reference", "audio_reference"]
    title: ShownTitle
    creative_role: str | None = Field(default=None, max_length=160)
    source_node_id: str | None = Field(default=None, max_length=160)
    asset_id: str | None = Field(default=None, max_length=160)
    version_id: str | None = Field(default=None, max_length=160)
    version_no: int | None = Field(default=None, ge=1)
    origin: ResultOriginV1 = "unknown"
    sha256: Sha256 | None = None
    mime_type: str | None = Field(default=None, max_length=120)
    size_bytes: int | None = Field(default=None, ge=0)
    width: int | None = Field(default=None, ge=1)
    height: int | None = Field(default=None, ge=1)
    duration_seconds: float | None = Field(default=None, ge=0)
    has_audio: bool | None = None
    # Relative to the API address, pinned to version_id: /api/v2/assets/{id}/content?v=...
    content_url: str | None = Field(default=None, max_length=600)
    file_name: str | None = Field(default=None, max_length=120)
    text: str | None = Field(default=None, max_length=CODEX_MAX_TEXT_CHARACTERS)
    instruction: str | None = Field(default=None, max_length=2000)


class CodexOutputSpecV1(_CodexModel):
    """What the returned result has to be. Unset values are not checked."""

    media_type: CodexTaskKindV1
    aspect_ratio: str | None = Field(default=None, pattern=r"^\d{1,4}:\d{1,4}$")
    aspect_ratio_tolerance: float = Field(default=CODEX_ASPECT_RATIO_TOLERANCE, ge=0, le=0.5)
    # A wish, not a condition: Codex tools choose the exact pixel size themselves.
    preferred_width: int | None = Field(default=None, ge=1)
    preferred_height: int | None = Field(default=None, ge=1)
    duration_seconds: float | None = Field(default=None, gt=0)
    minimum_duration_seconds: float | None = Field(default=None, gt=0)
    maximum_duration_seconds: float | None = Field(default=None, gt=0)
    needs_audio: bool = False
    mime_types: tuple[ShortText, ...] = ()
    maximum_bytes: int | None = Field(default=None, ge=1)


class CodexTaskScopeV1(_CodexModel):
    """What the user's permission for this task covers."""

    allowed_version_ids: tuple[Identifier, ...] = ()
    outside_providers_allowed: Literal[False] = False
    extra_payment_allowed: Literal[False] = False
    replaces_current_result: bool = False


class CodexShotV1(_CodexModel):
    number: int = Field(ge=1, le=200)
    seconds: float = Field(gt=0, le=600)
    start_seconds: float | None = Field(default=None, ge=0)
    total: int | None = Field(default=None, ge=1)


class CodexTaskBriefV1(_CodexModel):
    language: Literal["zh", "en"] = "zh"
    project_name: str = Field(min_length=1, max_length=400)
    # The creative request the user sees on the node.
    request: str = Field(max_length=CODEX_MAX_TEXT_CHARACTERS)
    # AdCraft's complete instructions for this result, with its own rules added.
    full_prompt: str = Field(max_length=CODEX_MAX_FULL_PROMPT_CHARACTERS)
    negative_prompt: str | None = Field(default=None, max_length=20_000)
    world_setting: str | None = Field(default=None, max_length=CODEX_MAX_TEXT_CHARACTERS)
    shot: CodexShotV1 | None = None
    parameters: dict[str, JsonValue] = Field(default_factory=dict)
    inputs: tuple[CodexTaskInputV1, ...] = ()
    output: CodexOutputSpecV1
    scope: CodexTaskScopeV1 = CodexTaskScopeV1()
    # The node's present result when this is a redo. It stays viewable as an earlier version.
    previous_result: CodexTaskInputV1 | None = None


# --- Tasks ------------------------------------------------------------------------------------


class CodexTaskAgentV1(_CodexModel):
    role: CodexAgentRoleV1
    label: str = Field(min_length=1, max_length=80)
    model: str | None = Field(default=None, max_length=160)


class CodexTaskExecutionV1(_CodexModel):
    """Who really made the result, and with what."""

    agent: CodexTaskAgentV1
    method: CodexExecutionMethodV1
    tool: str | None = Field(default=None, max_length=160)
    model: str | None = Field(default=None, max_length=160)

    @model_validator(mode="after")
    def name_the_tool(self) -> "CodexTaskExecutionV1":
        if self.method in {"native_tool", "local_composition"} and not (self.tool or "").strip():
            raise ValueError("Name the tool that made the result.")
        return self


class CodexTaskClaimV1(_CodexModel):
    session_id: SessionId
    agent: CodexTaskAgentV1
    claimed_at: datetime
    expires_at: datetime
    expired: bool
    count: int = Field(ge=1)
    # The result will be a file of the user, so no generator is needed.
    own_file: bool = False


class CodexMediaFactsV1(_CodexModel):
    """Measured by AdCraft on the stored file, not taken from the sender."""

    mime_type: str = Field(min_length=1, max_length=120)
    size_bytes: int = Field(ge=1)
    sha256: Sha256
    width: int | None = Field(default=None, ge=1)
    height: int | None = Field(default=None, ge=1)
    duration_seconds: float | None = Field(default=None, ge=0)
    frame_rate: float | None = Field(default=None, gt=0)
    has_audio: bool | None = None


class CodexTaskErrorV1(_CodexModel):
    code: Identifier
    message: str = Field(min_length=1, max_length=1024)
    retryable: bool = False
    details: dict[str, JsonValue] = Field(default_factory=dict)


class CodexTaskResultV1(_CodexModel):
    execution: CodexTaskExecutionV1
    review_note: str | None = Field(default=None, max_length=600)
    asset_id: str | None = Field(default=None, max_length=160)
    version_id: str | None = Field(default=None, max_length=160)
    version_no: int | None = Field(default=None, ge=1)
    text_version_id: str | None = Field(default=None, max_length=160)
    media: CodexMediaFactsV1 | None = None
    # Sound versions that can be heard in this file, such as the voice in a mix.
    contains_version_ids: tuple[Identifier, ...] = Field(default=(), max_length=8)
    # Accepted differences, such as another pixel size than the preferred one.
    notices: tuple[CodexTaskErrorV1, ...] = ()
    submitted_at: datetime


class CodexTaskV1(_CodexModel):
    task_id: Identifier
    project_id: Identifier
    workflow_id: Identifier
    # The run this task belongs to: the batch ID.
    execution_id: Identifier
    node_id: Identifier
    attempt_no: int = Field(ge=1)
    kind: CodexTaskKindV1
    node_type: CanvasNodeTypeV2
    creative_role: CanvasCreativeRoleV2
    title: ShownTitle
    shot_number: int | None = Field(default=None, ge=1)
    status: CodexTaskStatusV1
    stage: CodexTaskStageV1 | None = None
    stage_note: str | None = Field(default=None, max_length=300)
    claim: CodexTaskClaimV1 | None = None
    # Digest over the frozen assignment. A submission repeats it.
    input_version: Sha256
    result: CodexTaskResultV1 | None = None
    # Why the task ended, or why the last returned file was refused while it is still open.
    error: CodexTaskErrorV1 | None = None
    brief: CodexTaskBriefV1 | None = None
    revision: int = Field(ge=1)
    created_at: datetime
    updated_at: datetime
    finished_at: datetime | None = None


class CodexQueuedNodeV1(_CodexModel):
    """A node of the active run that has no task yet."""

    node_id: Identifier
    title: ShownTitle
    kind: CodexTaskKindV1
    shot_number: int | None = Field(default=None, ge=1)
    waiting_for_node_ids: tuple[Identifier, ...] = ()


class CodexTaskListV1(_CodexModel):
    workflow_id: Identifier
    tasks: tuple[CodexTaskV1, ...] = ()
    queued: tuple[CodexQueuedNodeV1, ...] = ()


class CodexTaskClaimRequestV1(_CodexModel):
    session_id: SessionId
    agent: CodexTaskAgentV1
    # Needed only while another conversation still holds a valid claim.
    take_over: bool = False
    # The user hands in a file of their own: only the ability to return files is needed.
    own_file: bool = False


class CodexTaskClaimResultV1(_CodexModel):
    claim_id: Identifier
    replayed: bool = False
    task: CodexTaskV1


class CodexTaskProgressRequestV1(_CodexModel):
    claim_id: Identifier
    stage: CodexTaskStageV1
    note: str | None = Field(default=None, max_length=300)
    agent: CodexTaskAgentV1 | None = None


class CodexTaskReleaseRequestV1(_CodexModel):
    claim_id: Identifier
    note: str | None = Field(default=None, max_length=300)


class CodexTaskFailRequestV1(_CodexModel):
    """Ends one attempt. ``blocked`` means nothing was tried because something is missing."""

    session_id: SessionId
    # Not needed for a task that nobody has claimed.
    claim_id: Identifier | None = None
    outcome: Literal["blocked", "failed"]
    problem: CodexTaskProblemV1
    message: str = Field(min_length=1, max_length=1024)
    retryable: bool = False


class CodexTaskSubmissionV1(_CodexModel):
    """The ``submission`` form field that accompanies the returned file or text."""

    claim_id: Identifier
    input_version: Sha256
    execution: CodexTaskExecutionV1
    # What the main agent checked before it accepted the result.
    review_note: str = Field(min_length=1, max_length=600)
    file_sha256: Sha256 | None = None
    text: str | None = Field(default=None, max_length=CODEX_MAX_TEXT_CHARACTERS)
    structured_content: dict[str, JsonValue] | None = None
    # Ready sound versions of the same project that can be heard in this file.
    contains_version_ids: tuple[Identifier, ...] = Field(default=(), max_length=8)


class CodexSubmissionReceiptV1(_CodexModel):
    # True when this exact result had been accepted before; nothing new was stored.
    replayed: bool
    task: CodexTaskV1
    released_node_ids: tuple[Identifier, ...] = ()


# --- Project state for the canvas ---------------------------------------------------------------


class CodexConnectionV1(_CodexModel):
    connected: bool
    session: CodexSessionV1 | None = None


class CodexNodeStateV1(_CodexModel):
    node_id: Identifier
    executor: GenerationExecutorV1
    executor_source: Literal["project", "node"]
    # The task of the newest run, without its brief. Earlier ones are only in the task list.
    task: CodexTaskV1 | None = None
    queued: CodexQueuedNodeV1 | None = None
    # The text was written, cleared or restored after a run that stopped without a result.
    rewritten: bool = False


class CodexProjectStateV1(_CodexModel):
    project_id: Identifier
    workflow_id: Identifier
    project_name: str = Field(min_length=1, max_length=400)
    generation_executor: GenerationExecutorV1
    provider_node_ids: tuple[Identifier, ...] = ()
    connection: CodexConnectionV1
    nodes: tuple[CodexNodeStateV1, ...] = ()
    counts: dict[CodexTaskStatusV1, int] = Field(default_factory=dict)
    queued_count: int = Field(default=0, ge=0)
    updated_at: datetime


class NodeExecutorRequestV1(_CodexModel):
    executor: NodeExecutorChoiceV1
    confirm_provider_billing: StrictBool = False


class NodeExecutorV1(_CodexModel):
    workflow_id: Identifier
    node_id: Identifier
    choice: NodeExecutorChoiceV1
    executor: GenerationExecutorV1


# --- Calls to outside model providers -------------------------------------------------------------


class OutsideCallV1(_CodexModel):
    call_id: Identifier
    node_id: str | None = Field(default=None, max_length=160)
    kind: Literal["text", "image", "video", "audio", "analysis"]
    operation: ShortText
    provider: str | None = Field(default=None, max_length=160)
    model_id: str | None = Field(default=None, max_length=320)
    decision: Literal["sent", "refused"]
    reason: str | None = Field(default=None, max_length=400)
    executor: GenerationExecutorV1
    created_at: datetime


class OutsideCallListV1(_CodexModel):
    workflow_id: Identifier
    sent_count: int = Field(ge=0)
    refused_count: int = Field(ge=0)
    # Sent while the project or node was set to Codex. Always zero unless something is broken.
    sent_under_codex_count: int = Field(ge=0)
    calls: tuple[OutsideCallV1, ...] = ()


# --- Everything the main agent needs to take a project over -----------------------------------------


class BriefFactV1(_CodexModel):
    """Something already settled. The main agent must not ask for it again."""

    key: Identifier
    label: str = Field(min_length=1, max_length=200)
    value: str = Field(min_length=1, max_length=8000)
    decided_by: Literal["user", "accepted_proposal", "project"]


class BriefQuestionV1(_CodexModel):
    interaction_id: str | None = Field(default=None, max_length=160)
    question: str = Field(min_length=1, max_length=4000)
    options: tuple[Annotated[str, Field(max_length=2000)], ...] = ()


class BriefMaterialV1(_CodexModel):
    asset_id: Identifier
    version_id: Identifier
    version_no: int = Field(ge=1)
    title: ShownTitle
    media_type: Literal["image", "video", "audio"]
    origin: ResultOriginV1
    node_id: str | None = Field(default=None, max_length=160)
    creative_role: str | None = Field(default=None, max_length=160)
    width: int | None = Field(default=None, ge=1)
    height: int | None = Field(default=None, ge=1)
    duration_seconds: float | None = Field(default=None, ge=0)
    content_url: str = Field(min_length=1, max_length=600)


class BriefNodeV1(_CodexModel):
    node_id: Identifier
    item_key: str | None = Field(default=None, max_length=60)
    node_type: CanvasNodeTypeV2
    creative_role: CanvasCreativeRoleV2
    title: ShownTitle
    status: CanvasNodeStatusV2
    executor: GenerationExecutorV1
    shot_number: int | None = Field(default=None, ge=1)
    shot_seconds: float | None = Field(default=None, gt=0)
    has_result: bool
    asset_id: str | None = Field(default=None, max_length=160)
    version_id: str | None = Field(default=None, max_length=160)
    origin: ResultOriginV1 | None = None
    input_node_ids: tuple[Identifier, ...] = ()
    # Library pictures and uploads connected without a node of their own.
    input_asset_ids: tuple[Identifier, ...] = ()
    # At most the first 1200 characters of the request or text.
    excerpt: str | None = Field(default=None, max_length=1200)


class BriefPlanV1(_CodexModel):
    exists: bool
    item_count: int = Field(ge=0)
    shot_count: int = Field(ge=0)
    planned_seconds: float = Field(ge=0)


class CodexProjectBriefV1(_CodexModel):
    project_id: Identifier
    workflow_id: Identifier
    project_name: str = Field(min_length=1, max_length=400)
    workflow_revision: int = Field(ge=1)
    language: Literal["zh", "en"]
    generation_executor: GenerationExecutorV1
    media_execution_mode: MediaExecutionModeV2
    target_seconds: float | None = Field(default=None, gt=0)
    aspect_ratio: str | None = Field(default=None, max_length=20)
    facts: tuple[BriefFactV1, ...] = ()
    open_question: BriefQuestionV1 | None = None
    materials: tuple[BriefMaterialV1, ...] = ()
    nodes: tuple[BriefNodeV1, ...] = ()
    plan: BriefPlanV1


# --- Storyboard plan ----------------------------------------------------------------------------------


CodexPlanPurposeV1 = Literal[
    "script",
    "note",
    "product_main",
    "product_view",
    "keyframe",
    "picture",
    "clip",
    "music",
    "voice",
    "film",
]


class CodexPlanShotV1(_CodexModel):
    number: int = Field(ge=1, le=60)
    seconds: float = Field(gt=0, le=60)


class CodexPlanInputV1(_CodexModel):
    """Exactly one source: another plan item, an existing node, or a stored asset version."""

    item_key: ItemKey | None = None
    node_id: str | None = Field(default=None, min_length=1, max_length=160)
    asset_id: str | None = Field(default=None, min_length=1, max_length=160)
    version_id: str | None = Field(default=None, min_length=1, max_length=160)
    instruction: str | None = Field(default=None, max_length=400)

    @model_validator(mode="after")
    def name_one_source(self) -> "CodexPlanInputV1":
        if sum(value is not None for value in (self.item_key, self.node_id, self.asset_id)) != 1:
            raise ValueError("A plan input needs exactly one of item_key, node_id, or asset_id.")
        if (self.version_id is not None) != (self.asset_id is not None):
            raise ValueError("asset_id and version_id belong together.")
        return self


class CodexPlanItemV1(_CodexModel):
    item_key: ItemKey
    purpose: CodexPlanPurposeV1
    title: str = Field(min_length=1, max_length=200)
    # The creative request for a generated result.
    prompt: str | None = Field(default=None, max_length=20_000)
    # Finished text of a script or note. Without it, Codex writes the text from the prompt.
    text: str | None = Field(default=None, max_length=CODEX_MAX_TEXT_CHARACTERS)
    shot: CodexPlanShotV1 | None = None
    aspect_ratio: str | None = Field(default=None, pattern=r"^\d{1,4}:\d{1,4}$")
    seconds: float | None = Field(default=None, gt=0, le=600)
    needs_audio: bool | None = None
    inputs: tuple[CodexPlanInputV1, ...] = Field(default=(), max_length=20)
    # Take over an existing canvas node instead of creating one.
    use_node_id: str | None = Field(default=None, min_length=1, max_length=160)

    @model_validator(mode="after")
    def match_purpose(self) -> "CodexPlanItemV1":
        if self.purpose in {"keyframe", "clip"} and self.shot is None:
            raise ValueError(f"A {self.purpose} needs its shot number and length.")
        if self.purpose in {"script", "note"}:
            if self.use_node_id is None and not (self.text or self.prompt or "").strip():
                raise ValueError(f"A {self.purpose} needs its text, or a prompt for writing it.")
        elif self.text is not None:
            raise ValueError("Only a script or note carries finished text.")
        elif (
            self.purpose != "film" and self.use_node_id is None and not (self.prompt or "").strip()
        ):
            raise ValueError(f"A {self.purpose} needs a prompt.")
        return self


class CodexPlanRequestV1(_CodexModel):
    # The same key with the same content changes nothing.
    request_key: Identifier
    target_seconds: float | None = Field(default=None, gt=0, le=600)
    aspect_ratio: str | None = Field(default=None, pattern=r"^\d{1,4}:\d{1,4}$")
    items: tuple[CodexPlanItemV1, ...] = Field(min_length=1, max_length=80)
    # Who wrote the finished texts of this plan.
    agent: CodexTaskAgentV1 | None = None
    # Without the user's consent, nodes that already have a result keep their request.
    replace_finished: bool = False

    @model_validator(mode="after")
    def keep_keys_and_shots_unique(self) -> "CodexPlanRequestV1":
        keys = [item.item_key for item in self.items]
        if len(keys) != len(set(keys)):
            raise ValueError("Plan item keys must be unique.")
        for purpose in ("keyframe", "clip"):
            numbers = [item.shot.number for item in self.items if item.purpose == purpose]
            if len(numbers) != len(set(numbers)):
                raise ValueError(f"Two {purpose} items share a shot number.")
        if sum(item.purpose == "film" for item in self.items) > 1:
            raise ValueError("A plan has at most one film item.")
        return self


class CodexPlanItemResultV1(_CodexModel):
    item_key: ItemKey
    node_id: Identifier
    # kept_finished: the node already has a result and replace_finished was not given.
    action: Literal["created", "updated", "unchanged", "kept_finished"]


class CodexPlanResultV1(_CodexModel):
    workflow_id: Identifier
    workflow_revision: int = Field(ge=1)
    replayed: bool
    items: tuple[CodexPlanItemResultV1, ...]
    shot_count: int = Field(ge=0)
    planned_seconds: float = Field(ge=0)
    target_seconds: float | None = Field(default=None, gt=0)


# --- Earlier versions ----------------------------------------------------------------------------------


class NodeVersionInputV1(_CodexModel):
    asset_id: str | None = Field(default=None, max_length=160)
    version_id: str | None = Field(default=None, max_length=160)
    title: ShownTitle


class NodeVersionV1(_CodexModel):
    # An asset version ID, or a text version ID for script and text nodes.
    version_id: Identifier
    version_no: int = Field(ge=1)
    kind: CodexTaskKindV1
    is_current: bool
    origin: ResultOriginV1
    created_at: datetime
    asset_id: str | None = Field(default=None, max_length=160)
    media: CodexMediaFactsV1 | None = None
    preview_url: str | None = Field(default=None, max_length=600)
    content_url: str | None = Field(default=None, max_length=600)
    text: str | None = None
    prompt: str | None = Field(default=None, max_length=2 * CODEX_MAX_TEXT_CHARACTERS)
    provider: str | None = Field(default=None, max_length=160)
    model_id: str | None = Field(default=None, max_length=320)
    execution: CodexTaskExecutionV1 | None = None
    review_note: str | None = Field(default=None, max_length=600)
    inputs: tuple[NodeVersionInputV1, ...] = ()
    contains_version_ids: tuple[Identifier, ...] = ()
    task_id: str | None = Field(default=None, max_length=160)
    restored_from_version_id: str | None = Field(default=None, max_length=160)


class NodeVersionListV1(_CodexModel):
    workflow_id: Identifier
    node_id: Identifier
    # Newest first.
    versions: tuple[NodeVersionV1, ...] = ()


class NodeVersionRestoreRequestV1(_CodexModel):
    # The version the caller saw as current. A different current version refuses the restore.
    expected_current_version_id: Identifier


class NodeVersionRestoreResultV1(_CodexModel):
    # False when the wanted version already was the current one.
    changed: bool
    versions: NodeVersionListV1


# --- Film check ---------------------------------------------------------------------------------------------


FilmProblemCodeV1 = Literal[
    "no_shots",
    "clip_missing",
    "clip_not_ready",
    "clip_too_short",
    # Made from another picture than the current keyframe. It stays on the timeline.
    "clip_outdated",
    "clip_not_on_timeline",
    "clip_length_wrong",
    "clip_order_wrong",
    "timeline_gap",
    "timeline_length_wrong",
    "music_missing",
    "voice_missing",
    "sound_missing",
    "clip_is_local_composition",
    # The page's editor keeps a timeline that a person changed. The server never renders it.
    "timeline_edited_by_hand",
    "export_missing",
    "export_outdated",
    "export_length_wrong",
]
FilmClipStateV1 = Literal[
    "missing", "waiting", "working", "ready", "blocked", "failed", "cancelled"
]


class FilmProblemV1(_CodexModel):
    code: FilmProblemCodeV1
    # blocking: the film cannot be called finished. notice: the user should know.
    severity: Literal["blocking", "notice"]
    shot_number: int | None = Field(default=None, ge=1)
    message: str = Field(min_length=1, max_length=400)


class FilmShotV1(_CodexModel):
    number: int = Field(ge=1)
    title: ShownTitle
    planned_seconds: float | None = Field(default=None, gt=0)
    keyframe_node_id: str | None = Field(default=None, max_length=160)
    keyframe_version_id: str | None = Field(default=None, max_length=160)
    clip_node_id: str | None = Field(default=None, max_length=160)
    clip_state: FilmClipStateV1
    clip_version_id: str | None = Field(default=None, max_length=160)
    clip_seconds: float | None = Field(default=None, gt=0)
    clip_has_audio: bool | None = None
    clip_origin: ResultOriginV1 | None = None
    clip_method: CodexExecutionMethodV1 | None = None
    timeline_start_seconds: float | None = Field(default=None, ge=0)
    timeline_seconds: float | None = Field(default=None, gt=0)


class FilmSoundV1(_CodexModel):
    music_node_id: str | None = Field(default=None, max_length=160)
    music_ready: bool = False
    music_on_timeline: bool = False
    shots_with_sound: tuple[int, ...] = ()
    # Nothing on the timeline makes a sound.
    silent: bool


class FilmExportV1(_CodexModel):
    export_id: str | None = Field(default=None, max_length=160)
    node_id: str | None = Field(default=None, max_length=160)
    asset_id: str | None = Field(default=None, max_length=160)
    version_id: str | None = Field(default=None, max_length=160)
    seconds: float | None = Field(default=None, gt=0)
    frame_rate: float | None = Field(default=None, gt=0)
    # Made from exactly the timeline and clip versions that are current now.
    is_current: bool
    created_at: datetime | None = None


class FilmHandCutV1(_CodexModel):
    """A timeline that a person changed in the page's editor. The server cannot check it."""

    # The page's own render of that timeline.
    export_asset_id: str | None = Field(default=None, max_length=160)
    # Nothing was changed since that render.
    export_is_current: bool = False


class FilmCheckV1(_CodexModel):
    workflow_id: Identifier
    editing_node_id: str | None = Field(default=None, max_length=160)
    # incomplete: something blocking is open and nothing was exported.
    # ready_to_export: no blocking problem except the missing export.
    # preview: an export exists but is unfinished, outdated, or locally composed.
    # final: the current export is complete and has the right length.
    state: Literal["incomplete", "ready_to_export", "preview", "final"]
    target_seconds: float | None = Field(default=None, gt=0)
    planned_seconds: float = Field(ge=0)
    timeline_seconds: float = Field(ge=0)
    shots: tuple[FilmShotV1, ...] = ()
    missing_shot_numbers: tuple[int, ...] = ()
    sound: FilmSoundV1
    problems: tuple[FilmProblemV1, ...] = ()
    export: FilmExportV1 | None = None
    # An export of the present timeline is queued or running.
    exporting: bool = False
    # Set while the editor on the page keeps a cut that differs from the timeline checked here.
    hand_cut: FilmHandCutV1 | None = None


class FilmAssembleRequestV1(_CodexModel):
    editing_node_id: str | None = Field(default=None, min_length=1, max_length=160)
    # Place the finished clips although others are missing. The result stays a preview.
    allow_incomplete: bool = False


class FilmAssembleResultV1(_CodexModel):
    # False when the timeline already matched.
    changed: bool
    film: FilmCheckV1
