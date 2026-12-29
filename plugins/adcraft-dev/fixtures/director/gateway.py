"""Map JSON lines to the in-process API, including real SQLite and background work."""

from base64 import b64decode
from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

API = Path(__file__).resolve().parents[4] / "apps" / "api"
sys.path[:0] = [str(API), str(API / "tests")]
os.environ.pop("DATABASE_URL", None)

# The API imports settings eagerly. Never read project configuration in this test.
with patch("dotenv.load_dotenv", return_value=False):
    from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
    from app.core.config import Settings
    from app.persistence.errors import V2PersistenceError
    from app.schemas.agent_canvas_capabilities import TurnIntentDecisionV2
    from app.services.agent_canvas_conversation import DeterministicVideoAgentGateway
    from test_agent_canvas_guided_product_probe_api import create_product_api, png_bytes


class GuidedGateway(DeterministicVideoAgentGateway):
    def classify_turn_intent(self, context, *, turn_id):
        if context.user_input == "Plan an ad without a default model.":
            raise V2PersistenceError(
                "model_default_not_configured", "No installation default is configured for this node type."
            )
        return TurnIntentDecisionV2(
            mode="guided_production",
            objective=context.user_input,
            response_locale="en",
        )


def serve(root, output, seed=None):
    settings = Settings(
        media_data_dir=root / "media", agent_runtime_mode="fake", media_mode="mock",
        agent_runtime_base_url="http://127.0.0.1:0",
    )
    views = [root / name for name in ("柠檬 & ice.png", "side #1.png", "side [2].png")]
    for i, view in enumerate(views):
        view.write_bytes(png_bytes(210, 30 + i * 50, 90))
    print(json.dumps([str(view) for view in views]), file=output, flush=True)
    with patch("app.services.provider_model_bootstrap.PROJECT_ROOT", root):
        client = create_product_api(settings)
    runtime = create_agent_canvas_runtime(
        settings, bootstrap_model_policy=False, video_agent_gateway_override=GuidedGateway()
    )
    client.app.dependency_overrides[get_agent_canvas_runtime] = lambda: runtime
    try:
        for line in sys.stdin:
            request = json.loads(line)
            if "multipart" in request:
                request["content"] = b64decode(request.pop("multipart"))
            response = client.request(**request)
            if seed is not None and response.is_success:
                seed(runtime, request, response)
            if request["method"] == "POST" and response.is_success:
                # The test app has no lifespan polling worker. Drain its durable queue here.
                for _ in range(8):
                    prepared = runtime.prompt_preparation_worker.run_once()
                    cycle = runtime.continuation_worker.run_once()
                    if not prepared.claimed and not cycle.claimed:
                        break
            print(json.dumps({
                "status": response.status_code,
                "headers": dict(response.headers),
                "body": response.text,
            }), file=output, flush=True)
    finally:
        client.close()
        runtime.database.dispose()


if __name__ == "__main__":
    # Migration notices on stdout would otherwise corrupt JSON replies.
    output = sys.stdout
    with TemporaryDirectory() as temp, redirect_stdout(sys.stderr):
        serve(Path(temp), output)
