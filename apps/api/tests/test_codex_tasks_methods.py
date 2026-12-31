"""Server-side method checks and the sound versions named by a returned mix."""

import json

import pytest
from sqlalchemy import update

from app.persistence.models import AgentCanvasNodeRow, AssetVersionRow
from test_codex_projects_film import _assemble, _export, _get, _plan, _problems
from test_codex_tasks_helpers import AGENT, Canvas, canvas as canvas, report
from test_codex_tasks_results import _versions
from test_codex_tasks_validation import _accepted, _open, _refused, media as media


def _execution(method, tool="Offline generator"):
    return {"agent": AGENT, "method": method, "tool": tool}


def test_own_file_claim_requires_user_file_even_when_a_generator_is_available(canvas, media):
    canvas.run(canvas.add("image"))
    claim = canvas.claim(canvas.tasks()[0], own_file=True)
    image = media("png", "testsrc2=s=160x90")
    _refused(canvas, claim, image, "method_not_allowed", execution=_execution("native_tool"))
    result = _accepted(canvas, claim, image, execution=_execution("user_file"))
    assert result["execution"]["method"] == "user_file"


@pytest.mark.parametrize(
    ("kind", "method"),
    [
        ("text", "native_tool"),
        ("text", "local_composition"),
        ("image", "model_text"),
        ("image", "local_composition"),
        ("video", "model_text"),
        ("audio", "model_text"),
    ],
)
def test_invalid_method_precedes_file_validation(canvas, kind, method):
    claim = _open(canvas, kind)
    file = None if kind == "text" else b"bad media"
    _refused(canvas, claim, file, "method_not_allowed", execution=_execution(method))


def test_text_can_be_the_users_own_document(canvas):
    claim = _open(canvas, "text")
    result = _accepted(canvas, claim, None, text="My words", execution=_execution("user_file"))
    assert result["execution"]["method"] == "user_file"


def test_preview_only_assignment_cannot_become_a_final_film(canvas, media):
    client, wf = canvas.client, canvas.workflow_id
    ids = _plan(client, wf, [1])
    node = ids["clip-1"]
    data = media("mp4", "testsrc2=s=160x90:r=20", audio="sine")
    preview = report(video={"state": "available", "tool": "local_composition"})
    client.post("/api/v2/codex/sessions", json=preview).raise_for_status()
    canvas.run(node)
    claim = canvas.claim(canvas.tasks()[0])
    _refused(
        canvas,
        claim,
        data,
        "method_not_allowed",
        execution=_execution("model_text", "local_composition"),
    )
    client.post("/api/v2/codex/sessions", json=report()).raise_for_status()
    replayed = canvas.claim(claim["task"])
    assert replayed["replayed"]
    first = _accepted(canvas, replayed, data, execution=_execution("native_tool"))
    _assemble(client, wf)
    _export(client, canvas.runtime, wf, ids["film"])
    film = _get(client, wf)
    assert film["state"] == "preview"
    assert "clip_is_local_composition" in _problems(film)
    assert first["execution"]["method"] == "local_composition"

    canvas.run(node)
    redo = canvas.claim(canvas.tasks()[0])
    second = _accepted(canvas, redo, data, execution=_execution("native_tool", "My FFmpeg Studio"))
    assert second["execution"]["method"] == "native_tool"
    path = f"{canvas.url}/nodes/{node}/versions"
    restored = client.post(
        f"{path}/{first['version_id']}/restore",
        json={"expected_current_version_id": second["version_id"]},
    )
    restored.raise_for_status()
    assert [v["execution"]["method"] for v in restored.json()["versions"]["versions"]] == [
        "local_composition",
        "native_tool",
        "local_composition",
    ]
    assert "clip_is_local_composition" in _problems(_assemble(client, wf)["film"])


def test_tools_named_after_an_editor_are_editors(canvas, media):
    claim = _open(canvas, "image")
    for name in (
        "FF-MPEG v7.1",
        "MoviePy",
        " re_motion 4.0",
        "Open CV",
        "ImageMagick-7",
        "Manim_V0.18.0",
        "local composition",
        "ffmpeg.exe",
        "FFmpeg (zoompan, libx264)",
        "Python + Pillow",
        "Python script using cv2",
        "本地 FFmpeg 合成",
        "用 FFmpeg 脚本",
    ):
        _refused(
            canvas, claim, b"bad", "method_not_allowed", execution=_execution("native_tool", name)
        )
    data = media("png", "testsrc2=s=160x90")
    for name in ("Imagine with OpenCV", "image_gen, cropped with FFmpeg", "可灵（FFmpeg 裁切）"):
        result = _accepted(canvas, claim, data, execution=_execution("native_tool", name))
        assert result["execution"]["method"] == "native_tool"
        claim = _open(canvas, "image")


def test_editor_submitted_as_native_video_is_a_preview(canvas, media):
    claim = _open(canvas, "video", parameters={"duration_seconds": 1})
    result = _accepted(
        canvas,
        claim,
        media("mp4", "testsrc2=s=160x90:r=20"),
        execution=_execution("native_tool", "FFmpeg version 7.0"),
    )
    assert result["execution"]["method"] == "local_composition"


def test_audio_mix_requires_at_least_one_version(canvas, media):
    claim = _open(canvas, "audio")
    _refused(
        canvas,
        claim,
        media("wav", "sine"),
        "contained_version_unknown",
        execution=_execution("local_composition", "FFmpeg"),
    )


def test_mix_refuses_unknown_non_audio_unavailable_and_other_project_versions(canvas, media):
    sound = media("wav", "sine")
    other = Canvas(canvas.client, canvas.settings)
    try:
        foreign = _accepted(other, _open(other, "audio"), sound)["version_id"]
    finally:
        other.runtime.database.dispose()
    image = _accepted(canvas, _open(canvas, "image"), media("png", "testsrc2=s=160x90"))[
        "version_id"
    ]
    missing = _accepted(canvas, _open(canvas, "audio"), sound)["version_id"]
    with canvas.runtime.database.engine.begin() as conn:
        conn.execute(
            update(AssetVersionRow)
            .where(AssetVersionRow.version_id == missing)
            .values(status="unavailable")
        )
    claim = _open(canvas, "audio")
    unknown = ["absent", foreign, image, missing]
    response = canvas.submit(
        claim,
        sound,
        execution=_execution("local_composition", "FFmpeg"),
        contains_version_ids=unknown,
    )
    assert response.status_code == 422, response.text
    (problem,) = response.json()["detail"]["details"]["problems"]
    assert problem["code"] == "contained_version_unknown"
    assert problem["actual"] == unknown
    assert canvas.tasks()[0]["status"] == "claimed"


@pytest.mark.parametrize("kind", ["text", "image", "video"])
def test_a_result_without_sound_cannot_claim_it_contains_a_ready_version(canvas, media, kind):
    sound = _accepted(canvas, _open(canvas, "audio"), media("wav", "sine"))
    fields = {"contains_version_ids": [sound["version_id"]]}
    if kind == "video":
        claim = _open(canvas, kind, parameters={"duration_seconds": 1})
        data = media("mp4", "testsrc2=s=160x90:r=20")
    else:
        claim = _open(canvas, kind)
        data = media("png", "testsrc2=s=160x90") if kind == "image" else None
        if kind == "text":
            fields["text"] = "No sound"
    response = canvas.submit(claim, data, **fields)
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "codex_result_invalid"
    assert canvas.tasks()[0]["status"] == "claimed"
    if kind == "video":
        silent = media("mp4", "testsrc2=s=160x90:r=20", audio="anullsrc")
        assert canvas.submit(claim, silent, **fields).status_code == 422
        audible = media("mp4", "testsrc2=s=160x90:r=20", audio="sine")
        accepted = _accepted(canvas, claim, audible, **fields)
        assert accepted["contains_version_ids"] == fields["contains_version_ids"]


@pytest.mark.parametrize("method", ["local_composition", "user_file"])
def test_mix_result_and_version_keep_the_same_sound_ids_after_restore(canvas, media, method):
    music = _accepted(canvas, _open(canvas, "audio"), media("wav", "sine=frequency=440"))
    voice = _accepted(canvas, _open(canvas, "audio"), media("wav", "sine=frequency=880"))
    ids = [voice["version_id"], music["version_id"]]
    mix = media("wav", "aevalsrc=0.2*sin(440*2*PI*t)+0.2*sin(880*2*PI*t)")
    node = canvas.add("audio")
    canvas.run(node)
    claim = canvas.claim(canvas.tasks()[0])
    fields = {"contains_version_ids": ids, "execution": _execution(method, "FFmpeg")}
    result = _accepted(canvas, claim, mix, **fields)
    assert result["contains_version_ids"] == ids
    replay = canvas.submit(claim, mix, **fields).json()
    assert replay["replayed"] and replay["task"]["result"] == result
    canvas.run(node)
    redo = _accepted(canvas, canvas.claim(canvas.tasks()[0]), media("wav", "sine"))
    restored = canvas.client.post(
        f"{canvas.url}/nodes/{node}/versions/{result['version_id']}/restore",
        json={"expected_current_version_id": redo["version_id"]},
    )
    restored.raise_for_status()
    rows = [r for r in _versions(canvas) if r["asset_id"] == result["asset_id"]]
    assert [json.loads(r["metadata_json"]).get("codex_contains_version_ids", []) for r in rows] == [
        ids,
        [],
        ids,
    ]


def test_a_library_sound_counts_once_a_node_of_the_project_uses_it(canvas, media):
    used, loose = (
        _accepted(canvas, _open(canvas, "audio"), media("wav", f"sine=frequency={frequency}"))
        for frequency in (440, 660)
    )
    with canvas.runtime.database.engine.begin() as conn:
        conn.execute(
            update(AssetVersionRow)
            .where(AssetVersionRow.version_id.in_([used["version_id"], loose["version_id"]]))
            .values(source_workflow_id=None)
        )
        conn.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.output_asset_id == loose["asset_id"])
            .values(output_asset_id=used["asset_id"])
        )
    claim = _open(canvas, "audio")
    mix = media("wav", "sine=frequency=550")
    fields = {"execution": _execution("local_composition", "FFmpeg")}
    refused = canvas.submit(claim, mix, contains_version_ids=[loose["version_id"]], **fields)
    assert refused.status_code == 422, refused.text
    (problem,) = refused.json()["detail"]["details"]["problems"]
    assert problem["actual"] == [loose["version_id"]]
    accepted = _accepted(canvas, claim, mix, contains_version_ids=[used["version_id"]], **fields)
    assert accepted["contains_version_ids"] == [used["version_id"]]
