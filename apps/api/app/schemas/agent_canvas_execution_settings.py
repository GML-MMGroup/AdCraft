"""Contracts for Agent Canvas media execution settings and automatic runs."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator, model_validator

from app.schemas.agent_canvas import CanvasNodeErrorV2


MediaExecutionModeV2 = Literal["manual", "automatic"]
# provider: AdCraft calls the configured model providers.
# codex: the user's Codex conversation claims the tasks; AdCraft calls no provider.
GenerationExecutorV1 = Literal["provider", "codex"]
AutomaticRunCommandStateV2 = Literal["pending", "claimed", "submitted", "failed"]


class _ExecutionSettingsModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AgentExecutionSettingsV2(_ExecutionSettingsModel):
    workflow_id: str = Field(min_length=1, max_length=160)
    media_execution_mode: MediaExecutionModeV2
    generation_executor: GenerationExecutorV1 = "provider"
    provider_node_ids: tuple[str, ...] = ()
    codex_node_ids: tuple[str, ...] = ()
    revision: int = Field(ge=1)
    created_at: datetime
    updated_at: datetime


class AgentExecutionSettingsPatchV2(_ExecutionSettingsModel):
    media_execution_mode: MediaExecutionModeV2 | None = None
    generation_executor: GenerationExecutorV1 | None = None
    # Going back from Codex to paid providers needs this explicit consent.
    confirm_provider_billing: StrictBool = False

    @field_validator("media_execution_mode", mode="before")
    @classmethod
    def validate_mode(cls, value: object) -> object:
        if value not in {"manual", "automatic"}:
            raise ValueError("agent_execution_mode_invalid")
        return value

    @field_validator("generation_executor", mode="before")
    @classmethod
    def validate_executor(cls, value: object) -> object:
        if value not in {"provider", "codex"}:
            raise ValueError("generation_executor_invalid")
        return value

    @model_validator(mode="after")
    def require_change(self) -> "AgentExecutionSettingsPatchV2":
        if self.media_execution_mode is None and self.generation_executor is None:
            raise ValueError("agent_execution_settings_empty")
        return self


class AutomaticRunRetryPolicyV1(_ExecutionSettingsModel):
    """Validated policy for newly authorized automatic operations."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    policy_id: Literal["transient_once_v1"] = "transient_once_v1"
    max_attempts: int = Field(default=2, ge=1, le=2, strict=True)


class AutomaticRunCommandV2(_ExecutionSettingsModel):
    command_id: str = Field(min_length=1, max_length=160)
    logical_operation_id: str = Field(min_length=1, max_length=160)
    operation_generation: int = Field(ge=1)
    retry_ordinal: int = Field(ge=0)
    max_automatic_retries: int = Field(ge=0)
    workflow_id: str = Field(min_length=1, max_length=160)
    source_action_id: str = Field(min_length=1, max_length=160)
    node_id: str = Field(min_length=1, max_length=160)
    command_kind: Literal["agent_auto_generate"] = "agent_auto_generate"
    state: AutomaticRunCommandStateV2
    execution_id: str | None = Field(default=None, min_length=1, max_length=160)
    attempt_count: int = Field(ge=0)
    next_attempt_at: datetime | None = None
    last_error: CanvasNodeErrorV2 | None = None
    created_at: datetime
    updated_at: datetime
