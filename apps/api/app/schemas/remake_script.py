from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class RemakeImage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["product", "character", "scene"]
    asset_id: str = Field(min_length=1, max_length=160)
    version_id: str = Field(min_length=1, max_length=160)


class RemakeScriptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    asset_id: str = Field(min_length=1, max_length=160)
    version_id: str = Field(min_length=1, max_length=160)
    segment: Literal["opening", "ending"]
    locale: Literal["zh-CN", "en"]
    images: list[RemakeImage] = Field(default_factory=list, max_length=3)
    direction: str = Field(default="", max_length=4000)


class RemakeShot(BaseModel):
    start: float = Field(ge=0, allow_inf_nan=False)
    end: float = Field(gt=0, allow_inf_nan=False)
    description: str = Field(min_length=1, max_length=1500, pattern=r"\S")


class RemakeShotList(BaseModel):
    shots: list[RemakeShot] = Field(min_length=1, max_length=40)


class RemakeScriptResult(BaseModel):
    content: str
    source_start_seconds: float
    duration_seconds: float
    aspect_ratio: str
