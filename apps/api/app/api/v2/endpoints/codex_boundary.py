"""Who may call outside model providers: node choices and the record of such calls."""

from __future__ import annotations

from fastapi import APIRouter


router = APIRouter(tags=["v2-codex-boundary"])
