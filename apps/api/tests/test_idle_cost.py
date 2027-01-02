"""AdCraft runs all day. A request must not start it anew."""

import ssl
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from app import main
from app.schemas.agent_runtime import AgentRunRequest

from test_codex_boundary import create_node, new_project, settings

__all__ = ["settings"]
pytestmark = [pytest.mark.integration, pytest.mark.slow]


def test_a_request_repeats_no_work_of_the_start(settings):
    with TestClient(main.create_app(settings=settings)) as client:
        wf = new_project(client)
        create_node(client, wf, "image")
        repeated = AssertionError("done at the start")
        with (
            patch.object(AgentRunRequest, "model_json_schema", side_effect=repeated),
            patch.object(ssl, "create_default_context", side_effect=repeated),
        ):
            create_node(client, wf, "image")
