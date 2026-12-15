"""Bounded local validation before a Canvas execution is admitted."""

from __future__ import annotations

from app.services.agent_canvas_bindings import AgentCanvasBindingService
from app.services.canvas_remake import digest, media_identity, ordered_media
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import CanvasNodeV2
from app.services.agent_canvas_execution_parameters import AgentCanvasExecutionParameterResolver
from app.services.model_resolution import ModelResolutionService


class AgentCanvasRunPreflight:
    """Reuse runtime parameter and model policy without submitting provider work."""

    def __init__(
        self,
        model_resolution: ModelResolutionService,
        bindings: AgentCanvasBindingService | None = None,
    ) -> None:
        self._bindings = bindings
        self._model_resolution = model_resolution
        self._parameters = AgentCanvasExecutionParameterResolver()

    def validate(self, node: CanvasNodeV2) -> None:
        prepared, _ = self._parameters.freeze_node(node)
        model = self._model_resolution.resolve(prepared)
        if "remake" not in node.structured_content:
            return
        state = node.structured_content["remake"]
        if not isinstance(state, dict) or state.get("stage") != "ready" or not self._bindings:
            raise V2PersistenceError(
                "remake_not_ready", "Complete visual matching before running this node."
            )
        inputs, missing = self._bindings.resolve_media_input_snapshots(
            node.workflow_id, node.node_id
        )
        try:
            identity = media_identity(ordered_media(inputs))
            valid = (
                not missing
                and identity == state.get("inputs")
                and digest([identity, node.summary_prompt, state.get("locale")])
                == state.get("fingerprint")
            )
        except ValueError:
            valid = False
        if not valid:
            raise V2PersistenceError(
                "remake_changed", "Analyze the updated reference bindings before running this node."
            )
        if (
            model.transport_kind != "ark_video_native"
            or "video" not in model.capability_metadata.get("accepted_input_types", ())
        ):
            raise V2PersistenceError(
                "remake_inputs_invalid", "Select a Seedance model supporting reference video."
            )
