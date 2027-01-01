"""The examples in the tests of the plugin and the page must match the API's models."""

import json
import os
from pathlib import Path

from pydantic import BaseModel
from pydantic.json_schema import models_json_schema
import pytest

from app.schemas import agent_canvas_codex as wire
from app.schemas.agent_canvas_execution_settings import AgentExecutionSettingsV2


ROOT = Path(__file__).resolve().parents[3]
EXAMPLES = ROOT / "plugins/adcraft-dev/fixtures/codex"
PAGE_EXAMPLES = ROOT / "apps/web/src/features/agent-canvas/codex/fixtures"
MODELS = {
    "brief": wire.CodexProjectBriefV1,
    "claim": wire.CodexTaskClaimResultV1,
    "claim.request": wire.CodexTaskClaimRequestV1,
    "execution-settings": AgentExecutionSettingsV2,
    "fail.request": wire.CodexTaskFailRequestV1,
    "film.final": wire.FilmCheckV1,
    "film.incomplete": wire.FilmCheckV1,
    "node-executor": wire.NodeExecutorV1,
    "outside-calls": wire.OutsideCallListV1,
    "plan": wire.CodexPlanResultV1,
    "plan.request": wire.CodexPlanRequestV1,
    "progress.request": wire.CodexTaskProgressRequestV1,
    "project-state": wire.CodexProjectStateV1,
    "project-state.waiting": wire.CodexProjectStateV1,
    "receipt": wire.CodexSubmissionReceiptV1,
    "session": wire.CodexSessionV1,
    "session-report.request": wire.CodexSessionReportV1,
    "submission.request": wire.CodexTaskSubmissionV1,
    "tasks": wire.CodexTaskListV1,
    "versions": wire.NodeVersionListV1,
}


def test_every_example_has_a_model():
    assert {path.stem for path in EXAMPLES.glob("*.json")} == {*MODELS, "schemas"}


@pytest.mark.parametrize("name", MODELS)
def test_example_matches_its_model(name):
    example = json.loads((EXAMPLES / f"{name}.json").read_bytes())
    parsed = MODELS[name].model_validate(example)
    if not name.endswith(".request"):
        # The page refuses unknown fields. Its tests can only see a new one in a full example.
        assert parsed.model_dump(mode="json") == example


def test_the_page_is_tested_with_the_same_examples():
    copies = list(PAGE_EXAMPLES.glob("*.json"))
    assert copies
    for path in copies:
        assert json.loads(path.read_bytes()) == json.loads((EXAMPLES / path.name).read_bytes()), (
            path.name
        )


def test_schemas_follow_the_models():
    models = [
        model
        for name, model in vars(wire).items()
        if name.endswith("V1")
        and not name.startswith("_")
        and isinstance(model, type)
        and issubclass(model, BaseModel)
        and model.__module__ == wire.__name__
    ]
    _, schemas = models_json_schema(
        [(model, "validation") for model in models], ref_template="#/$defs/{model}"
    )
    path = EXAMPLES / "schemas.json"
    if os.getenv("UPDATE_CODEX_SCHEMAS"):
        text = json.dumps(schemas, ensure_ascii=False, indent=1, sort_keys=True)
        path.write_text(text + "\n", encoding="utf-8", newline="\n")
    assert json.loads(path.read_text("utf-8")) == schemas, (
        "The models changed. Run this test once with UPDATE_CODEX_SCHEMAS=1."
    )
