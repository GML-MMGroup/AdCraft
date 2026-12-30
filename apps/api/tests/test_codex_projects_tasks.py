"""Plan-to-film integration through HTTP with S1's offline session and real FFmpeg files."""

from uuid import uuid4

import pytest
from sqlalchemy import update

from app.persistence.models import AgentCanvasNodeRow
from test_codex_acceptance import clip, item, make, ok, refused, tool
from test_codex_tasks_helpers import AGENT, SESSION, canvas as canvas, report


pytestmark = [pytest.mark.integration, pytest.mark.media, pytest.mark.slow]


def _get(canvas, suffix=""):
    return ok(canvas.client.get(canvas.url + suffix))


def _plan(canvas, *items, **options):
    return ok(
        canvas.client.post(
            canvas.url + "/codex/plan",
            json={"items": items, "request_key": uuid4().hex, **options},
        )
    )


def _ids(result):
    return {row["item_key"]: row["node_id"] for row in result["items"]}


def _run(canvas, *nodes):
    revision = canvas.client.get(canvas.url).headers["etag"]
    accepted = ok(
        canvas.client.post(
            canvas.url + "/runs",
            headers={"If-Match": revision, "Idempotency-Key": uuid4().hex},
            json={"scope": "selected_nodes", "node_ids": nodes, "source_action": "node_run"},
        )
    )
    assert not accepted["skipped"], accepted


def _claim(canvas, node):
    task = next(task for task in canvas.tasks() if task["node_id"] == node)
    return canvas.claim(task)


def _submit(canvas, claim, path=None, **fields):
    text = claim["task"]["kind"] == "text"
    submission = {
        "execution": {
            "agent": AGENT,
            "method": "model_text" if text else "native_tool",
            "tool": None if text else "Offline generator",
            "model": "offline fixture",
        },
        "review_note": "Checked the numbered shot.",
        **fields,
    }
    result = ok(canvas.submit(claim, path.read_bytes() if path else None, **submission))
    assert result["task"]["status"] == "succeeded", result
    return result["task"]["result"]


def _versions(canvas, node):
    return _get(canvas, f"/nodes/{node}/versions")["versions"]


def _export(canvas, editor, expected_state="final"):
    manifest = _get(canvas, f"/nodes/{editor}")["structured_content"]["manifest"]
    job = ok(
        canvas.client.post(
            f"{canvas.url}/nodes/{editor}/export",
            headers={"Idempotency-Key": uuid4().hex},
            json={"expected_manifest_revision": manifest["manifest_revision"]},
        )
    )
    assert not job["skipped_inputs"]
    film = _get(canvas, "/film")
    assert film["state"] == expected_state, film["problems"]
    assert film["export"]["export_id"] == job["export_id"]
    return film


def _keyframe(number, source="script"):
    return item(f"frame{number}", "keyframe", source, shot={"number": number, "seconds": 1})


def test_project_routes_publish_models_and_map_bad_plans(canvas):
    paths = ok(canvas.client.get("/openapi.json"))["paths"]
    for method, suffix, model in (
        ("get", "/codex/brief", "CodexProjectBriefV1"),
        ("post", "/codex/plan", "CodexPlanResultV1"),
        ("get", "/nodes/{node_id}/versions", "NodeVersionListV1"),
        ("post", "/nodes/{node_id}/versions/{version_id}/restore", "NodeVersionRestoreResultV1"),
        ("get", "/film", "FilmCheckV1"),
        ("post", "/film/assemble", "FilmAssembleResultV1"),
    ):
        operation = paths["/api/v2/workflows/{workflow_id}" + suffix][method]
        response = operation["responses"]["200"]["content"]["application/json"]
        assert response["schema"]["$ref"] == f"#/components/schemas/{model}"
    invalid = {"request_key": "bad", "items": [clip(), clip()]}
    refused(canvas.client.post(canvas.url + "/codex/plan", json=invalid), "codex_plan_invalid", 422)
    assert not _get(canvas)["nodes"]


def test_a_subagent_writes_the_planned_script_before_the_keyframes(canvas):
    script = item("script", "script", prompt="Split the ad into two numbered shots.")
    ids = _ids(_plan(canvas, script, _keyframe(1)))
    _run(canvas, ids["script"], ids["frame1"])
    assert [task["node_id"] for task in canvas.tasks()] == [ids["script"]]
    claim = _claim(canvas, ids["script"])
    assert "two numbered shots" in claim["task"]["brief"]["request"]
    words = "Shot 1: a bottle. Shot 2: its label."
    _submit(canvas, claim, text=words)
    (frame_input,) = _claim(canvas, ids["frame1"])["task"]["brief"]["inputs"]
    assert frame_input["text"] == words
    assert [row["action"] for row in _plan(canvas, script)["items"]] == ["unchanged"]
    assert [version["text"] for version in _versions(canvas, ids["script"])] == [words]


def _world(canvas):
    """The creative direction that a guided project has before Codex takes over."""
    provenance = ("source_proposal_id", "source_option_id", "materialization_run_id")
    document = {
        "content": "Warm red light on hot noodles.",
        "core": {
            "premise": "Flavour becomes visible.",
            "era_and_place": "A noodle stall today",
            "world_rules": ["Steam always rises."],
            "visual_continuity": ["Warm red and gold"],
        },
        "authoring_provenance": {name: "guided" for name in provenance},
    }
    node = canvas.add("text", content=document)
    with canvas.runtime.database.engine.begin() as connection:
        connection.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == node)
            .values(creative_role="world_setting", status="ready")
        )
    return node


def test_a_creative_direction_reaches_every_kind_of_work(canvas):
    world = {"node_id": _world(canvas)}
    ids = _ids(
        _plan(
            canvas,
            item("script", "script", world, prompt="Write one shot."),
            item("note", "note", world, prompt="Describe the light."),
            item("product", "product_main", world),
            _keyframe(1, world),
            clip(1, 1, world),
            item("music", "music", world, seconds=1),
            item("voice", "voice", world, seconds=1),
        )
    )
    _run(canvas, *ids.values())
    briefs = {task["node_id"]: task["brief"] for task in canvas.tasks()}
    assert briefs.keys() == set(ids.values())
    for key in ("script", "product", "music"):
        assert "Steam always rises." in briefs[ids[key]]["world_setting"], key
    for key in ("note", "frame1", "clip1", "voice"):
        (source,) = briefs[ids[key]]["inputs"]
        assert source["text"] == "Warm red light on hot noodles.", key


def _connect(canvas, source, target, role):
    return ok(
        canvas.client.post(
            f"{canvas.url}/bindings",
            headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
            json={
                "source": {"kind": "node_output", "source_node_id": source},
                "input_role": role,
                "target_node_id": target,
                "label": "Made by the user",
            },
        )
    )["binding"]


def test_the_users_own_edges_stay_and_follow_the_planned_work(canvas, tmp_path):
    upload = canvas.add("image")
    _run(canvas, upload)
    _submit(canvas, _claim(canvas, upload), make(tmp_path / "upload.png", 1))
    product = item("product", "product_main")
    node = _ids(_plan(canvas, product))["product"]
    edges = {
        _connect(canvas, upload, node, "image_reference")["binding_id"],
        _connect(canvas, _world(canvas), node, "text_context")["binding_id"],
    }
    only_the_bowl = {"node_id": upload, "instruction": "Only the bowl, no screenshot."}
    product["inputs"] = [only_the_bowl]
    briefs = []
    for work in (product, {**product, "purpose": "keyframe", "shot": {"number": 1, "seconds": 1}}):
        _plan(canvas, work)
        _run(canvas, node)
        (task,) = canvas.tasks()
        briefs.append(task["brief"])
        ok(canvas.client.post(f"{canvas.path(task)}/cancel"))
    assert {edge["binding_id"] for edge in _get(canvas)["bindings"]} == edges
    for brief in briefs:
        images = [row for row in brief["inputs"] if row["media_type"] == "image"]
        assert [row["instruction"] for row in images] == [only_the_bowl["instruction"]]
    # A product gets the direction prepared for products, a keyframe the text itself.
    assert briefs[0]["world_setting"] and not briefs[1]["world_setting"]
    texts = [[row["text"] for row in brief["inputs"] if row["text"]] for brief in briefs]
    assert texts == [[], ["Warm red light on hot noodles."]]


def test_a_failed_script_is_ready_once_its_text_is_planned(canvas):
    script = item("script", "script", prompt="Write one shot.")
    node = _ids(_plan(canvas, script))["script"]
    _run(canvas, node)
    claim = _claim(canvas, node)
    failure = {"outcome": "failed", "problem": "tool_error", "message": "No answer."}
    path = f"{canvas.path(claim['task'])}/fail"
    ok(
        canvas.client.post(
            path, json={"session_id": SESSION, "claim_id": claim["claim_id"], **failure}
        )
    )
    assert _get(canvas, f"/nodes/{node}")["status"] == "failed"
    _plan(canvas, {**script, "text": "Shot 1: a bottle."})
    saved = _get(canvas, f"/nodes/{node}")
    assert (saved["status"], saved["error"]) == ("ready", None)


def test_real_assignments_track_only_the_replaced_keyframe_and_clip(canvas, tmp_path):
    ids = _ids(
        _plan(
            canvas,
            item("script", "script", text="Two bottles in a row."),
            _keyframe(1),
            _keyframe(2),
            clip(1, 1, "frame1"),
            clip(2, 1, "frame2"),
            item("music", "music", seconds=2),
            item("film", "film", "clip1", "clip2", "music"),
            target_seconds=2,
            aspect_ratio="16:9",
        )
    )
    _run(canvas, *(ids[key] for key in ("frame1", "frame2", "clip1", "clip2", "music")))
    frames = {}
    clips = {}
    for n in (1, 2):
        claim = _claim(canvas, ids[f"frame{n}"])
        assert claim["task"]["brief"]["inputs"][0]["text"] == "Two bottles in a row."
        frames[n] = _submit(canvas, claim, make(tmp_path / f"{n}.png", n))
        claim = _claim(canvas, ids[f"clip{n}"])
        assert claim["task"]["brief"]["inputs"][0]["version_id"] == frames[n]["version_id"]
        clips[n] = _submit(canvas, claim, make(tmp_path / f"{n}.mp4", n, seconds=1))
    music = _claim(canvas, ids["music"])
    assert music["task"]["brief"]["output"]["duration_seconds"] == 2
    _submit(canvas, music, make(tmp_path / "music.wav", seconds=2))
    assert canvas.tasks() == []
    brief = _get(canvas, "/codex/brief")
    assert brief["plan"] == {"exists": True, "shot_count": 2, "planned_seconds": 2, "item_count": 7}
    assert all(n["has_result"] for n in brief["nodes"] if n["item_key"] != "film")
    (version,) = _versions(canvas, ids["clip2"])
    assert version["version_id"] == clips[2]["version_id"]
    assert version["execution"] == clips[2]["execution"]
    assert version["execution"]["agent"]["label"] == AGENT["label"]
    assert version["execution"]["tool"] == "Offline generator"
    assert version["execution"]["model"] == "offline fixture"
    assert version["review_note"] == "Checked the numbered shot."
    assert version["inputs"] == [
        {
            "title": "frame2",
            "asset_id": frames[2]["asset_id"],
            "version_id": frames[2]["version_id"],
        }
    ]
    assert _get(canvas, "/film")["state"] == "incomplete"
    assembly = ok(canvas.client.post(canvas.url + "/film/assemble", json={}))
    assert assembly["film"]["state"] == "ready_to_export"
    first = _export(canvas, ids["film"])

    _run(canvas, ids["frame2"])
    new_frame = _submit(
        canvas, _claim(canvas, ids["frame2"]), make(tmp_path / "redo.png", 2, variant=1)
    )
    stale = _get(canvas, "/film")
    assert stale["state"] == "preview"
    (problem,) = stale["problems"]
    assert problem["code"] == "clip_outdated" and problem["severity"] == "blocking"
    assert problem["shot_number"] == 2
    # The old clip still plays, so its slot does not become empty.
    assert stale["missing_shot_numbers"] == []
    assert not ok(canvas.client.post(canvas.url + "/film/assemble", json={}))["changed"]
    assert stale["shots"][0] == first["shots"][0]
    _run(canvas, ids["clip2"])
    claim = _claim(canvas, ids["clip2"])
    assert claim["task"]["brief"]["inputs"][0]["version_id"] == new_frame["version_id"]
    redo = _submit(canvas, claim, make(tmp_path / "redo.mp4", 2, seconds=1, variant=1))
    refreshed = _get(canvas, "/film")
    assert [p["code"] for p in refreshed["problems"]] == ["export_outdated"]
    assert refreshed["shots"][1]["clip_version_id"] == redo["version_id"]
    assert refreshed["shots"][1]["timeline_start_seconds"] == 1
    assert not ok(canvas.client.post(canvas.url + "/film/assemble", json={}))["changed"]
    _export(canvas, ids["film"])

    restored = ok(
        canvas.client.post(
            f"{canvas.url}/nodes/{ids['frame2']}/versions/{frames[2]['version_id']}/restore",
            json={"expected_current_version_id": new_frame["version_id"]},
        )
    )["versions"]["versions"][0]
    assert restored["restored_from_version_id"] == frames[2]["version_id"]
    _run(canvas, ids["clip2"])
    claim = _claim(canvas, ids["clip2"])
    source = claim["task"]["brief"]["inputs"][0]
    assert source["version_id"] == restored["version_id"]
    assert canvas.client.get(source["content_url"]).content == (tmp_path / "2.png").read_bytes()
    _submit(canvas, claim, tmp_path / "2.mp4")
    _run(canvas, ids["frame2"])
    late = _claim(canvas, ids["frame2"])
    history = ok(
        canvas.client.post(
            f"{canvas.url}/nodes/{ids['frame2']}/versions/{new_frame['version_id']}/restore",
            json={"expected_current_version_id": restored["version_id"]},
        )
    )["versions"]["versions"]
    refused(canvas.submit(late, (tmp_path / "1.png").read_bytes()), "node_version_changed")
    assert _versions(canvas, ids["frame2"]) == history
    assert (
        _get(canvas, f"/nodes/{ids['frame2']}")["output_asset_version_id"]
        == history[0]["version_id"]
    )
    assert _get(canvas, "/outside-calls")["sent_count"] == 0


def test_own_files_belong_to_the_user_and_the_same_picture_is_not_outdated(canvas, tmp_path):
    own = {"execution": {"agent": AGENT, "method": "user_file"}}
    script = canvas.add("script")
    _run(canvas, script)
    _submit(canvas, _claim(canvas, script), text="The words of the user.", **own)
    assert [v["origin"] for v in _versions(canvas, script)] == ["user_upload"]
    ids = _ids(
        _plan(
            canvas,
            _keyframe(1, {"node_id": script}),
            _keyframe(2, {"node_id": script}),
            clip(1, 1, "frame1"),
            clip(2, 1, "frame2"),
            item("film", "film", "clip1", "clip2"),
        )
    )
    _run(canvas, *(ids[key] for key in ("frame1", "frame2", "clip1", "clip2")))
    frames = {}
    for n in (1, 2):
        claim = _claim(canvas, ids[f"frame{n}"])
        assert claim["task"]["brief"]["inputs"][0]["origin"] == "user_upload"
        frames[n] = _submit(canvas, claim, make(tmp_path / f"{n}.png", n))
    # Codex passes on a video that the user made. It did not generate it.
    _submit(canvas, _claim(canvas, ids["clip1"]), make(tmp_path / "1.mp4", 1, seconds=1), **own)
    _submit(canvas, _claim(canvas, ids["clip2"]), make(tmp_path / "2.mp4", 2, seconds=1))

    (version,) = _versions(canvas, ids["clip1"])
    assert version["origin"] == "user_upload" and version["task_id"]
    assert version["execution"]["method"] == "user_file"
    assert version["provider"] is version["model_id"] is None
    assert _versions(canvas, ids["clip2"])[0]["origin"] == "codex"
    brief = _get(canvas, "/codex/brief")
    origins = {node["node_id"]: node["origin"] for node in brief["nodes"]}
    assert origins[script] == origins[ids["clip1"]] == "user_upload"
    assert origins[ids["clip2"]] == "codex"
    materials = {row["version_id"]: row["origin"] for row in brief["materials"]}
    assert materials[version["version_id"]] == "user_upload"
    asset = next(a for a in _get(canvas)["assets"] if a["version_id"] == version["version_id"])
    assert asset["source_type"] == "upload" and asset["provider"] is None

    film = ok(canvas.client.post(canvas.url + "/film/assemble", json={}))["film"]
    assert [shot["clip_origin"] for shot in film["shots"]] == ["user_upload", "codex"]
    assert [shot["clip_method"] for shot in film["shots"]] == ["user_file", "native_tool"]
    _export(canvas, ids["film"])
    # New keyframes concern the generated clip, not the file of the user.
    new = {}
    for n in (1, 2):
        _run(canvas, ids[f"frame{n}"])
        picture = make(tmp_path / f"new{n}.png", n, variant=1)
        new[n] = _submit(canvas, _claim(canvas, ids[f"frame{n}"]), picture)
    problems = _get(canvas, "/film")["problems"]
    blocking = [(p["code"], p["shot_number"]) for p in problems if p["severity"] == "blocking"]
    assert blocking == [("clip_outdated", 2)]
    # Restoring gives the same picture a new version. The clip was made from it.
    back = f"{canvas.url}/nodes/{ids['frame2']}/versions/{frames[2]['version_id']}/restore"
    ok(canvas.client.post(back, json={"expected_current_version_id": new[2]["version_id"]}))
    assert _get(canvas, "/film")["state"] == "final"

    copy = f"{canvas.url}/nodes/{ids['clip1']}/versions/{version['version_id']}/restore"
    _run(canvas, ids["clip1"])
    redo = _submit(canvas, _claim(canvas, ids["clip1"]), make(tmp_path / "redo.mp4", 1, seconds=1))
    ok(canvas.client.post(copy, json={"expected_current_version_id": redo["version_id"]}))
    history = _versions(canvas, ids["clip1"])
    assert [v["origin"] for v in history] == ["user_upload", "codex", "user_upload"]


def test_edited_plan_refreshes_waiting_assignment_but_keeps_claim_frozen(canvas, tmp_path):
    def shot(prompt, length):
        return dict(clip(1, length), prompt=prompt)

    node = _ids(_plan(canvas, shot("First", 1)))["clip1"]
    _run(canvas, node)
    (waiting,) = canvas.tasks()
    assert waiting["brief"]["output"]["duration_seconds"] == 1
    _plan(canvas, shot("Changed before claim", 2))
    claimed = canvas.claim(waiting)
    brief = claimed["task"]["brief"]
    assert brief["request"] == "Changed before claim"
    assert brief["output"]["duration_seconds"] == brief["shot"]["seconds"] == 2
    _plan(canvas, shot("Changed after claim", 3))
    assert canvas.client.get(canvas.path(waiting)).json()["brief"] == brief
    _submit(canvas, claimed, make(tmp_path / "frozen.mp4", seconds=2))
    (old,) = _versions(canvas, node)
    assert old["prompt"] == brief["request"]
    assert old["media"]["duration_seconds"] == pytest.approx(2)
    _run(canvas, node)
    next_claim = _claim(canvas, node)
    next_brief = next_claim["task"]["brief"]
    assert next_brief["request"] == "Changed after claim"
    assert next_brief["output"]["duration_seconds"] == 3
    assert next_brief["previous_result"]["version_id"] == old["version_id"]
    _submit(canvas, next_claim, make(tmp_path / "new.mp4", seconds=3))
    assert [v["prompt"] for v in _versions(canvas, node)] == [
        "Changed after claim",
        "Changed before claim",
    ]


def test_script_replacement_reaches_claim_and_blocked_video_preserves_other_work(canvas, tmp_path):
    script = item("script", "script", text="Original copy.")
    ids = _ids(_plan(canvas, script, _keyframe(1), clip(1, 1, "frame1")))
    (original,) = _versions(canvas, ids["script"])
    replaced = _plan(canvas, dict(script, text="New closing line."), replace_finished=True)
    assert replaced["items"][0]["action"] == "updated"
    current, earlier = _versions(canvas, ids["script"])
    assert earlier["version_id"] == original["version_id"]
    assert earlier["text"] == "Original copy." and current["text"] == "New closing line."
    _run(canvas, ids["frame1"])
    claim = _claim(canvas, ids["frame1"])
    (source,) = claim["task"]["brief"]["inputs"]
    assert source["text"] == current["text"]
    assert source["version_id"] == current["version_id"]
    _submit(canvas, claim, make(tmp_path / "frame.png"))
    before = _get(canvas)
    ok(
        canvas.client.post(
            "/api/v2/codex/sessions",
            json=report(video={"state": "unavailable", "reason": "No video tool."}),
        )
    )
    _run(canvas, ids["clip1"])
    (task,) = canvas.tasks()
    rejected = canvas.client.post(
        canvas.path(task) + "/claim", json={"session_id": SESSION, "agent": AGENT}
    )
    assert rejected.status_code == 409
    assert rejected.json()["detail"]["code"] == "codex_ability_missing"
    film = _get(canvas, "/film")
    assert film["state"] == "incomplete" and film["missing_shot_numbers"] == [1]
    assert film["shots"][0]["clip_state"] == "blocked"
    after = _get(canvas)
    assert before["bindings"] == after["bindings"]
    for snapshot in (before, after):
        snapshot["nodes"] = [n for n in snapshot["nodes"] if n["node_id"] != ids["clip1"]]
    assert before["nodes"] == after["nodes"]
    assert before["assets"] == after["assets"]
    assert _get(canvas, "/outside-calls")["sent_count"] == 0


def _read_film(canvas):
    film = _get(canvas, "/film")
    assert _get(canvas, "/film") == film
    assert len(film["shots"]) == 6 and film["sound"]["music_ready"]
    return film


def test_partial_plan_keeps_six_finished_shots_and_their_timeline(canvas, tmp_path):
    shots = [clip(n, 1, "script") for n in range(1, 7)]
    sources = [shot["item_key"] for shot in shots] + ["music"]
    ids = _ids(
        _plan(
            canvas,
            item("script", "script", text="Six numbered bottles."),
            *shots,
            item("music", "music", seconds=6),
            item("film", "film", *sources),
            target_seconds=6,
        )
    )
    _run(canvas, *(ids[key] for key in sources))
    for n in range(1, 7):
        claim = _claim(canvas, ids[f"clip{n}"])
        _submit(canvas, claim, make(tmp_path / f"{n}.mp4", n, seconds=1))
    _submit(canvas, _claim(canvas, ids["music"]), make(tmp_path / "music.wav", seconds=6))
    assert _read_film(canvas)["state"] == "incomplete"
    assembled = ok(canvas.client.post(canvas.url + "/film/assemble", json={}))
    assert assembled["film"]["state"] == "ready_to_export"
    assert _read_film(canvas) == assembled["film"]
    before = _get(canvas)
    changed = dict(shots[2], prompt="A revised request for shot three.")
    kept = _plan(canvas, changed)
    assert kept["items"][0]["action"] == "kept_finished"
    assert _get(canvas) == before
    edited = _plan(canvas, changed, replace_finished=True)
    assert edited["items"] == [{"action": "updated", "item_key": "clip3", "node_id": ids["clip3"]}]
    after = _get(canvas)
    assert before["bindings"] == after["bindings"]
    assert before["assets"] == after["assets"]
    previous = {node["node_id"]: node for node in before["nodes"]}
    current = {node["node_id"]: node for node in after["nodes"]}
    old, new = previous.pop(ids["clip3"]), current.pop(ids["clip3"])
    assert previous == current
    assert new["generation_prompt"] == changed["prompt"]
    for key in ("output_asset_id", "output_asset_version_id"):
        assert old[key] == new[key] and new[key]
    again = _plan(canvas, changed)
    assert again["items"][0]["action"] == "unchanged"
    assert again["workflow_revision"] == edited["workflow_revision"]
    assert _get(canvas) == after
    same = ok(canvas.client.post(canvas.url + "/film/assemble", json={}))
    assert not same["changed"] and same["film"] == assembled["film"]
    assert _get(canvas, "/outside-calls")["sent_count"] == 0


def test_restored_mix_tracks_the_current_voice_file(canvas, tmp_path):
    ids = _ids(
        _plan(
            canvas,
            clip(1, 1),
            item("music", "music", seconds=1),
            item("voice", "voice", seconds=1),
            item("film", "film", "clip1", "music", "voice"),
        )
    )

    def submit(node, path, **fields):
        _run(canvas, ids[node])
        return _submit(canvas, _claim(canvas, ids[node]), path, **fields)["version_id"]

    def restore(node, source, current):
        result = ok(
            canvas.client.post(
                f"{canvas.url}/nodes/{ids[node]}/versions/{source}/restore",
                json={"expected_current_version_id": current},
            )
        )
        return result["versions"]["versions"][0]["version_id"]

    def voice_status():
        film = _get(canvas, "/film")
        issue = next((p for p in film["problems"] if p["code"] == "voice_missing"), None)
        return issue and issue["severity"], film["state"]

    submit("clip1", make(tmp_path / "video.mp4", seconds=1))
    music, voice, mix = (tmp_path / f"{key}.wav" for key in ("music", "voice", "mix"))
    for path, frequency in ((music, 220), (voice, 330)):
        tool("ffmpeg", "-f", "lavfi", "-i", f"sine=frequency={frequency}:duration=1", path)
    tool("ffmpeg", "-i", music, "-i", voice, "-filter_complex", "amix=inputs=2", mix)
    old = submit("music", music)
    line = submit("voice", voice)
    ok(canvas.client.post(canvas.url + "/film/assemble", json={}))
    assert voice_status() == ("blocking", "incomplete")
    mixed = submit(
        "music",
        mix,
        contains_version_ids=[old, line],
        execution={"agent": AGENT, "method": "local_composition", "tool": "FFmpeg"},
    )
    assert _versions(canvas, ids["music"])[0]["contains_version_ids"] == [old, line]
    assert voice_status() == (None, "ready_to_export")
    restored = restore("music", old, mixed)
    assert voice_status() == ("blocking", "incomplete")
    restored_mix = restore("music", mixed, restored)
    assert _versions(canvas, ids["music"])[0]["contains_version_ids"] == [old, line]
    assert voice_status() == (None, "ready_to_export")
    twice = restore("music", restored, restored_mix)
    assert voice_status() == ("blocking", "incomplete")
    current_mix = restore("music", restored_mix, twice)
    newer = submit("voice", make(tmp_path / "new.wav", seconds=1))
    assert voice_status() == ("blocking", "incomplete")
    restore("voice", line, newer)
    assert voice_status() == (None, "ready_to_export")
    _export(canvas, ids["film"])
    restore("music", twice, current_mix)
    _export(canvas, ids["film"], expected_state="preview")
    assert voice_status() == ("blocking", "preview")


def test_muted_native_audio_respects_confirmed_requirements_and_shot_request(canvas, tmp_path):
    ids = _ids(_plan(canvas, clip(1, 1), item("film", "film", "clip1")))
    _run(canvas, ids["clip1"])
    claim = _claim(canvas, ids["clip1"])
    _submit(canvas, claim, make(tmp_path / "sound.mp4", seconds=1, audio=True))
    film = ok(canvas.client.post(canvas.url + "/film/assemble", json={}))["film"]
    assert film["sound"]["shots_with_sound"] == [1]
    editor = f"/nodes/{ids['film']}"
    manifest = _get(canvas, editor)["structured_content"]["manifest"]
    manifest["video_entries"][0]["volume"] = 0
    ok(
        canvas.client.patch(
            canvas.url + editor,
            json={"structured_content": {"manifest": manifest}},
            headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
        )
    )
    path = canvas.url + "/requirements"
    for mode in ("full", "bgm_only", "none"):
        control = {"control": "audio_mode", "value": mode, "source_text": mode}
        ok(
            canvas.client.patch(
                path,
                json={"controls_to_set": [control]},
                headers={
                    "If-Match": canvas.client.get(path).headers["etag"],
                    "Idempotency-Key": uuid4().hex,
                },
            )
        )
        film = _get(canvas, "/film")
        assert film["sound"]["silent"]
        assert film["state"] == ("ready_to_export" if mode == "none" else "incomplete")
        (warning,) = [p for p in film["problems"] if p["code"] == "sound_missing"]
        assert warning["severity"] == ("notice" if mode == "none" else "blocking")

    _plan(canvas, clip(1, 1, audio=True), replace_finished=True)
    film = _get(canvas, "/film")
    assert film["state"] == "incomplete"
    assert any(
        p["code"] == "sound_missing" and p["severity"] == "blocking" and p["shot_number"] == 1
        for p in film["problems"]
    )


def test_automatic_editor_tracks_a_real_redo_beyond_twenty_bindings(canvas, tmp_path):
    shots = [clip(n, 1) for n in range(1, 23)]
    ids = _ids(_plan(canvas, *shots, target_seconds=22, aspect_ratio="16:9"))
    _plan(canvas, dict(shots[-1], title="Last bottle"))
    _run(canvas, *ids.values())
    media = make(tmp_path / "take.mp4", seconds=1)
    results = {
        task["node_id"]: _submit(canvas, canvas.claim(task), media) for task in canvas.tasks()
    }
    assert len(results) == 22
    film = ok(canvas.client.post(canvas.url + "/film/assemble", json={}))["film"]
    assert film["state"] == "ready_to_export"
    assert film["target_seconds"] == film["timeline_seconds"] == len(film["shots"]) == 22
    brief = _get(canvas, "/codex/brief")
    assert brief["target_seconds"] == 22 and brief["aspect_ratio"] == "16:9"
    editor = f"/nodes/{film['editing_node_id']}"
    content = _get(canvas, editor)["structured_content"]
    entries = content["manifest"]["video_entries"]
    assert len(entries) == 22 and len(_get(canvas)["bindings"]) == 20
    last = ids["clip22"]
    assert entries[-1]["asset_id"] == results[last]["asset_id"]
    _run(canvas, last)
    revised = _submit(canvas, _claim(canvas, last), make(tmp_path / "new.mp4", 2, seconds=1))
    assert revised["asset_id"] == entries[-1]["asset_id"]
    assert revised["version_id"] != results[last]["version_id"]
    after = _get(canvas, "/film")
    assert after["state"] == "ready_to_export"
    assert after["shots"][-1]["clip_version_id"] == revised["version_id"]
    assert after["shots"][-1]["timeline_start_seconds"] == 21
    current = _get(canvas, editor)["structured_content"]
    assert current["manifest"] == content["manifest"]
    assert current["preview"]["clips"][-1]["asset_id"] == revised["asset_id"]
    assert not ok(canvas.client.post(canvas.url + "/film/assemble", json={}))["changed"]
