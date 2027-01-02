"""The displayed asset version owns its omitted references, even after a rerun."""

from time import monotonic, sleep

import pytest

from chat_media_helpers import add_output
from chat_media_helpers import canvas as canvas
from test_agent_canvas_guided_product_probe_api import png_bytes

from app.schemas.agent_canvas import CanvasBindingCreateRequestV2, CanvasNodeCreateRequestV2
from app.schemas.agent_canvas_runtime import ResolvedModelExecutionV1
from app.services.agent_canvas_node_execution import NodeExecutionContext
from app.services.agent_canvas_publication_metadata import project_canvas_publication_metadata
from app.services.agent_canvas_resolved_inputs import (
    AgentCanvasResolvedInputCompiler,
    apply_provider_reference_limits,
)


def test_generated_assets_keep_their_own_reference_omissions(canvas):
    client, runtime, workflow_id, _ = canvas
    ready = add_output(runtime, workflow_id, content=png_bytes(1, 2, 3))

    def revision():
        return runtime.workflows.get_workflow(workflow_id).revision

    def draft(title):
        return runtime.nodes.create(
            workflow_id,
            CanvasNodeCreateRequestV2(
                node_type="image",
                creative_role="general_image",
                title=title,
                position={"x": 0, "y": 0},
            ),
            expected_revision=revision(),
        )

    bike = draft("Source bike")
    beach = draft("Beach")

    def connect(source):
        return runtime.bindings.create(
            workflow_id,
            CanvasBindingCreateRequestV2(
                source=source,
                target_node_id=beach.node_id,
                input_role="image_reference",
            ),
            expected_revision=revision(),
        )

    def publish(run, limit):
        compiler = AgentCanvasResolvedInputCompiler(runtime.bindings)
        manifest = compiler.compile(
            workflow_id=workflow_id, target_node_id=beach.node_id, execution_id=run, node_run_id=run
        )
        model = ResolvedModelExecutionV1(
            model_ref="mock:image",
            provider_id="mock",
            provider_model_id="image",
            capability="image",
            provider_protocol="mock",
            credential_revision=1,
            catalog_revision=1,
            capability_metadata={"max_references": limit},
        )
        manifest = apply_provider_reference_limits(manifest, model)
        context = NodeExecutionContext(
            execution_id=run,
            node=runtime.workflows.get_node(workflow_id, beach.node_id),
            inputs=compiler.materialize_inputs(manifest),
            input_manifest=manifest,
        )
        publication = dict(
            workflow_id=workflow_id,
            node_id=beach.node_id,
            execution_id=run,
            filename="beach.png",
            mime_type="image/png",
            content=png_bytes(limit, 3, 4),
            fingerprint=run,
            publication_metadata=project_canvas_publication_metadata(context, None, {}),
        )
        prepared = runtime.assets.prepare_generated_bytes(**publication)
        published = runtime.assets.publish_generated_bytes(**publication)
        assert (
            prepared.asset_metadata["generated_asset_provenance"] == published.generation_provenance
        )
        return published

    limited = connect({"kind": "node_output", "source_node_id": ready["node_id"]})
    missing = connect({"kind": "node_output", "source_node_id": bike.node_id})
    pinned = connect(
        {
            "kind": "image_asset",
            "source_asset_id": ready["asset_id"],
            "source_asset_version_id": ready["version_id"],
        }
    )
    # Clients choose the ID when they restore a connection. An unusual one must not cost the result.
    sunset = draft("Sunset")
    path = f"/api/v2/workflows/{workflow_id}"
    restored = client.post(
        f"{path}/bindings/restore",
        headers={"If-Match": client.get(path).headers["etag"], "Idempotency-Key": "restore"},
        json={
            "binding_id": "reference 20",
            "source": {"kind": "node_output", "source_node_id": sunset.node_id},
            "target_node_id": beach.node_id,
            "input_role": "image_reference",
            "enabled": True,
            "order": 20,
            "metadata": {},
        },
    )
    assert restored.is_success, restored.text
    first = publish("first", 0)
    runtime.nodes.delete(workflow_id, bike.node_id, expected_revision=revision())
    runtime.bindings.delete(workflow_id, pinned.binding_id, expected_revision=revision())
    second = publish("second", 1)
    response = client.get(f"/api/v2/workflows/{workflow_id}/assets")
    assert response.status_code == 200
    versions = {a["version_id"]: a["generation_provenance"] for a in response.json()["assets"]}
    assert versions[second.version_id]["source_asset_version_ids"] == [ready["version_id"]]
    assert "omitted_optional_inputs" not in versions[second.version_id]
    omissions = versions[first.version_id]["omitted_optional_inputs"]
    by_binding = {item["binding_id"]: item for item in omissions}
    assert set(by_binding) == {limited.binding_id, missing.binding_id, pinned.binding_id}
    unavailable = by_binding[missing.binding_id]
    assert unavailable["reason_code"] == "omitted_no_output"
    assert unavailable["source_node_id"] == bike.node_id
    assert unavailable["source_title"] == bike.title
    assert unavailable["source_node_type"] == "image"
    excess = by_binding[limited.binding_id]
    assert excess["reason_code"] == "omitted_provider_reference_limit"
    assert excess["source_node_id"] == ready["node_id"]
    assert excess["source_title"] == "Verified image"
    assert excess["source_node_type"] == "image"
    assert excess["asset_id"] == ready["asset_id"]
    assert excess["asset_version_id"] == ready["version_id"]
    assert by_binding[pinned.binding_id]["source_title"] == "sample"
    assert by_binding[pinned.binding_id]["asset_version_id"] == ready["version_id"]
    saved = client.post(
        f"/api/v2/assets/{first.asset_id}/save-to-library",
        headers={"Idempotency-Key": "save-beach"},
        json={"category": "scene", "display_name": "Beach"},
    )
    assert saved.status_code == 201
    assert saved.json()["members"][0]["version_id"] == first.version_id


@pytest.mark.media
def test_a_note_about_a_missing_reference_never_costs_the_result(canvas):
    client, runtime, workflow_id, _ = canvas
    path = f"/api/v2/workflows/{workflow_id}"

    def send(url, body):
        etag = client.get(path).headers["etag"]
        response = client.post(
            f"{path}/{url}", headers={"If-Match": etag, "Idempotency-Key": url}, json=body
        )
        assert response.is_success, response.text
        return response.json()

    def image(title):
        node = {
            "node_type": "image",
            "creative_role": "general_image",
            "title": title,
            "generation_prompt": "A quiet beach",
            "position": {"x": 0, "y": 0},
        }
        return send("nodes", node)["node"]["node_id"]

    source, target = image("Beach"), image("Poster")
    reference = {
        "binding_id": "file:beach",
        "source": {"kind": "node_output", "source_node_id": source},
        "target_node_id": target,
        "input_role": "image_reference",
        "enabled": True,
        "order": 0,
        "metadata": {},
    }
    send("bindings/restore", reference)
    send("runs", {"scope": "selected_nodes", "node_ids": [target], "source_action": "node_run"})
    deadline = monotonic() + 40
    while (node := runtime.workflows.get_node(workflow_id, target)).status in {"queued", "working"}:
        assert monotonic() < deadline
        sleep(0.1)
    assert node.status == "ready", node.error
