"""The accepted plan must fit the run snapshot and frozen assignment."""

import pytest

from codex_projects_helpers import apply_plan
from test_codex_acceptance import item
from test_codex_projects_brief import _upload
from test_codex_projects_plan import _post
from test_codex_tasks_helpers import canvas as canvas
from test_codex_tasks_results import _picture, _submit


@pytest.mark.parametrize("length", [8192, 8193, 20_000])
def test_planned_prompt_survives_admission_and_claim(canvas, length):
    prompt = "灯" * (length - 1) + "光"
    nodes = apply_plan(canvas.client, canvas.workflow_id, [item("art", "picture", prompt=prompt)])
    run = canvas.run(nodes["art"])
    (task,) = canvas.tasks()
    (member,) = canvas.runtime.runtime_repository.list_members(run["execution_id"])
    assert member.run_intent_snapshot.generation_prompt == prompt
    assert task["brief"]["request"] == prompt
    brief = canvas.claim(task)["task"]["brief"]
    assert brief["request"] == prompt and prompt in brief["full_prompt"]


def test_long_replanned_prompt_reaches_first_claim(canvas):
    nodes = apply_plan(canvas.client, canvas.workflow_id, [item("note", "note")])
    canvas.run(nodes["note"])
    (task,) = canvas.tasks()
    prompt = "A" * 20_000
    apply_plan(canvas.client, canvas.workflow_id, [item("note", "note", prompt=prompt)])
    refreshed = canvas.claim(task)["task"]
    assert refreshed["input_version"] != task["input_version"]
    assert refreshed["brief"]["request"] == refreshed["brief"]["full_prompt"] == prompt


def test_adopting_a_node_keeps_its_full_editable_prompt(canvas):
    prompt = "A" * 32_768
    node = canvas.add("image", prompt=prompt)
    apply_plan(
        canvas.client,
        canvas.workflow_id,
        [item("art", "picture", use_node_id=node, prompt=None)],
    )
    canvas.run(node)
    (task,) = canvas.tasks()
    assert canvas.claim(task)["task"]["brief"]["request"] == prompt


def test_full_length_prompts_reach_the_video_and_role_compilers(canvas):
    prompt = "A" * 19_999 + "Z"
    nodes = apply_plan(
        canvas.client,
        canvas.workflow_id,
        [
            item("clip", "clip", prompt=prompt, shot={"number": 1, "seconds": 1}),
            item("product", "product_main", prompt=prompt),
            item("music", "music", prompt=prompt),
        ],
    )
    canvas.run(*nodes.values())
    tasks = canvas.tasks()
    assert {task["node_id"] for task in tasks} == set(nodes.values())
    for task in tasks:
        brief = canvas.claim(task)["task"]["brief"]
        assert brief["request"] == prompt and prompt in brief["full_prompt"]


def test_plan_limits_survive_assignment(canvas):
    script = "A" * 60_000
    title = "B" * 200
    instruction = "C" * 400
    source = "s" * 60
    notes = [item(f"note{i}", "note", text="Detail") for i in range(19)]
    nodes = apply_plan(
        canvas.client,
        canvas.workflow_id,
        [
            item(source, "script", text=script, title=title),
            *notes,
            item(
                "picture",
                "picture",
                {"item_key": source, "instruction": instruction},
                *(note["item_key"] for note in notes),
            ),
            item(
                "clip",
                "clip",
                title=title,
                shot={"number": 60, "seconds": 60},
                aspect_ratio="9999:9998",
                needs_audio=True,
            ),
            item("music", "music", seconds=600),
        ],
        target_seconds=600,
    )
    canvas.run(nodes["picture"], nodes["clip"], nodes["music"])
    briefs = {task["node_id"]: canvas.claim(task)["task"]["brief"] for task in canvas.tasks()}
    inputs = briefs[nodes["picture"]]["inputs"]
    assert len(inputs) == 20
    assert inputs[0]["text"] == script and inputs[0]["title"] == title
    assert inputs[0]["instruction"] == instruction
    clip = briefs[nodes["clip"]]
    assert clip["shot"]["number"] == 60 and clip["output"]["duration_seconds"] == 60
    assert clip["output"]["aspect_ratio"] == "9999:9998" and clip["output"]["needs_audio"]
    assert briefs[nodes["music"]]["output"]["duration_seconds"] == 600


def test_long_chinese_product_references_fit_the_compiled_assignment(canvas):
    products = [item(f"p{i}", "product_main", prompt=f"{i}" + "灯" * 2047) for i in range(10)]
    picture = item("art", "picture", *(p["item_key"] for p in products))
    nodes = apply_plan(canvas.client, canvas.workflow_id, [*products, picture])
    canvas.run(*nodes.values())
    png = _picture(canvas)
    for task in canvas.tasks():
        _submit(canvas, canvas.claim(task), png)
    (task,) = canvas.tasks()
    assert task["node_id"] == nodes["art"]
    brief = canvas.claim(task)["task"]["brief"]
    assert len(brief["inputs"]) == len(products)
    assert all(product["prompt"] in brief["full_prompt"] for product in products)


def test_large_storyboard_references_preserve_the_request_and_inputs(canvas):
    _, asset = _upload(canvas.client, canvas.workflow_id, canvas.settings)
    inputs = []
    for board in range(3):
        source = _post(
            canvas.client,
            canvas.url,
            "nodes",
            title=f"Board {board}",
            node_type="image",
            creative_role="storyboard_sequence",
            source_asset_id=asset["asset_id"],
            position={"x": 0, "y": 0},
            structured_content={
                "sequence_summary": "A walk.",
                "narrative_goal": "Follow the walker.",
                "style": {"style_prompt": "Bright", "source": "user"},
                "panels": [
                    {
                        "panel_index": panel,
                        "beat": f"{board}{panel}" + "a" * 2046,
                        "composition": "Wide",
                        "camera": "Still",
                        "subject_action": f"{board}{panel}" + "b" * 2046,
                        "continuity_from_previous": f"{board}{panel}" + "c" * 2046,
                    }
                    for panel in range(1, 10)
                ],
            },
        )["node"]
        inputs.append({"node_id": source["node_id"]})
    prompt = "A" * 19_999 + "Z"
    nodes = apply_plan(
        canvas.client,
        canvas.workflow_id,
        [
            item("art", "picture", *inputs, prompt=prompt),
            item("clip", "clip", *inputs, prompt=prompt, shot={"number": 1, "seconds": 1}),
        ],
    )
    canvas.run(*nodes.values())
    tasks = canvas.tasks()
    assert {task["node_id"] for task in tasks} == set(nodes.values())
    for task in tasks:
        brief = canvas.claim(task)["task"]["brief"]
        assert brief["request"] == prompt and prompt in brief["full_prompt"]
        assert [ref["source_node_id"] for ref in brief["inputs"]] == [i["node_id"] for i in inputs]
