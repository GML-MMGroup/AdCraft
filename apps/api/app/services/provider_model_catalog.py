"""Trusted model manifests and deterministic provider catalog synchronization."""

from __future__ import annotations

from dataclasses import dataclass, replace
from functools import lru_cache
import json
from typing import Any, Callable, Mapping, Protocol
from uuid import uuid4

from app.core.config import Settings
from app.persistence.provider_model_repository import (
    ModelDefaultRecord,
    ProviderModelConformanceRunRecord,
    ProviderModelRecord,
    ProviderModelRepository,
)
from app.schemas.provider_models import ImageResolutionCapabilitiesV1, ProviderAdapterProfileV1
from app.services.openrouter_policy import build_openrouter_routing_policy
from app.services.provider_credentials import ProviderHttpTransport, UrllibProviderHttpTransport


class ProviderCatalogAdapter(Protocol):
    """Expose provider-visible IDs without granting application capabilities."""

    provider_id: str

    def discover_model_ids(self) -> tuple[str, ...]: ...


@dataclass(frozen=True)
class TrustedModelManifest:
    provider_id: str
    provider_model_id: str
    display_name: str
    capability: str
    capability_metadata: Mapping[str, Any]
    adapter_profile: Mapping[str, Any] | None = None

    @property
    def model_ref(self) -> str:
        return f"{self.provider_id}:{self.provider_model_id}"


@dataclass(frozen=True)
class CatalogSyncResult:
    sync_run_id: str
    provider_id: str
    status: str
    catalog_revision: int | None
    discovery_mode: str = "static_manifest"


GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO: Mapping[str, str] = {
    "1:1": "2048x2048",
    "16:9": "2560x1440",
    "9:16": "1440x2560",
    "4:3": "2304x1728",
    "3:4": "1728x2304",
}


def image_resolution_capabilities(
    metadata: Mapping[str, object],
) -> ImageResolutionCapabilitiesV1:
    """Project provider-specific image dimensions into one public contract."""

    profile = metadata.get("adapter_profile")
    matrix = profile.get("parameter_matrix") if isinstance(profile, Mapping) else None
    descriptors = matrix.get("descriptors") if isinstance(matrix, Mapping) else None
    allowed_values: dict[str, tuple[str, ...]] = {}
    if isinstance(descriptors, list):
        for descriptor in descriptors:
            if not isinstance(descriptor, Mapping) or not isinstance(descriptor.get("name"), str):
                continue
            values = descriptor.get("allowed_values")
            if isinstance(values, list):
                allowed_values[str(descriptor["name"])] = tuple(
                    str(value) for value in values if isinstance(value, str)
                )

    raw_sizes = metadata.get("supported_sizes_by_aspect_ratio")
    sizes_by_aspect_ratio = (
        {
            str(ratio): str(size)
            for ratio, size in raw_sizes.items()
            if isinstance(ratio, str) and isinstance(size, str)
        }
        if isinstance(raw_sizes, Mapping)
        else {}
    )
    aspect_ratios = allowed_values.get("aspect_ratio", ())
    if not aspect_ratios:
        raw_ratios = metadata.get("supported_aspect_ratios")
        aspect_ratios = (
            tuple(str(value) for value in raw_ratios if isinstance(value, str))
            if isinstance(raw_ratios, list)
            else tuple(sizes_by_aspect_ratio)
        )
    size_options = allowed_values.get("size", ())
    if not size_options:
        size_options = tuple(
            dict.fromkeys(
                sizes_by_aspect_ratio[ratio]
                for ratio in aspect_ratios
                if ratio in sizes_by_aspect_ratio
            )
        )
    resolution_options = allowed_values.get("resolution", ())
    supported_parameters = metadata.get("supported_parameters")
    parameter_names = (
        frozenset(str(value) for value in supported_parameters if isinstance(value, str))
        if isinstance(supported_parameters, list)
        else frozenset(allowed_values)
    )
    modes = []
    if "size" in parameter_names or size_options:
        modes.append("size")
    if resolution_options and aspect_ratios:
        modes.append("resolution_with_aspect_ratio")
    raw_bounds = metadata.get("pixel_bounds")
    pixel_bounds = (
        (int(raw_bounds[0]), int(raw_bounds[1]))
        if isinstance(raw_bounds, list)
        and len(raw_bounds) == 2
        and all(isinstance(value, int) for value in raw_bounds)
        else None
    )
    raw_defaults = metadata.get("default_parameters")
    return ImageResolutionCapabilitiesV1(
        parameter_modes=tuple(modes),
        size_options=size_options,
        resolution_options=resolution_options,
        aspect_ratio_options=aspect_ratios,
        sizes_by_aspect_ratio=sizes_by_aspect_ratio,
        pixel_bounds=pixel_bounds,
        default_parameters=(dict(raw_defaults) if isinstance(raw_defaults, Mapping) else {}),
    )


def _adapter_profile(
    *,
    model_ref: str,
    adapter_id: str,
    transport_kind: str,
    capability: str,
    request_mode: str,
    accepted_input_modes: tuple[str, ...],
    max_images: int,
    allowed_roles: tuple[str, ...],
    parameter_schema_id: str,
    result_protocol: str,
    supports_remote_task_lookup: bool,
    supports_provider_idempotency: bool,
    conformance_status: str,
    adapter_revision: str,
    capability_revision: str,
    release_tier: str = "optional",
    parameter_matrix: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    profile: dict[str, Any] = {
        "model_ref": model_ref,
        "adapter_id": adapter_id,
        "transport_kind": transport_kind,
        "capability": capability,
        "request_mode": request_mode,
        "accepted_input_modes": list(accepted_input_modes),
        "reference_policy": {
            "modes": [
                {
                    "mode": mode,
                    "max_references": max_images if mode != "text_only" else 0,
                    "allowed_roles": list(allowed_roles) if mode != "text_only" else [],
                }
                for mode in accepted_input_modes
            ],
            "max_images": max_images,
        },
        "parameter_schema_id": parameter_schema_id,
        "result_protocol": result_protocol,
        "supports_remote_task_lookup": supports_remote_task_lookup,
        "supports_provider_idempotency": supports_provider_idempotency,
        "release_tier": release_tier,
        "conformance_status": conformance_status,
        "adapter_revision": adapter_revision,
        "capability_revision": capability_revision,
    }
    if parameter_matrix is not None:
        profile["parameter_matrix"] = dict(parameter_matrix)
    return profile


def _parameter_matrix(
    *,
    schema_id: str,
    descriptors: tuple[Mapping[str, Any], ...],
    legal_combinations: tuple[Mapping[str, Any], ...] = (),
) -> dict[str, Any]:
    return {
        "schema_id": schema_id,
        "revision": f"{schema_id}-v1",
        "descriptors": [dict(descriptor) for descriptor in descriptors],
        "legal_combinations": [dict(combination) for combination in legal_combinations],
    }


def _image_profile(
    model_ref: str,
    *,
    adapter_id: str,
    transport_kind: str,
    conformance_status: str = "compatible",
    max_images: int = 4,
    parameter_matrix: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    return _adapter_profile(
        model_ref=model_ref,
        adapter_id=adapter_id,
        transport_kind=transport_kind,
        capability="image",
        request_mode="image_generation",
        accepted_input_modes=("text_only", "native_reference_slots"),
        max_images=max_images,
        allowed_roles=("product_reference", "scene_reference", "character_reference"),
        parameter_schema_id=(
            str(parameter_matrix["schema_id"])
            if parameter_matrix is not None
            else "image-generation-v1"
        ),
        result_protocol="image_data",
        supports_remote_task_lookup=False,
        supports_provider_idempotency=False,
        conformance_status=conformance_status,
        adapter_revision=f"{adapter_id}-v1",
        capability_revision=f"{model_ref.replace(':', '-')}-v1",
        parameter_matrix=parameter_matrix,
    )


def _ark_video_profile(
    model_ref: str,
    *,
    release_tier: str = "optional",
    max_duration_seconds: int = 15,
    resolutions: tuple[str, ...] = ("480p", "720p", "1080p"),
    max_references: int = 15,
) -> dict[str, Any]:
    return _adapter_profile(
        model_ref=model_ref,
        adapter_id="ark-video-native",
        transport_kind="ark_video_native",
        capability="video",
        request_mode="video_generation",
        accepted_input_modes=("text_only", "native_reference_slots"),
        max_images=max_references,
        allowed_roles=(
            "character_turnaround",
            "product_reference",
            "scene_reference",
            "storyboard",
        ),
        parameter_schema_id="ark-video-generation-v1",
        result_protocol="async_file",
        supports_remote_task_lookup=True,
        supports_provider_idempotency=False,
        conformance_status="compatible",
        adapter_revision="ark-video-native-v1",
        capability_revision=f"{model_ref.replace(':', '-')}-v2",
        release_tier=release_tier,
        parameter_matrix=_parameter_matrix(
            schema_id="ark-video-generation-v1",
            descriptors=(
                {
                    "name": "duration_seconds",
                    "value_type": "integer",
                    "minimum": 4,
                    "maximum": max_duration_seconds,
                    "default": 5,
                },
                {
                    "name": "resolution",
                    "value_type": "enum",
                    "allowed_values": list(resolutions),
                },
                {
                    "name": "aspect_ratio",
                    "value_type": "enum",
                    "allowed_values": ["16:9", "9:16", "1:1"],
                },
                {"name": "generate_audio", "value_type": "boolean", "default": False},
            ),
        ),
    )


def _minimax_video_profile(model_ref: str, provider_model_id: str) -> dict[str, Any]:
    return _adapter_profile(
        model_ref=model_ref,
        adapter_id="minimax-video-native",
        transport_kind="minimax_video_native",
        capability="video",
        request_mode="video_generation",
        accepted_input_modes=("text_only", "text_plus_single_first_frame_image"),
        max_images=1,
        allowed_roles=("storyboard", "scene_reference", "character_turnaround"),
        parameter_schema_id="minimax-hailuo-i2v-v1",
        result_protocol="async_file",
        supports_remote_task_lookup=True,
        supports_provider_idempotency=True,
        conformance_status="unverified",
        adapter_revision="minimax-video-native-v1",
        capability_revision=f"minimax-{provider_model_id}-i2v-v1",
        parameter_matrix=_parameter_matrix(
            schema_id="minimax-hailuo-i2v-v1",
            descriptors=(
                {
                    "name": "duration",
                    "value_type": "integer",
                    "minimum": 6,
                    "maximum": 10,
                },
                {
                    "name": "resolution",
                    "value_type": "enum",
                    "allowed_values": ("768P", "1080P"),
                },
                {
                    "name": "aspect_ratio",
                    "value_type": "enum",
                    "allowed_values": ("16:9", "9:16", "1:1"),
                },
                {"name": "generate_audio", "value_type": "boolean"},
            ),
            legal_combinations=(
                {"duration": 6, "resolution": "768P"},
                {"duration": 6, "resolution": "1080P"},
                {"duration": 10, "resolution": "768P"},
                {"duration": 10, "resolution": "1080P"},
            ),
        ),
    )


_HISTORICAL_OPENAI_IMAGE_PROFILE = _image_profile(
    "openai:gpt-image-2",
    adapter_id="openai-image-native",
    transport_kind="openai_images_native",
    conformance_status="unverified",
    parameter_matrix=_parameter_matrix(
        schema_id="openai-gpt-image-2-v1",
        descriptors=(
            {
                "name": "size",
                "value_type": "enum",
                "allowed_values": ("1024x1024", "1536x1024", "1024x1536", "auto"),
            },
            {
                "name": "quality",
                "value_type": "enum",
                "allowed_values": ("low", "medium", "high", "auto"),
            },
            {
                "name": "background",
                "value_type": "enum",
                "allowed_values": ("transparent", "opaque", "auto"),
            },
            {
                "name": "output_format",
                "value_type": "enum",
                "allowed_values": ("png", "jpeg", "webp"),
            },
            {
                "name": "moderation",
                "value_type": "enum",
                "allowed_values": ("low", "auto"),
            },
        ),
    ),
)
_OPENROUTER_IMAGE_ADAPTER_REVISION = "openrouter-image-native-v1"
_OPENROUTER_IMAGE_CAPABILITY_REVISION = "openrouter-openai/gpt-image-2-v1"
_OPENROUTER_IMAGE_PROFILE = _image_profile(
    "openrouter:openai/gpt-image-2",
    max_images=16,
    adapter_id="openrouter-image-native",
    transport_kind="openrouter_images_native",
    conformance_status="unverified",
    parameter_matrix=_parameter_matrix(
        schema_id="openrouter-gpt-image-2-v1",
        descriptors=(
            {
                "name": "size",
                "value_type": "enum",
                "allowed_values": ["1024x1024", "1536x1024", "1024x1536", "auto"],
            },
            {
                "name": "quality",
                "value_type": "enum",
                "allowed_values": ["low", "medium", "high", "auto"],
            },
            {
                "name": "background",
                "value_type": "enum",
                "allowed_values": ["transparent", "opaque", "auto"],
            },
            {
                "name": "output_format",
                "value_type": "enum",
                "allowed_values": ["png", "jpeg", "webp"],
            },
            {
                "name": "output_compression",
                "value_type": "integer",
                "minimum": 0,
                "maximum": 100,
            },
            {
                "name": "resolution",
                "value_type": "enum",
                "allowed_values": ["1K", "2K", "4K"],
            },
            {
                "name": "aspect_ratio",
                "value_type": "enum",
                "allowed_values": ["1:1", "16:9", "9:16", "4:3", "3:4"],
            },
        ),
    ),
)
_OPENROUTER_IMAGE_ROUTING = build_openrouter_routing_policy(
    model_ref="openrouter:openai/gpt-image-2",
    adapter_revision=_OPENROUTER_IMAGE_ADAPTER_REVISION,
    capability_revision=_OPENROUTER_IMAGE_CAPABILITY_REVISION,
    operation_contract="openrouter-gpt-image-2-v1",
)

# TeamoRouter serves GPT Image 2 through the OpenAI Images API. Every guided
# per-ratio size satisfies GPT Image 2 limits (edges multiples of 16, at most
# 3840 px, aspect ratio at most 3:1, 655,360 to 8,294,400 pixels).
TEAMOROUTER_IMAGE_SIZES = (
    *dict.fromkeys(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO.values()),
    "1024x1024",
    "1536x1024",
    "1024x1536",
    "auto",
)


def _teamorouter_image_profile(provider_model_id: str) -> dict[str, Any]:
    # Configure the compatible OpenAI contract; the gateway publishes no separate cap.
    slug = provider_model_id.replace(".", "-")
    return _image_profile(
        f"teamorouter:{provider_model_id}",
        max_images=16,
        adapter_id="teamorouter-image-native",
        transport_kind="teamorouter_images_native",
        parameter_matrix=_parameter_matrix(
            schema_id=f"teamorouter-{slug}-v1",
            descriptors=(
                {
                    "name": "size",
                    "value_type": "enum",
                    "allowed_values": list(TEAMOROUTER_IMAGE_SIZES),
                },
                {
                    "name": "aspect_ratio",
                    "value_type": "enum",
                    "allowed_values": list(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO),
                },
                {
                    "name": "quality",
                    "value_type": "enum",
                    "allowed_values": ["low", "medium", "high", "auto"],
                },
                {
                    "name": "background",
                    "value_type": "enum",
                    "allowed_values": ["transparent", "opaque", "auto"],
                },
                {
                    "name": "output_format",
                    "value_type": "enum",
                    "allowed_values": ["png", "jpeg", "webp"],
                },
                {
                    "name": "output_compression",
                    "value_type": "integer",
                    "minimum": 0,
                    "maximum": 100,
                },
            ),
        ),
    )


# GPT Image 2.5 Sunburst uses the same OpenAI Images contract and size limits.
TEAMOROUTER_IMAGE_MODELS = (
    ("gpt-image-2", "GPT Image 2"),
    ("gpt-image-2.5-sunburst", "GPT Image 2.5 Sunburst"),
)
TEAMOROUTER_IMAGE_PROFILES = {
    f"teamorouter:{model_id}": _teamorouter_image_profile(model_id)
    for model_id, _ in TEAMOROUTER_IMAGE_MODELS
}
TEAMOROUTER_IMAGE_PROFILE = TEAMOROUTER_IMAGE_PROFILES["teamorouter:gpt-image-2"]

_OPENROUTER_TEXT_ADAPTER_REVISION = "openrouter-pi-agent-v1"
_OPENROUTER_TEXT_CAPABILITY_REVISION = "openrouter-openai-gpt-5-6-sol-agent-v1"
_OPENROUTER_TEXT_PROFILE = _adapter_profile(
    model_ref="openrouter:openai/gpt-5.6-sol",
    adapter_id="openrouter-pi-agent-v1",
    transport_kind="pi_native_openai_compatible",
    capability="text",
    request_mode="agent_structured",
    accepted_input_modes=("text_only",),
    max_images=0,
    allowed_roles=(),
    parameter_schema_id="openrouter-agent-text-v1",
    result_protocol="structured_agent_result",
    supports_remote_task_lookup=False,
    supports_provider_idempotency=False,
    conformance_status="unverified",
    adapter_revision=_OPENROUTER_TEXT_ADAPTER_REVISION,
    capability_revision=_OPENROUTER_TEXT_CAPABILITY_REVISION,
)
_OPENROUTER_TEXT_ROUTING = build_openrouter_routing_policy(
    model_ref="openrouter:openai/gpt-5.6-sol",
    adapter_revision=_OPENROUTER_TEXT_ADAPTER_REVISION,
    capability_revision=_OPENROUTER_TEXT_CAPABILITY_REVISION,
    operation_contract="openrouter-agent-text-v1",
)
_MINIMAX_VIDEO_PROFILES = {
    model_id: _minimax_video_profile(f"minimax:{model_id}", model_id)
    for model_id in (
        "MiniMax-Hailuo-2.3",
        "MiniMax-Hailuo-2.3-Fast",
        "MiniMax-Hailuo-02",
    )
}


def _video_capability_metadata(
    profile: Mapping[str, Any],
    *,
    duration_range_seconds: tuple[int, int] = (4, 15),
    max_references: int = 15,
    provider_protocol: str = "ark_video",
    resolutions: tuple[str, ...] = ("480p", "720p", "1080p"),
    reference_limits: Mapping[str, int] | None = None,
) -> dict[str, Any]:
    return {
        "accepted_input_types": ["text", "image", "video", "audio"],
        "max_references": max_references,
        "reference_limits": dict(reference_limits)
        if reference_limits is not None
        else {"image": min(max_references, 9), "video": 3, "audio": 3},
        "supported_parameters": [
            "aspect_ratio",
            "resolution",
            "duration_seconds",
            "generate_audio",
        ],
        "supported_aspect_ratios": ["16:9", "9:16", "1:1"],
        "supported_resolutions": list(resolutions),
        "duration_range_seconds": list(duration_range_seconds),
        "supports_native_audio": True,
        # Execution fills unset video parameters from these defaults; without
        # them a node lacking a resolution fails manual_media_parameters_unavailable.
        "default_parameters": {
            "duration_seconds": min(max(5, duration_range_seconds[0]), duration_range_seconds[1]),
            "resolution": "720p",
            "aspect_ratio": "16:9",
            "generate_audio": False,
        },
        "provider_protocol": provider_protocol,
        "supports_provider_idempotency_token": False,
        "supports_remote_task_lookup": True,
        "adapter_profile": dict(profile),
    }


_TRUSTED_MANIFESTS = (
    TrustedModelManifest(
        provider_id="siliconflow",
        provider_model_id="zai-org/GLM-5.2",
        display_name="GLM-5.2",
        capability="text",
        capability_metadata={
            "agent_compatible": True,
            "provider_protocol": "openai_compatible",
            "accepted_input_types": ["text"],
            "supports_structured_output": True,
            "supports_tool_calls": True,
            "supports_streaming": True,
            "supports_streamed_tool_calls": False,
            "supports_reasoning_controls": True,
            "supported_thinking_modes": ["disabled", "enabled"],
            "thinking_format": "zai",
            "reasoning_control": "enable_thinking",
            "structured_transport": "non_streaming_json_object",
            "default_max_output_tokens": 8192,
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="glm-5-2-260617",
        display_name="GLM-5.2",
        capability="text",
        capability_metadata={
            "agent_compatible": True,
            "adapter_id": "volcengine_ark-pi-agent-v1",
            "adapter_revision": "volcengine_ark-pi-agent-v1",
            "capability_revision": "volcengine-ark-glm-5-2-260617-agent-v2",
            "provider_protocol": "openai_compatible",
            "accepted_input_types": ["text"],
            "supports_structured_output": True,
            "supports_tool_calls": True,
            "supports_streaming": True,
            "supports_streamed_tool_calls": False,
            "supports_reasoning_controls": True,
            "supported_thinking_modes": ["disabled", "enabled"],
            "thinking_format": "none",
            "reasoning_control": "ark_thinking",
            "structured_transport": "non_streaming_json_object",
            "default_max_output_tokens": 8192,
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="glm-5-3-flash-260828",
        display_name="GLM-5.3 Flash",
        capability="text",
        capability_metadata={
            "agent_compatible": True,
            "adapter_id": "volcengine_ark-pi-agent-v1",
            "adapter_revision": "volcengine_ark-pi-agent-v1",
            "capability_revision": "volcengine-ark-glm-5-3-flash-260828-agent-v1",
            "provider_protocol": "openai_compatible",
            "accepted_input_types": ["text"],
            "supports_structured_output": True,
            "supports_tool_calls": True,
            "supports_streaming": True,
            "supports_streamed_tool_calls": False,
            "supports_reasoning_controls": True,
            "supported_thinking_modes": ["disabled", "enabled"],
            "thinking_format": "none",
            "reasoning_control": "ark_thinking",
            "structured_transport": "non_streaming_json_object",
            "default_max_output_tokens": 8192,
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seed-2-0-mini-260428",
        display_name="Doubao Seed 2.0 Mini",
        capability="text",
        capability_metadata={
            "agent_compatible": True,
            "adapter_id": "volcengine_ark-pi-agent-v1",
            "adapter_revision": "volcengine_ark-pi-agent-v1",
            "transport_kind": "pi_native_openai_compatible",
            "capability_revision": ("volcengine-ark-doubao-seed-2-0-mini-260428-agent-v1"),
            "provider_protocol": "openai_compatible",
            "accepted_input_types": ["text"],
            "supports_structured_output": True,
            "supports_tool_calls": True,
            "supports_streaming": True,
            "supports_streamed_tool_calls": False,
            "supports_reasoning_controls": False,
            "thinking_format": "none",
            "reasoning_control": "none",
            "structured_transport": "non_streaming_tool_call",
            "default_max_output_tokens": 8192,
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seed-2-1-pro-260628",
        display_name="Doubao Seed 2.1 Pro",
        capability="text",
        capability_metadata={
            "agent_compatible": True,
            "adapter_id": "volcengine_ark-pi-agent-v1",
            "adapter_revision": "volcengine_ark-pi-agent-v1",
            "transport_kind": "pi_native_openai_compatible",
            "capability_revision": "volcengine-ark-doubao-seed-2-1-pro-260628-agent-v2",
            "provider_protocol": "openai_compatible",
            "accepted_input_types": ["text"],
            "supports_structured_output": True,
            "supports_tool_calls": False,
            "supports_streaming": True,
            "supports_streamed_tool_calls": False,
            "supports_reasoning_controls": True,
            "supported_thinking_modes": ["disabled", "enabled"],
            "thinking_format": "none",
            "reasoning_control": "reasoning_effort",
            "structured_transport": "streaming_json_object",
            "default_max_output_tokens": 8192,
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedream-5-0-lite-260128",
        display_name="Doubao Seedream 5.0 Lite",
        capability="image",
        capability_metadata={
            "accepted_input_types": ["text", "image"],
            "max_references": 14,
            "reference_limits": {"image": 14, "video": 0, "audio": 0},
            "supported_parameters": ["aspect_ratio", "size"],
            "supported_aspect_ratios": ["1:1", "16:9", "9:16", "4:3", "3:4"],
            "supported_sizes_by_aspect_ratio": dict(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO),
            "pixel_bounds": [512, 4096],
            "provider_protocol": "ark_image",
            "supports_provider_idempotency_token": False,
            "supports_remote_task_lookup": False,
            "adapter_profile": _image_profile(
                "volcengine_ark:doubao-seedream-5-0-lite-260128",
                max_images=14,
                adapter_id="ark-image-native",
                transport_kind="ark_image_native",
            ),
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedance-2-0-fast-260128",
        display_name="Doubao Seedance 2.0 Fast",
        capability="video",
        capability_metadata={
            "accepted_input_types": ["text", "image", "video", "audio"],
            "max_references": 15,
            "reference_limits": {"image": 9, "video": 3, "audio": 3},
            "supported_parameters": [
                "aspect_ratio",
                "resolution",
                "duration_seconds",
                "generate_audio",
            ],
            "supported_aspect_ratios": ["16:9", "9:16", "1:1"],
            "supported_resolutions": ["480p", "720p", "1080p"],
            "duration_range_seconds": [4, 15],
            "supports_native_audio": True,
            "default_parameters": {
                "duration_seconds": 5,
                "resolution": "720p",
                "aspect_ratio": "16:9",
                "generate_audio": False,
            },
            "provider_protocol": "ark_video",
            "supports_provider_idempotency_token": False,
            "supports_remote_task_lookup": True,
            "adapter_profile": _ark_video_profile(
                "volcengine_ark:doubao-seedance-2-0-fast-260128",
                release_tier="default",
            ),
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedream-5-0-pro-260628",
        display_name="Doubao Seedream 5.0 Pro",
        capability="image",
        capability_metadata={
            "omit_sequential_image_generation": True,
            "accepted_input_types": ["text", "image"],
            "max_references": 10,
            "reference_limits": {"image": 10, "video": 0, "audio": 0},
            "supported_parameters": ["aspect_ratio", "size"],
            "supported_aspect_ratios": ["1:1", "16:9", "9:16", "4:3", "3:4"],
            "supported_sizes_by_aspect_ratio": dict(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO),
            "pixel_bounds": [512, 4096],
            "provider_protocol": "ark_image",
            "supports_provider_idempotency_token": False,
            "supports_remote_task_lookup": False,
            "adapter_profile": _image_profile(
                "volcengine_ark:doubao-seedream-5-0-pro-260628",
                max_images=10,
                adapter_id="ark-image-native",
                transport_kind="ark_image_native",
            ),
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedream-5-5-261028",
        display_name="Doubao Seedream 5.5",
        capability="image",
        capability_metadata={
            "omit_sequential_image_generation": True,
            "accepted_input_types": ["text", "image"],
            "max_references": 10,
            "reference_limits": {"image": 10, "video": 0, "audio": 0},
            "supported_parameters": ["aspect_ratio", "size"],
            "supported_aspect_ratios": ["1:1", "16:9", "9:16", "4:3", "3:4"],
            "supported_sizes_by_aspect_ratio": dict(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO),
            "pixel_bounds": [512, 4096],
            "provider_protocol": "ark_image",
            "supports_provider_idempotency_token": False,
            "supports_remote_task_lookup": False,
            "adapter_profile": _image_profile(
                "volcengine_ark:doubao-seedream-5-5-261028",
                max_images=10,
                adapter_id="ark-image-native",
                transport_kind="ark_image_native",
            ),
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedream-4-5-251128",
        display_name="Doubao Seedream 4.5",
        capability="image",
        capability_metadata={
            "accepted_input_types": ["text", "image"],
            "max_references": 14,
            "reference_limits": {"image": 14, "video": 0, "audio": 0},
            "supported_parameters": ["aspect_ratio", "size"],
            "supported_aspect_ratios": ["1:1", "16:9", "9:16", "4:3", "3:4"],
            "supported_sizes_by_aspect_ratio": dict(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO),
            "pixel_bounds": [512, 4096],
            "provider_protocol": "ark_image",
            "supports_provider_idempotency_token": False,
            "supports_remote_task_lookup": False,
            "adapter_profile": _image_profile(
                "volcengine_ark:doubao-seedream-4-5-251128",
                max_images=14,
                adapter_id="ark-image-native",
                transport_kind="ark_image_native",
            ),
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedream-4-0-250828",
        display_name="Doubao Seedream 4.0",
        capability="image",
        capability_metadata={
            "accepted_input_types": ["text", "image"],
            "max_references": 14,
            "reference_limits": {"image": 14, "video": 0, "audio": 0},
            "supported_parameters": ["aspect_ratio", "size"],
            "supported_aspect_ratios": ["1:1", "16:9", "9:16", "4:3", "3:4"],
            "supported_sizes_by_aspect_ratio": dict(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO),
            "pixel_bounds": [512, 4096],
            "provider_protocol": "ark_image",
            "supports_provider_idempotency_token": False,
            "supports_remote_task_lookup": False,
            "adapter_profile": _image_profile(
                "volcengine_ark:doubao-seedream-4-0-250828",
                max_images=14,
                adapter_id="ark-image-native",
                transport_kind="ark_image_native",
            ),
        },
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedance-2-0-mini-260615",
        display_name="Doubao Seedance 2.0 Mini",
        capability="video",
        capability_metadata=_video_capability_metadata(
            _ark_video_profile("volcengine_ark:doubao-seedance-2-0-mini-260615")
        ),
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedance-2-0-260128",
        display_name="Doubao Seedance 2.0",
        capability="video",
        capability_metadata=_video_capability_metadata(
            _ark_video_profile("volcengine_ark:doubao-seedance-2-0-260128")
        ),
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedance-2-5-260628",
        display_name="Doubao Seedance 2.5",
        capability="video",
        capability_metadata=_video_capability_metadata(
            _ark_video_profile("volcengine_ark:doubao-seedance-2-5-260628")
        ),
    ),
    TrustedModelManifest(
        provider_id="volcengine_ark",
        provider_model_id="doubao-seedance-2-5-flash-261115",
        display_name="Doubao Seedance 2.5 Flash",
        capability="video",
        capability_metadata=_video_capability_metadata(
            _ark_video_profile(
                "volcengine_ark:doubao-seedance-2-5-flash-261115",
                max_duration_seconds=30,
                resolutions=("480p", "720p"),
                max_references=20,
            ),
            duration_range_seconds=(4, 30),
            resolutions=("480p", "720p"),
            max_references=20,
            reference_limits={"image": 10, "video": 5, "audio": 5},
        ),
    ),
    TrustedModelManifest(
        provider_id="openrouter",
        provider_model_id="openai/gpt-image-2",
        display_name="GPT Image 2",
        capability="image",
        capability_metadata={
            "accepted_input_types": ["text", "image"],
            "max_references": 16,
            "reference_limits": {"image": 16, "video": 0, "audio": 0},
            "supported_parameters": [
                "size",
                "quality",
                "background",
                "output_format",
                "output_compression",
                "resolution",
                "aspect_ratio",
            ],
            "provider_protocol": "openrouter_images",
            "supports_provider_idempotency_token": False,
            "supports_remote_task_lookup": False,
            "adapter_profile": dict(_OPENROUTER_IMAGE_PROFILE),
            "openrouter_routing": _OPENROUTER_IMAGE_ROUTING.model_dump(mode="json"),
        },
    ),
    *(
        TrustedModelManifest(
            provider_id="teamorouter",
            provider_model_id=model_id,
            display_name=display_name,
            capability="image",
            capability_metadata={
                "accepted_input_types": ["text", "image"],
                "max_references": 16,
                "reference_limits": {"image": 16, "video": 0, "audio": 0},
                "supported_parameters": [
                    "size",
                    "aspect_ratio",
                    "quality",
                    "background",
                    "output_format",
                    "output_compression",
                ],
                "supported_aspect_ratios": list(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO),
                "supported_sizes_by_aspect_ratio": dict(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO),
                "provider_protocol": "openai_images",
                "supports_provider_idempotency_token": False,
                "supports_remote_task_lookup": False,
                "adapter_profile": dict(TEAMOROUTER_IMAGE_PROFILES[f"teamorouter:{model_id}"]),
            },
        )
        for model_id, display_name in TEAMOROUTER_IMAGE_MODELS
    ),
    TrustedModelManifest(
        provider_id="openrouter",
        provider_model_id="openai/gpt-5.6-sol",
        display_name="GPT-5.6 Sol",
        capability="text",
        capability_metadata={
            "agent_compatible": True,
            "provider_protocol": "openai_compatible",
            "accepted_input_types": ["text"],
            "supports_structured_output": True,
            "supports_tool_calls": True,
            "supports_streaming": True,
            "supports_streamed_tool_calls": False,
            "supports_reasoning_controls": True,
            "thinking_format": "openai",
            "reasoning_control": "reasoning_effort",
            "structured_transport": "non_streaming_json_schema",
            "default_max_output_tokens": 8192,
            "adapter_id": _OPENROUTER_TEXT_ADAPTER_REVISION,
            "adapter_revision": _OPENROUTER_TEXT_ADAPTER_REVISION,
            "transport_kind": "pi_native_openai_compatible",
            "capability_revision": _OPENROUTER_TEXT_CAPABILITY_REVISION,
            "conformance_status": "unverified",
            "adapter_profile": dict(_OPENROUTER_TEXT_PROFILE),
            "openrouter_routing": _OPENROUTER_TEXT_ROUTING.model_dump(mode="json"),
        },
    ),
    TrustedModelManifest(
        provider_id="minimax",
        provider_model_id="MiniMax-Hailuo-2.3",
        display_name="MiniMax Hailuo 2.3",
        capability="video",
        capability_metadata={
            "accepted_input_types": ["text", "image"],
            "max_references": 1,
            "reference_limits": {"image": 1, "video": 0, "audio": 0},
            "supported_parameters": ["duration", "resolution", "aspect_ratio", "generate_audio"],
            "duration_seconds": [6, 10],
            "provider_protocol": "minimax_video_generation",
            "supports_provider_idempotency_token": True,
            "supports_remote_task_lookup": True,
            "adapter_profile": dict(_MINIMAX_VIDEO_PROFILES["MiniMax-Hailuo-2.3"]),
        },
    ),
    TrustedModelManifest(
        provider_id="minimax",
        provider_model_id="MiniMax-Hailuo-2.3-Fast",
        display_name="MiniMax Hailuo 2.3 Fast",
        capability="video",
        capability_metadata={
            "accepted_input_types": ["text", "image"],
            "max_references": 1,
            "reference_limits": {"image": 1, "video": 0, "audio": 0},
            "supported_parameters": ["duration", "resolution", "aspect_ratio", "generate_audio"],
            "duration_seconds": [6, 10],
            "provider_protocol": "minimax_video_generation",
            "supports_provider_idempotency_token": True,
            "supports_remote_task_lookup": True,
            "adapter_profile": dict(_MINIMAX_VIDEO_PROFILES["MiniMax-Hailuo-2.3-Fast"]),
        },
    ),
    TrustedModelManifest(
        provider_id="minimax",
        provider_model_id="MiniMax-Hailuo-02",
        display_name="MiniMax Hailuo 02",
        capability="video",
        capability_metadata={
            "accepted_input_types": ["text", "image"],
            "max_references": 1,
            "reference_limits": {"image": 1, "video": 0, "audio": 0},
            "supported_parameters": ["duration", "resolution", "aspect_ratio", "generate_audio"],
            "duration_seconds": [6, 10],
            "provider_protocol": "minimax_video_generation",
            "supports_provider_idempotency_token": True,
            "supports_remote_task_lookup": True,
            "adapter_profile": dict(_MINIMAX_VIDEO_PROFILES["MiniMax-Hailuo-02"]),
        },
    ),
    TrustedModelManifest(
        provider_id="tianpuyue",
        provider_model_id="TemPolor-i3",
        display_name="TemPolor i3",
        capability="audio",
        capability_metadata={
            "accepted_input_types": ["text"],
            "max_references": 0,
            "reference_limits": {"image": 0, "video": 0, "audio": 0},
            "supported_parameters": ["duration_seconds"],
            "duration_range_seconds": [1, 120],
            "automatic_tier_priority": 1,
            "provider_protocol": "tianpuyue_audio",
            "supports_provider_idempotency_token": False,
            "supports_remote_task_lookup": True,
        },
    ),
    TrustedModelManifest(
        provider_id="tianpuyue",
        provider_model_id="TemPolor-i3.5",
        display_name="TemPolor i3.5",
        capability="audio",
        capability_metadata={
            "accepted_input_types": ["text"],
            "max_references": 0,
            "reference_limits": {"image": 0, "video": 0, "audio": 0},
            "supported_parameters": ["duration_seconds"],
            "duration_range_seconds": [1, 270],
            "automatic_tier_priority": 2,
            "provider_protocol": "tianpuyue_audio",
            "supports_provider_idempotency_token": False,
            "supports_remote_task_lookup": True,
        },
    ),
    TrustedModelManifest(
        provider_id="fake",
        provider_model_id="deterministic-text",
        display_name="Deterministic Text",
        capability="text",
        capability_metadata={
            "agent_compatible": True,
            "provider_protocol": "fake",
            "accepted_input_types": ["text"],
            "supports_structured_output": True,
            "supports_tool_calls": True,
            "supports_streaming": True,
            "supports_streamed_tool_calls": False,
            "supports_reasoning_controls": False,
            "thinking_format": "none",
            "reasoning_control": "none",
            "structured_transport": "non_streaming_tool_call",
            "default_max_output_tokens": 8192,
        },
    ),
    TrustedModelManifest(
        provider_id="fake",
        provider_model_id="deterministic-image",
        display_name="Deterministic Image",
        capability="image",
        capability_metadata={
            "accepted_input_types": ["text", "image"],
            "max_references": 8,
            "reference_limits": {"image": 8, "video": 0, "audio": 0},
            "supported_parameters": ["aspect_ratio", "size"],
            "supported_aspect_ratios": ["1:1", "16:9", "9:16", "4:3", "3:4"],
            "supported_sizes_by_aspect_ratio": dict(GUIDED_IMAGE_SIZES_BY_ASPECT_RATIO),
            "pixel_bounds": [512, 4096],
            "provider_protocol": "fake",
            "supports_reference_only_generation": True,
            "supports_provider_idempotency_token": True,
            "supports_remote_task_lookup": True,
        },
    ),
    TrustedModelManifest(
        provider_id="fake",
        provider_model_id="deterministic-video",
        display_name="Deterministic Video",
        capability="video",
        capability_metadata={
            "accepted_input_types": ["text", "image", "video", "audio"],
            "max_references": 15,
            "reference_limits": {"image": 9, "video": 3, "audio": 3},
            "supported_parameters": [
                "aspect_ratio",
                "resolution",
                "duration_seconds",
                "generate_audio",
            ],
            "supported_aspect_ratios": ["16:9", "9:16", "1:1"],
            "supported_resolutions": ["480p", "720p", "1080p"],
            "duration_range_seconds": [1, 15],
            "default_parameters": {
                "duration_seconds": 5,
                "resolution": "720p",
                "aspect_ratio": "16:9",
                "generate_audio": False,
            },
            "supports_native_audio": True,
            "provider_protocol": "fake",
            "supports_provider_idempotency_token": True,
            "supports_remote_task_lookup": True,
        },
    ),
    TrustedModelManifest(
        provider_id="fake",
        provider_model_id="deterministic-audio",
        display_name="Deterministic Audio",
        capability="audio",
        capability_metadata={
            "accepted_input_types": ["text"],
            "max_references": 0,
            "reference_limits": {"image": 0, "video": 0, "audio": 0},
            "supported_parameters": ["duration_seconds"],
            "duration_range_seconds": [1, 600],
            "provider_protocol": "fake",
            "supports_provider_idempotency_token": True,
            "supports_remote_task_lookup": True,
        },
    ),
)

_RETIRED_MODEL_REFS = frozenset(
    {
        "volcengine_ark:doubao-seed-2-0-mini-260428",
        "volcengine_ark:doubao-seedream-5-0-250128",
        "volcengine_ark:doubao-seedream-5-0-260128",
        # Superseded by doubao-seedance-2-5-260628 in the trusted catalog.
        "volcengine_ark:doubao-seedance-2-5-260128",
        "openai:gpt-image-2",
    }
)
_BLOCKING_RETIRED_DEFAULT_REFS = frozenset({"openai:gpt-image-2"})
# Retired ids that the same provider model now serves under a new id; nodes
# pinned to the old id run on the successor instead of failing.
RETIRED_MODEL_SUCCESSORS: Mapping[str, str] = {
    "volcengine_ark:doubao-seedance-2-5-260128": "volcengine_ark:doubao-seedance-2-5-260628",
}
_CREDENTIAL_INDEPENDENT_SELECTION_REFS = frozenset({"openrouter:openai/gpt-image-2"})


class StaticProviderCatalogAdapter:
    """Default deterministic adapter used until a provider implements discovery."""

    def __init__(self, provider_id: str) -> None:
        self.provider_id = provider_id

    def discover_model_ids(self) -> tuple[str, ...]:
        return tuple(
            manifest.provider_model_id
            for manifest in _TRUSTED_MANIFESTS
            if manifest.provider_id == self.provider_id
        )


def compatible_version_manifests(provider_id: str) -> tuple[TrustedModelManifest, ...]:
    """Only model-independent native families may serve as version templates."""
    return tuple(
        manifest
        for manifest in _TRUSTED_MANIFESTS
        if manifest.provider_id == provider_id
        and manifest.model_ref not in _RETIRED_MODEL_REFS
        and (
            (provider_id in {"siliconflow", "volcengine_ark"} and manifest.capability == "text")
            or (provider_id == "volcengine_ark" and manifest.capability in {"image", "video"})
        )
    )


def is_reserved_model_identity(model_ref: str) -> bool:
    """Configured versions cannot resurrect retired IDs or replace code-owned ones."""
    return model_ref in _RETIRED_MODEL_REFS or any(
        manifest.model_ref == model_ref for manifest in _TRUSTED_MANIFESTS
    )


class OpenRouterCatalogAdapter:
    """Confirm the two trusted OpenRouter slugs from bounded metadata reads."""

    provider_id = "openrouter"
    discovery_mode = "remote"
    _APPROVED_BASE_URL = "https://openrouter.ai/api/v1"
    _TEXT_MODEL_ID = "openai/gpt-5.6-sol"
    _IMAGE_MODEL_ID = "openai/gpt-image-2"

    def __init__(
        self,
        *,
        api_key: str,
        text_base_url: str = _APPROVED_BASE_URL,
        image_base_url: str = _APPROVED_BASE_URL,
        transport: ProviderHttpTransport | None = None,
        timeout_seconds: float = 5.0,
        max_response_bytes: int = 256 * 1024,
    ) -> None:
        normalized_key = api_key.strip()
        if not normalized_key or any(char in normalized_key for char in ("\r", "\n", "\x00")):
            raise ValueError("model_catalog_sync_failed")
        self._api_key = normalized_key
        self._text_base_url = self._approved_base_url(text_base_url)
        self._image_base_url = self._approved_base_url(image_base_url)
        self._transport = transport or UrllibProviderHttpTransport()
        self._timeout_seconds = timeout_seconds
        self._max_response_bytes = max_response_bytes

    def discover_model_ids(self) -> tuple[str, ...]:
        discovered: list[str] = []
        if self._endpoint_has_model(
            url=f"{self._text_base_url}/models",
            model_id=self._TEXT_MODEL_ID,
            output_modality="text",
        ):
            discovered.append(self._TEXT_MODEL_ID)
        if self._endpoint_has_model(
            url=f"{self._image_base_url}/models?output_modalities=image",
            model_id=self._IMAGE_MODEL_ID,
            output_modality="image",
        ):
            discovered.append(self._IMAGE_MODEL_ID)
        return tuple(sorted(discovered))

    @classmethod
    def _approved_base_url(cls, value: str) -> str:
        normalized = value.rstrip("/")
        if normalized != cls._APPROVED_BASE_URL:
            raise ValueError("model_catalog_sync_failed")
        return normalized

    def _endpoint_has_model(
        self,
        *,
        url: str,
        model_id: str,
        output_modality: str,
    ) -> bool:
        try:
            response = self._transport.get(
                url=url,
                headers={"Authorization": f"Bearer {self._api_key}"},
                timeout_seconds=self._timeout_seconds,
                max_response_bytes=self._max_response_bytes,
            )
        except (OSError, TimeoutError) as exc:
            raise ValueError("model_catalog_sync_failed") from exc
        if not 200 <= response.status_code < 300:
            raise ValueError("model_catalog_sync_failed")
        try:
            payload = json.loads(response.body)
        except (TypeError, ValueError) as exc:
            raise ValueError("model_catalog_sync_failed") from exc
        if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
            raise ValueError("model_catalog_sync_failed")
        for item in payload["data"]:
            if not isinstance(item, dict) or item.get("id") != model_id:
                continue
            architecture = item.get("architecture")
            modalities = (
                architecture.get("output_modalities") if isinstance(architecture, dict) else None
            )
            if not isinstance(modalities, list) or output_modality not in modalities:
                raise ValueError("model_catalog_sync_failed")
            return True
        return False


def fake_models_allowed(settings: Settings) -> bool:
    """Match the deterministic executor selected by the Canvas runtime."""

    return settings.agent_runtime_mode == "fake" or settings.media_mode == "mock"


class ProviderModelCatalogService:
    """Own trusted model metadata, availability, query filtering, and defaults."""

    def __init__(
        self,
        repository: ProviderModelRepository,
        *,
        adapters: tuple[ProviderCatalogAdapter, ...] | None = None,
        openrouter_adapter: ProviderCatalogAdapter | None = None,
        siliconflow_adapter: ProviderCatalogAdapter | None = None,
        capability_available: Callable[[str, str], bool] | None = None,
        allow_fake: bool = False,
    ) -> None:
        self._repository = repository
        self._allow_fake = allow_fake
        configured_adapters = adapters or tuple(
            StaticProviderCatalogAdapter(provider_id)
            for provider_id in (
                "siliconflow",
                "volcengine_ark",
                "tianpuyue",
                "openrouter",
                "minimax",
                "teamorouter",
                "fake",
            )
        )
        self._adapters = {adapter.provider_id: adapter for adapter in configured_adapters}
        if siliconflow_adapter is not None:
            if siliconflow_adapter.provider_id != "siliconflow":
                raise ValueError("provider_not_supported")
            self._adapters["siliconflow"] = siliconflow_adapter
        if openrouter_adapter is not None:
            if openrouter_adapter.provider_id != "openrouter":
                raise ValueError("provider_not_supported")
            self._adapters["openrouter"] = openrouter_adapter
        self._capability_available = capability_available or self._repository_capability_available

    def sync(self, provider_id: str, *, now: str) -> CatalogSyncResult:
        if provider_id not in self._adapters:
            raise ValueError("provider_not_supported")
        sync_run_id = f"sync_{uuid4().hex}"
        try:
            visible_model_ids = self._visible_model_ids(provider_id)
        except Exception as exc:
            self._repository.record_sync_run(
                sync_run_id=sync_run_id,
                provider_id=provider_id,
                status="failed",
                catalog_revision=None,
                summary={"visible_model_count": 0},
                error_code="model_catalog_sync_failed",
                created_at=now,
            )
            raise ValueError("model_catalog_sync_failed") from exc

        models = self._project_models(provider_id, visible_model_ids)
        configured_refs = {
            model.model_ref
            for model in self._repository.list_models(provider_id=provider_id)
            if model.source == "configured"
        }
        models = [model for model in models if model["model_ref"] not in configured_refs]
        persisted = self._repository.upsert_models(
            provider_id=provider_id,
            models=models,
            updated_at=now,
        )
        revision = max((model.catalog_revision for model in persisted), default=None)
        self._repository.record_sync_run(
            sync_run_id=sync_run_id,
            provider_id=provider_id,
            status="succeeded",
            catalog_revision=revision,
            summary={"visible_model_count": len(visible_model_ids)},
            error_code=None,
            created_at=now,
        )
        return CatalogSyncResult(
            sync_run_id=sync_run_id,
            provider_id=provider_id,
            status="succeeded",
            catalog_revision=revision,
            discovery_mode=getattr(
                self._adapters[provider_id], "discovery_mode", "static_manifest"
            ),
        )

    def reconcile_trusted_models(
        self,
        provider_id: str,
        *,
        now: str,
    ) -> tuple[ProviderModelRecord, ...]:
        """Converge code-owned model projections without touching user policy."""

        visible_model_ids = self._visible_model_ids(provider_id)
        projected = tuple(
            model
            for model in self._project_models(provider_id, visible_model_ids)
            if model["source"] == "built_in"
        )
        existing = {
            model.model_ref: model
            for model in self._repository.list_models(provider_id=provider_id)
        }
        changed = tuple(
            model
            for model in projected
            if _trusted_projection_changed(existing.get(str(model["model_ref"])), model)
        )
        if not changed:
            return ()
        return self._repository.upsert_models(
            provider_id=provider_id,
            models=changed,
            updated_at=now,
        )

    def reconcile_retired_models(self, *, now: str) -> tuple[ProviderModelRecord, ...]:
        """Preserve retired built-ins while removing them from active provider sync."""

        model_ref = "openai:gpt-image-2"
        try:
            existing = self._repository.get_model(model_ref)
        except ValueError:
            existing = None
        metadata = (
            existing.capability_metadata
            if existing is not None
            else {
                "historical": True,
                "adapter_profile": dict(_HISTORICAL_OPENAI_IMAGE_PROFILE),
            }
        )
        projected = {
            "model_ref": model_ref,
            "provider_model_id": "gpt-image-2",
            "display_name": "GPT Image 2",
            "capability": "image",
            "capability_metadata": metadata,
            "source": "built_in",
            "availability": "deprecated",
            "unavailable_reason": "provider_model_retired",
        }
        if not _trusted_projection_changed(existing, projected):
            return ()
        return self._repository.upsert_models(
            provider_id="openai",
            models=(projected,),
            updated_at=now,
        )

    def ensure_no_retired_defaults(self) -> None:
        if any(
            default.model_ref in _BLOCKING_RETIRED_DEFAULT_REFS
            for default in self._repository.get_defaults().values()
        ):
            raise ValueError("retired_model_default_conflict")

    def _visible_model_ids(self, provider_id: str) -> set[str]:
        adapter = self._adapters.get(provider_id)
        if adapter is None:
            raise ValueError("provider_not_supported")
        return set(adapter.discover_model_ids())

    def _project_models(
        self,
        provider_id: str,
        visible_model_ids: set[str],
    ) -> list[dict[str, Any]]:
        trusted = {
            manifest.provider_model_id: manifest
            for manifest in _TRUSTED_MANIFESTS
            if manifest.provider_id == provider_id
        }
        existing_built_ins = {
            model.provider_model_id: model
            for model in self._repository.list_models(provider_id=provider_id)
            if model.source == "built_in"
        }
        static_discovery = isinstance(self._adapters.get(provider_id), StaticProviderCatalogAdapter)
        models: list[dict[str, Any]] = []
        for provider_model_id in sorted(visible_model_ids):
            manifest = trusted.get(provider_model_id)
            if manifest is None:
                models.append(
                    {
                        "model_ref": f"{provider_id}:{provider_model_id}",
                        "provider_model_id": provider_model_id,
                        "display_name": provider_model_id,
                        "capability": "text",
                        "capability_metadata": {},
                        "source": "discovered",
                        "availability": "unsupported",
                        "unavailable_reason": "model_not_supported",
                    }
                )
                continue
            if manifest.model_ref in _RETIRED_MODEL_REFS:
                models.append(
                    {
                        **_trusted_projection(manifest, available=False),
                        "availability": "deprecated",
                        "unavailable_reason": "model_retired",
                    }
                )
                continue
            previous = existing_built_ins.get(provider_model_id)
            if (
                static_discovery
                and previous is not None
                and previous.unavailable_reason == "provider_model_not_visible"
            ):
                models.append(
                    _trusted_projection(
                        manifest,
                        available=False,
                        unavailable_reason="provider_model_not_visible",
                    )
                )
                continue
            models.append(
                _trusted_projection(
                    manifest,
                    available=self._capability_is_available(
                        manifest.provider_id,
                        manifest.capability,
                    )
                    or manifest.model_ref in _CREDENTIAL_INDEPENDENT_SELECTION_REFS,
                    unavailable_reason="mock_mode_required" if provider_id == "fake" else None,
                )
            )
        previously_known = set(existing_built_ins)
        for provider_model_id in sorted(previously_known.difference(visible_model_ids)):
            manifest = trusted.get(provider_model_id)
            if manifest is None:
                model_ref = f"{provider_id}:{provider_model_id}"
                if model_ref in _RETIRED_MODEL_REFS:
                    previous = self._repository.get_model(model_ref)
                    models.append(
                        {
                            "model_ref": model_ref,
                            "provider_model_id": provider_model_id,
                            "display_name": previous.display_name,
                            "capability": previous.capability,
                            "capability_metadata": previous.capability_metadata,
                            "source": "built_in",
                            "availability": "deprecated",
                            "unavailable_reason": "model_retired",
                        }
                    )
                continue
            if manifest.model_ref in _RETIRED_MODEL_REFS:
                models.append(
                    {
                        **_trusted_projection(manifest, available=False),
                        "availability": "deprecated",
                        "unavailable_reason": "model_retired",
                    }
                )
                continue
            models.append(
                _trusted_projection(
                    manifest,
                    available=False,
                    unavailable_reason="provider_model_not_visible",
                )
            )
        return models

    def list_models(
        self,
        *,
        provider_id: str | None = None,
        capability: str | None = None,
        node_type: str | None = None,
        purpose: str | None = None,
        include_unavailable: bool = False,
    ) -> tuple[ProviderModelRecord, ...]:
        required_capability = _required_capability(
            node_type=node_type, purpose=purpose, capability=capability
        )
        if node_type == "editing":
            return ()
        models = self._repository.list_models(
            provider_id=provider_id,
            capability=required_capability,
            availability=None,
        )
        # Many models share a provider. Its stored keys are looked up once per list.
        available = lru_cache(maxsize=None)(self._capability_is_available)
        models = tuple(
            self._with_current_credential_availability(model, available) for model in models
        )
        if not include_unavailable:
            models = tuple(
                model
                for model in models
                if model.availability == "available" and _is_execution_conformant(model)
            )
        if node_type == "script" or purpose == "agent":
            models = tuple(
                model for model in models if bool(model.capability_metadata.get("agent_compatible"))
            )
        return models

    def get_model(self, model_ref: str) -> ProviderModelRecord:
        """Return one model with current capability credential availability."""

        return self._with_current_credential_availability(
            self._repository.get_model(model_ref), self._capability_is_available
        )

    def current_conformance(
        self,
        *,
        model_ref: str,
        operation: str,
    ) -> ProviderModelConformanceRunRecord | None:
        return self._repository.current_conformance(
            model_ref=model_ref,
            operation=operation,
        )

    def set_defaults(
        self,
        defaults: Mapping[str, str],
        *,
        modes: Mapping[str, str] | None = None,
        thinking_modes: Mapping[str, str] | None = None,
        now: str,
    ) -> dict[str, ModelDefaultRecord]:
        mode_updates = dict(modes or {})
        thinking_mode_updates = dict(thinking_modes or {})
        if not defaults and not mode_updates and not thinking_mode_updates:
            raise ValueError("model_default_update_invalid")
        for default_key, model_ref in defaults.items():
            try:
                model = self.get_model(model_ref)
            except ValueError as exc:
                raise ValueError("model_not_found") from exc
            if model.availability != "available":
                raise ValueError("model_unavailable")
            if not _model_matches_default(default_key, model):
                raise ValueError("model_capability_mismatch")
        for default_key, selection_mode in mode_updates.items():
            if selection_mode not in {"automatic", "explicit"}:
                raise ValueError("model_default_mode_invalid")
            if selection_mode == "automatic" and default_key != "audio":
                raise ValueError("model_automatic_policy_unsupported")
        for default_key, thinking_mode in thinking_mode_updates.items():
            if default_key not in {"agent", "text"}:
                raise ValueError("model_default_thinking_mode_unsupported")
            if thinking_mode not in {"disabled", "enabled"}:
                raise ValueError("model_default_thinking_mode_invalid")
        try:
            return self._repository.set_defaults(
                defaults,
                modes=mode_updates,
                thinking_modes=thinking_mode_updates,
                updated_at=now,
            )
        except ValueError as exc:
            if str(exc) == "model_default_capability_invalid":
                raise ValueError("model_capability_mismatch") from exc
            raise

    def get_defaults(self) -> dict[str, str]:
        return {key: record.model_ref for key, record in self._repository.get_defaults().items()}

    def get_default_records(self) -> dict[str, ModelDefaultRecord]:
        """Return the public default references with their monotonic revisions."""

        return self._repository.get_defaults()

    def _capability_is_available(self, provider_id: str, capability: str) -> bool:
        if provider_id == "fake":
            return self._allow_fake
        return self._capability_available(provider_id, capability)

    def _repository_capability_available(self, provider_id: str, capability: str) -> bool:
        try:
            connection = self._repository.get_connection(provider_id)
        except ValueError:
            return False
        status = connection.credential_status.get(capability)
        return isinstance(status, Mapping) and status.get("configured") is True

    def _with_current_credential_availability(
        self,
        model: ProviderModelRecord,
        capability_is_available: Callable[[str, str], bool],
    ) -> ProviderModelRecord:
        if model.provider_id == "fake":
            if not self._allow_fake and model.availability == "available":
                return replace(
                    model, availability="unavailable", unavailable_reason="mock_mode_required"
                )
            return model
        credential_managed = model.availability == "available" or (
            model.availability == "unavailable"
            and model.unavailable_reason == "provider_credentials_missing"
        )
        if not credential_managed:
            return model
        from app.services.configured_agent_conformance import (
            configured_operation_status,
            requires_operation_evidence,
        )
        from app.services.video_agent_operation_registry import VideoAgentOperationRegistry

        if requires_operation_evidence(model):
            operations = VideoAgentOperationRegistry().names()
            if not any(
                evidence.operation in operations
                and configured_operation_status(model, evidence.operation, evidence)
                in {"compatible", "certified"}
                for evidence in self._repository.current_conformances(model.model_ref)
            ):
                return replace(
                    model,
                    availability="unavailable",
                    unavailable_reason="model_conformance_required",
                )
        available = (
            model.model_ref in _CREDENTIAL_INDEPENDENT_SELECTION_REFS
            or capability_is_available(model.provider_id, model.capability)
        )
        availability = "available" if available else "unavailable"
        unavailable_reason = None if available else "provider_credentials_missing"
        if model.availability == availability and model.unavailable_reason == unavailable_reason:
            return model
        return replace(
            model,
            availability=availability,
            unavailable_reason=unavailable_reason,
        )


def _is_execution_conformant(model: ProviderModelRecord) -> bool:
    raw_profile = model.capability_metadata.get("adapter_profile")
    if raw_profile is None:
        return True
    try:
        profile = ProviderAdapterProfileV1.model_validate(raw_profile)
    except Exception:
        return False
    return profile.conformance_status in {"compatible", "certified"}


def _required_capability(
    *,
    node_type: str | None,
    purpose: str | None,
    capability: str | None,
) -> str | None:
    if capability is not None:
        return capability
    if node_type in {"text", "script"}:
        return "text"
    if node_type in {"image", "video", "audio"}:
        return node_type
    if purpose in {"agent", "text", "image", "video", "audio"}:
        return "text" if purpose == "agent" else purpose
    return None


def _model_matches_default(default_key: str, model: ProviderModelRecord) -> bool:
    if default_key == "agent":
        return model.capability == "text" and bool(
            model.capability_metadata.get("agent_compatible")
        )
    return model.capability == default_key


def _trusted_projection(
    manifest: TrustedModelManifest,
    *,
    available: bool,
    unavailable_reason: str | None = None,
) -> dict[str, Any]:
    capability_metadata = dict(manifest.capability_metadata)
    if manifest.adapter_profile is not None:
        capability_metadata["adapter_profile"] = dict(manifest.adapter_profile)
    return {
        "model_ref": manifest.model_ref,
        "provider_model_id": manifest.provider_model_id,
        "display_name": manifest.display_name,
        "capability": manifest.capability,
        "capability_metadata": capability_metadata,
        "source": "built_in",
        "availability": "available" if available else "unavailable",
        "unavailable_reason": (
            None if available else unavailable_reason or "provider_credentials_missing"
        ),
    }


def _trusted_projection_changed(
    existing: ProviderModelRecord | None,
    projected: Mapping[str, Any],
) -> bool:
    if existing is None:
        return True
    if existing.source != "built_in":
        return False
    # The stored record has been through JSON, where a tuple of the code becomes a list.
    projected = json.loads(json.dumps(projected))
    return any(
        current != projected[key]
        for key, current in (
            ("display_name", existing.display_name),
            ("capability", existing.capability),
            ("capability_metadata", existing.capability_metadata),
            ("availability", existing.availability),
            ("unavailable_reason", existing.unavailable_reason),
        )
    )
