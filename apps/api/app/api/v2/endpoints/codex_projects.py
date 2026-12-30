"""Project-level support for Codex: brief, plan, versions, film check, and call record."""

from __future__ import annotations

from fastapi import APIRouter


router = APIRouter(tags=["v2-codex-projects"])
