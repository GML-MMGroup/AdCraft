"""Prepare and resume a visually grounded remake on its existing canvas node."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Literal
from uuid import uuid4

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.core.config import Settings
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import (
    CanvasNodePatchRequestV2,
    CanvasNodeV2,
    ResolvedMediaInputSnapshotV2,
)
from app.services.agent_canvas_assets import AgentCanvasAssetService
from app.services.agent_canvas_bindings import AgentCanvasBindingService
from app.services.agent_canvas_nodes import AgentCanvasNodeService
from app.services.agent_canvas_outside_calls import OutsideCallGuard
from app.services.agent_trace import V2AgentTraceWriter
from app.services.canvas_remake import (
    MatchPlan,
    digest,
    finalize,
    media_identity,
    ordered_media,
    validate_observations,
)
from app.services.canvas_remake_frames import image_preview, observation, sample_times, video_frame
from app.services.provider_credentials import ProviderCredentialRegistry
from app.services.provider_model_catalog import ProviderModelCatalogService

VISION_MODEL = "volcengine_ark:doubao-seed-2-0-mini-260428"


class TargetSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan_id: str = Field(min_length=1, max_length=80)
    image: int = Field(ge=1, le=10)
    index: int = Field(ge=0, lt=6)


class PrepareRemake(BaseModel):
    model_config = ConfigDict(extra="forbid")
    locale: Literal["zh-CN", "en", "en-US"] = "zh-CN"
    choice: TargetSelection | None = None


def failure(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="remake_preparation")


class RemakePreparation:
    def __init__(
        self,
        settings: Settings,
        assets: AgentCanvasAssetService,
        bindings: AgentCanvasBindingService,
        nodes: AgentCanvasNodeService,
        catalog: ProviderModelCatalogService,
        outside_calls: OutsideCallGuard,
    ):
        self.settings = settings
        self.assets = assets
        self.bindings = bindings
        self.nodes = nodes
        self.catalog = catalog
        self.outside_calls = outside_calls

    def references(self, node: CanvasNodeV2) -> list[ResolvedMediaInputSnapshotV2]:
        inputs, missing = self.bindings.resolve_media_input_snapshots(
            node.workflow_id, node.node_id
        )
        if missing:
            raise failure("remake_inputs_invalid", "A connected reference is not ready.")
        try:
            return ordered_media(inputs)
        except ValueError as exc:
            raise failure("remake_inputs_invalid", str(exc)) from exc

    def save(self, node: CanvasNodeV2, state: dict, **fields: object) -> CanvasNodeV2:
        workflow = self.bindings.get_workflow(node.workflow_id)
        return self.nodes.patch(
            node.workflow_id,
            node.node_id,
            CanvasNodePatchRequestV2(
                structured_content={**node.structured_content, "remake": state}, **fields
            ),
            expected_revision=workflow.revision,
            expected_node_revision=node.revision,
        )

    def prepare(self, node: CanvasNodeV2, request: PrepareRemake) -> CanvasNodeV2:
        state = node.structured_content.get("remake")
        if node.creative_role != "general_video" or not isinstance(state, dict):
            raise failure("remake_inputs_invalid", "Select a remake Video node.")
        if state.get("stage") == "connecting":
            raise failure(
                "remake_inputs_invalid", "Finish connecting the selected references first."
            )
        items = self.references(node)
        model_ref = node.model_ref or self.catalog.get_defaults().get("video")
        model = self.catalog.get_model(model_ref) if model_ref else None
        limits = model.capability_metadata if model else {}
        if self.settings.agent_runtime_mode == "real" and (
            model is None
            or model.provider_id != "volcengine_ark"
            or "video" not in limits.get("accepted_input_types", ())
        ):
            raise failure(
                "remake_inputs_invalid", "Select a Seedance model supporting reference video."
            )
        max_images = limits.get("reference_limits", {}).get("image", 10)
        if len(items) - 1 > max_images:
            raise failure(
                "remake_inputs_invalid",
                f"This video model accepts up to {max_images} replacement images.",
            )
        inputs = media_identity(items)
        fingerprint = digest([inputs, node.summary_prompt, request.locale])
        matching = state.get("fingerprint") == fingerprint
        if request.choice:
            if not matching or state.get("plan_id") != request.choice.plan_id:
                raise failure(
                    "remake_changed", "The references changed. Analyze the current video again."
                )
            return self.choose(node, state, request.choice)
        if matching and state.get("stage") in {"ready", "choose"}:
            return node
        now = datetime.now(timezone.utc).timestamp()
        if matching and state.get("stage") == "analyzing" and state.get("expires_at", 0) > now:
            raise failure("remake_busy", "The Agent is already analyzing this node.")
        state = {
            "stage": "analyzing",
            "fingerprint": fingerprint,
            "inputs": inputs,
            "expires_at": now + 420,
            "attempt": uuid4().hex,
            "locale": request.locale,
        }
        claimed = self.save(node, state, generation_prompt=None)
        try:
            duration, aspect, times, plan = self.analyze_node(claimed, items, request.locale)
            if media_identity(self.references(claimed)) != inputs:
                raise failure("remake_changed", "The connected references changed during analysis.")
            state = {
                "fingerprint": fingerprint,
                "inputs": inputs,
                "times": times,
                "plan": plan.model_dump(mode="json"),
                "plan_id": digest([fingerprint, plan.model_dump()]),
                "choices": {},
                "model": VISION_MODEL,
                "locale": request.locale,
            }
            params = dict(node.parameters)
            params.setdefault("aspect_ratio", aspect)
            low, high = limits.get("duration_range_seconds", (4, 15))
            params.setdefault("duration_seconds", max(low, min(high, round(duration))))
            return self.save_result(claimed, state, plan, parameters=params)
        except Exception as exc:
            # Release this attempt only. A newer attempt or edit owns a new revision.
            try:
                self.save(claimed, {"stage": "draft", "locale": request.locale})
            except V2PersistenceError:
                pass
            if isinstance(exc, V2PersistenceError):
                raise
            if isinstance(exc, ValidationError):
                raise failure(
                    "remake_analysis_failed",
                    "The Agent returned an invalid visual match. Retry analysis.",
                ) from exc
            if isinstance(exc, ValueError):
                raise failure("remake_inputs_invalid", str(exc)) from exc
            raise

    def choose(self, node: CanvasNodeV2, state: dict, selection: TargetSelection) -> CanvasNodeV2:
        plan = MatchPlan.model_validate(state["plan"])
        row = next((item for item in plan.matches if item.image == selection.image), None)
        if not row or len(row.candidates) < 2 or selection.index >= len(row.candidates):
            raise failure("remake_choice_invalid", "Choose a displayed source target.")
        key = str(selection.image)
        if key in state["choices"]:
            if state["choices"][key] == selection.index:
                return node
            raise failure("remake_changed", "This target was already selected.")
        return self.save_result(
            node, {**state, "choices": {**state["choices"], key: selection.index}}, plan
        )

    def save_result(
        self, node: CanvasNodeV2, state: dict, plan: MatchPlan, **fields: object
    ) -> CanvasNodeV2:
        prompt = finalize(plan, state["choices"])
        return self.save(
            node,
            {**state, "stage": "ready" if prompt else "choose"},
            generation_prompt=prompt,
            **fields,
        )

    def analyze_node(
        self, node: CanvasNodeV2, items: list[ResolvedMediaInputSnapshotV2], locale: str
    ) -> tuple[float, str, list[float], MatchPlan]:
        started = datetime.now(timezone.utc)
        trace = V2AgentTraceWriter(self.settings.media_data_dir, node.workflow_id)
        error_code = "remake_analysis_failed"
        output = None
        try:
            duration, aspect, times, plan = self.analyze(items, node, locale)
            validate_observations(plan, images=len(items) - 1, frames=len(times), duration=duration)
            output = {"frame_times": times, "plan": plan.model_dump(mode="json")}
            error_code = None
            return duration, aspect, times, plan
        except V2PersistenceError as exc:
            error_code = exc.code
            raise
        finally:
            finished = datetime.now(timezone.utc)
            trace.append(
                agent="video_agent",
                model=VISION_MODEL,
                prompt=node.summary_prompt or "",
                output=output,
                error=error_code,
                started_at=started,
                finished_at=finished,
                duration_ms=round((finished - started).total_seconds() * 1000),
                metadata={
                    "trace_role": "skill",
                    "core_agent": "video_agent",
                    "skill_id": "viral-product-remake",
                    "skill_name": "Viral Video Remake",
                    "skill_source_path": "agent/video-skills/viral-product-remake/1.0.0/references/video.md",
                    "node_id": node.node_id,
                    "inputs": media_identity(items),
                    "response_locale": locale,
                },
            )

    def analyze(
        self, items: list[ResolvedMediaInputSnapshotV2], node: CanvasNodeV2, locale: str
    ) -> tuple[float, str, list[float], MatchPlan]:
        settings = self.settings
        model = self.catalog.get_model(VISION_MODEL)
        if (
            settings.agent_runtime_mode != "real"
            or not settings.agent_runtime_internal_token
            or model.availability != "available"
        ):
            raise failure(
                "remake_vision_unavailable",
                "The visual Agent model is unavailable. Check the Ark text provider.",
            )
        provider = ProviderCredentialRegistry().get(model.provider_id)
        binding = provider.binding_for_capability("text")
        base_url = getattr(settings, binding.endpoint_field) or ""
        api_key = getattr(settings, binding.settings_field)
        if not api_key or not any(
            base_url.startswith(origin + "/") or base_url == origin
            for origin in provider.allowed_test_origins
        ):
            raise failure(
                "remake_vision_unavailable", "Configure the Ark text provider for visual analysis."
            )
        paths = [
            self.assets.resolve_asset_version_path(i.asset_id, i.asset_version_id) for i in items
        ]
        duration, aspect, times = sample_times(paths[0], settings)
        observations = [
            observation(
                f"Video 1 frame {index} at {time:.3f}s (duration {duration:.3f}s)",
                video_frame(paths[0], time, settings),
            )
            for index, time in enumerate(times)
        ]
        for index, (item, path) in enumerate(zip(items[1:], paths[1:]), 1):
            observations.append(
                observation(
                    f"Image {index} (asset role hint: {item.source_semantic_role or 'unknown'})",
                    image_preview(path, settings),
                )
            )
        self.outside_calls.check(
            node.workflow_id,
            node_id=node.node_id,
            require_node=True,
            kind="analysis",
            operation="remake_vision",
            provider=model.provider_id,
            model_id=VISION_MODEL,
        )
        try:
            response = httpx.post(
                settings.agent_runtime_base_url.rstrip("/") + "/internal/v1/remake-vision",
                headers={"Authorization": "Bearer " + settings.agent_runtime_internal_token},
                json={
                    "model": model.provider_model_id,
                    "baseUrl": base_url,
                    "apiKey": api_key,
                    "observations": observations,
                    "locale": locale,
                    "direction": node.summary_prompt or "",
                },
                timeout=120,
                trust_env=False,
            )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise failure(
                "remake_analysis_failed",
                "Visual analysis could not complete. Check the Agent and Ark text provider, then retry.",
            ) from exc
        return duration, aspect, times, MatchPlan.model_validate_json(response.content)

    def preview(self, node: CanvasNodeV2, plan_id: str, frame: int) -> bytes:
        state = node.structured_content.get("remake")
        if not isinstance(state, dict) or state.get("plan_id") != plan_id:
            raise failure("remake_changed", "The source preview has changed.")
        items = self.references(node)
        times = state.get("times")
        if (
            media_identity(items) != state.get("inputs")
            or not isinstance(times, list)
            or not 0 <= frame < min(len(times), 16)
        ):
            raise failure("remake_changed", "The source preview has changed.")
        path = self.assets.resolve_asset_version_path(items[0].asset_id, items[0].asset_version_id)
        return video_frame(path, float(times[frame]), self.settings)
