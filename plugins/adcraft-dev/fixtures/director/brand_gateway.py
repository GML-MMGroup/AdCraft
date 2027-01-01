"""Only the structured model is scripted. FastAPI persists and publishes the real Brand cards."""

from contextlib import redirect_stdout
from itertools import count
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

import gateway
from app.api.v2.endpoints import brand_mode
from app.persistence.errors import V2PersistenceError
from app.schemas.brand_treatment_detail import TREATMENT_SECTION_KEYS
from app.services.v2_structured_generation_runtime import StructuredGenerationRuntime


attempts = count()


def scripted(self, spec):
    payload, stage = spec.input_payload, spec.stage_name
    if stage == "brand_slot_form":
        if next(attempts) == 0:
            raise V2PersistenceError("structured_generation_unavailable", "Brand model unavailable.")
        out = {"form_cards": [
            dict(card_id=f"c{i}", stage=payload["stage"], stage_revision=1, target_slot_id=slot["slot_id"],
                 question=slot["question"], options=[dict(option_id=f"v{x}", label=f"Choice {x}") for x in range(3)])
            for i, slot in enumerate(payload["slots"])
        ]}
    elif stage == "brand_form_answer_intent":
        out = {"form_answer_intents": [
            dict(question_id=answer["question_id"], intent="answer") for answer in payload["answers"]
        ]}
    elif stage == "brand_skill_recommendation":
        out = {key: [dict(skill_id=m["skill_id"], version=m["version"], reason="Test selection")
                     for m in payload[key][:n]]
               for key, n in (("creative_methods", 1), ("audiovisual_styles", 3))}
    elif stage == "brand_hypothesis":
        workflow = spec.trace_metadata["workflow_id"]
        out = dict(candidates=[
            dict(candidate_id=f"{workflow}-story{i}", label=f"Story {i}", hypothesis=f"A story about coffee {i}.")
            for i in range(3)
        ])
    elif stage == "brand_full_script":
        quote = "15 seconds. Iced coffee in closeup. No actors or locations, no music."
        source = dict(step_key="story", section_key="screenplay", quote=quote)
        out = dict(
            title="Coffee day", screenplay=quote,
            timing=dict(total_duration_seconds=15, source_quote="15 seconds"),
            production_requirements=dict(objects=[], character_count=0, character_sources=[source],
                                         scene_presence="exclude", scene_sources=[source]),
            music_requirement=dict(presence="exclude", source_quote="no music"),
        )
    elif stage == "brand_treatment_step":
        step = payload["substep"]
        options = [dict(option_id=f"{step}{i}", label=f"{step.title()} plan {i}", why=f"Coffee with ice {i}.")
                   for i in range(3)]
        if payload["authoring_mode"] == "detail":
            detail = dict(sections=[dict(key=key, title=key.replace("_", " "), text="Iced coffee without music")
                                   for key in dict(TREATMENT_SECTION_KEYS)[step]])
            if step == "character":
                detail["production_requirements"] = {}
            if step == "scene":
                detail["production_requirements"] = {"objects": []}
            if step == "sound":
                detail["music_requirement"] = dict(presence="exclude", source_quote="without music")
            options = [dict(options[0], detail=detail)]
        out = dict(step=dict(step_key=step, question=f"Choose a {step} plan.", options=options))
    else:
        raise ValueError(stage)
    return SimpleNamespace(output=spec.output_model.model_validate(out))


create_api = gateway.create_product_api


def client(settings):
    app = create_api(settings)
    brand_mode.get_settings = lambda: settings
    return app


output = sys.stdout
with TemporaryDirectory() as root, redirect_stdout(sys.stderr), \
     patch.object(StructuredGenerationRuntime, "run", scripted), patch.object(gateway, "create_product_api", client):
    gateway.serve(Path(root), output)
