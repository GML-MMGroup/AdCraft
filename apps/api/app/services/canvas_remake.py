"""A remake plan binds per-target Agent instructions to immutable visual evidence."""

from __future__ import annotations

import hashlib
import json
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.schemas.agent_canvas import ResolvedMediaInputSnapshotV2

Coordinate = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]


class Candidate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label: str = Field(min_length=1, max_length=200)
    frame: int = Field(ge=0)
    box: tuple[Coordinate, Coordinate, Coordinate, Coordinate]
    intervals: list[tuple[float, float]] = Field(min_length=1, max_length=24)
    instruction: str = Field(min_length=1, max_length=1200)

    @model_validator(mode="after")
    def positive_area(self) -> Candidate:
        x0, y0, x1, y1 = self.box
        if x0 >= x1 or y0 >= y1:
            raise ValueError("Candidate preview needs a visible region.")
        if any(not 0 <= start < end for start, end in self.intervals):
            raise ValueError("Target time intervals must have a positive duration.")
        return self


class Match(BaseModel):
    model_config = ConfigDict(extra="forbid")
    image: int = Field(ge=1, le=10)
    role: Literal["character", "product", "prop", "scene"]
    description: str = Field(min_length=1, max_length=200)
    candidates: list[Candidate] = Field(max_length=6)


class MatchPlan(BaseModel):
    model_config = ConfigDict(extra="forbid")
    base_prompt: str = Field(min_length=1, max_length=5000)
    matches: list[Match] = Field(max_length=10)


def validate_observations(plan: MatchPlan, *, images: int, frames: int, duration: float) -> None:
    if sorted(row.image for row in plan.matches) != list(range(1, images + 1)):
        raise ValueError("The Agent did not account for every replacement image.")
    for row in plan.matches:
        if not row.candidates:
            raise ValueError(
                f"No source target was found for Image {row.image}. Review the references or direction."
            )
        if len({c.label for c in row.candidates}) != len(row.candidates):
            raise ValueError("The Agent returned indistinguishable target labels.")
        if any(end > duration + 0.05 for c in row.candidates for _, end in c.intervals):
            raise ValueError("A target time interval exceeds the source duration.")
        if any(f"Image {row.image}" not in c.instruction for c in row.candidates):
            raise ValueError("A replacement instruction cites the wrong image label.")
        if any(c.frame >= frames for c in row.candidates):
            raise ValueError("A target cites an unavailable video frame.")


def finalize(plan: MatchPlan, choices: dict[str, int]) -> str | None:
    clauses = [plan.base_prompt]
    for row in sorted(plan.matches, key=lambda item: item.image):
        index = 0 if len(row.candidates) == 1 else choices.get(str(row.image))
        if index is None:
            return None
        if not 0 <= index < len(row.candidates):
            raise ValueError("Target choice no longer exists.")
        clauses.append(row.candidates[index].instruction)
    return "\n".join(clauses)


def ordered_media(
    inputs: tuple[ResolvedMediaInputSnapshotV2, ...],
) -> list[ResolvedMediaInputSnapshotV2]:
    ordered = sorted(inputs, key=lambda item: (item.display_order, item.binding_id or ""))
    videos = [i for i in ordered if i.media_type == "video"]
    images = [i for i in ordered if i.media_type == "image"]
    if len(videos) != 1 or len(images) > 10 or len(ordered) != 1 + len(images):
        raise ValueError("Connect one reference video and up to ten replacement images.")
    if any(not i.asset_version_id for i in ordered):
        raise ValueError("Every remake reference needs a ready asset version.")
    return videos + images


def media_identity(items: list[ResolvedMediaInputSnapshotV2]) -> list[list[str]]:
    return [[i.media_type, i.asset_id, str(i.asset_version_id)] for i in items]


def digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()
