"""A1–A6 exercise AdCraft with scripted FFmpeg fixtures. No Codex generation is tested."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass
from fractions import Fraction
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
from threading import Barrier
from time import monotonic, sleep
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

pytestmark = [pytest.mark.integration, pytest.mark.media, pytest.mark.slow]

ROOT = Path(__file__).resolve().parents[3]
API = "/api/v2"
SHOTS = (4, 4, 5, 6, 6, 5)
COLOURS = ("de4040", "32b56e", "3876e4", "f1c52a", "b342cc", "26c8ce")
MIME = {"png": "image/png", "mp4": "video/mp4", "wav": "audio/wav"}
MAKER = "Acceptance fixture made with FFmpeg"
NO_VIDEO = "This scripted session has no video tool."


def tool(program: str, *args) -> bytes:
    binary = os.getenv(f"{program.upper()}_PATH") or program
    env = {key: os.environ[key] for key in ("PATH", "SYSTEMROOT") if key in os.environ}
    result = subprocess.run(
        [binary, "-v", "error", *args], capture_output=True, timeout=25, env=env
    )
    assert result.returncode == 0 and not result.stderr, result.stderr.decode(errors="replace")
    return result.stdout


def scene(number, seconds, fps, bad, variant):
    # Seven-segment digits work without a system font. The top band stays solid for sampling.
    colour = "0x" + COLOURS[number - 1]
    width = 180 if bad == "ratio" else 320
    source = f"color=c={colour}:s={width + 120}x180:r={fps}:d={seconds}"
    if bad != "flat":
        x = (width + 120) // 2
        source += (
            f",drawbox={x - 14}:22:28:28:white:fill,drawbox={x - 34}:46:68:114:white:fill"
            f",drawbox={x - 30}:68:60:58:0x203040:fill,drawbox={x - 30}:134:60:12:{colour}:fill"
        )
        segments = [
            (0, 0, 20, 4),
            (16, 0, 4, 20),
            (16, 20, 4, 20),
            (0, 36, 20, 4),
            (0, 20, 4, 20),
            (0, 0, 4, 20),
            (0, 18, 20, 4),
        ]
        for letter in ("bc", "abdeg", "abcdg", "bcfg", "acdfg", "acdefg")[number - 1]:
            left, top, w, h = segments[ord(letter) - ord("a")]
            source += f",drawbox={x - 10 + left}:{78 + top}:{w}:{h}:white:fill"
    offset = "60" if bad == "still" else f"60+54*sin(3*t+{variant})"
    return source + f",crop={width}:180:{offset}:0"


def make(
    path: Path, number=1, seconds=5, *, fps=24, audio=False, variant=0, panels=1, bad=None
) -> Path:
    if bad == "text":
        path.write_text("Text disguised as PNG", encoding="utf-8")
        return path
    if bad == "short":
        seconds /= 2
    args = ["-y", "-xerror"]
    if path.suffix != ".wav":
        for panel in range(number, number + panels):
            args += ["-f", "lavfi", "-i", scene(panel, seconds, fps, bad, variant)]
        if panels == 3:
            args += ["-filter_complex", "hstack=inputs=3"]
    if path.suffix == ".wav" or audio:
        wave = "0" if bad == "silent" else "(sin(440*PI*t)+sin(660*PI*t))*(0.06+0.04*cos(4*PI*t))"
        args += ["-f", "lavfi", "-i", f"aevalsrc={wave}:s=24000:d={seconds}"]
    if path.suffix == ".png":
        args += ["-frames:v", "1", "-update", "1"]
    elif path.suffix == ".mp4":
        args += [
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
        ]
    tool("ffmpeg", *args, "-threads", "1", path)
    if bad == "truncated":
        path.write_bytes(path.read_bytes()[: path.stat().st_size // 2])
    return path


def check_film(path: Path, lengths, *, first_shot=1, sound=True, expected_fps=None):
    info = json.loads(
        tool("ffprobe", "-count_frames", "-show_format", "-show_streams", "-of", "json", path)
    )
    (video,) = [s for s in info["streams"] if s["codec_type"] == "video"]
    fps = Fraction(video["avg_frame_rate"])
    assert fps > 0 and (expected_fps is None or float(fps) == pytest.approx(expected_fps))
    seconds = sum(lengths)
    for stream in (info["format"], video):
        assert float(stream["duration"]) == pytest.approx(seconds, abs=1 / float(fps))
    count = round(seconds * fps)
    assert int(video["nb_read_frames"]) == count
    frames = tool(
        "ffmpeg",
        "-xerror",
        "-i",
        path,
        "-an",
        "-vf",
        "scale=32:18:flags=area",
        "-fps_mode",
        "passthrough",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "-",
    )
    size = 32 * 18 * 3
    assert len(frames) == size * count
    start = 0
    for i, length in enumerate(lengths):
        first, last = round(start * fps), round((start + length) * fps) - 1
        expected = bytes.fromhex(COLOURS[first_shot + i - 1])
        for n in (first, (first + last) // 2, last):
            rgb = frames[n * size : n * size + 3]
            assert max(abs(a - b) for a, b in zip(rgb, expected)) < 30, (
                f"shot {i + 1}, frame {n}: {rgb.hex()}"
            )
        reds = [frames[n * size + (9 * 32 + 16) * 3] for n in range(first, last + 1)]
        assert max(reds) - min(reds) > 30, f"shot {i + 1} is frozen"
        start += length
    if sound:
        (audio,) = [s for s in info["streams"] if s["codec_type"] == "audio"]
        assert float(audio["duration"]) == pytest.approx(seconds, abs=1 / float(fps))
        samples = tool(
            "ffmpeg", "-xerror", "-i", path, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"
        )
        assert max(map(abs, memoryview(samples).cast("h"))) > 64, "silent audio"


def test_media_checks_reject_bad_fixtures(tmp_path):
    path = tmp_path / "test.mp4"
    check_film(make(path, seconds=1, fps=30, audio=True), [1], expected_fps=30)
    with pytest.raises(AssertionError, match="shot 1, frame"):
        check_film(make(path, 2, 1, audio=True), [1])
    for bad in ("short", "still", "flat", "silent", "truncated"):
        make(path, seconds=1, audio=True, bad=bad)
        with pytest.raises(AssertionError):
            check_film(path, [1])


def ok(response):
    assert response.is_success, (response.request.url, response.status_code, response.text)
    return response.json() if response.content else None


def refused(response, code, status=409):
    assert response.status_code == status, (response.request.url, response.text)
    detail = response.json()["detail"]
    assert detail["code"] == code and detail["message"].strip(), detail
    return detail["details"]


def index(rows, key):
    indexed = {row[key]: row for row in rows}
    assert len(indexed) == len(rows), f"duplicate {key}"
    return indexed


def content_url(row):
    return f"{API}/assets/{row['asset_id']}/content?v={row['version_id']}"


@dataclass
class Snapshot:
    nodes: dict
    assets: dict
    versions: dict
    bindings: dict
    current: dict

    def compare(self, old, *, published=(), changed=()):
        """Allow only the stated node transitions and one new immutable version per result."""
        assert self.nodes.keys() == old.nodes.keys()
        assert self.bindings == old.bindings
        touched = {self.nodes[node_id]["output_asset_id"] for node_id in published}
        assert self.current.keys() == old.current.keys() | touched
        for asset_id in old.current.keys() - touched:
            assert self.current[asset_id] == old.current[asset_id]
        new_versions = set()
        for node_id, node in self.nodes.items():
            history = self.versions[node_id]
            previous = old.versions[node_id]
            if node_id not in published:
                assert history == previous
                for field in ("output_asset_id", "output_asset_version_id"):
                    assert node[field] == old.nodes[node_id][field]
                if node_id not in changed:
                    assert node == old.nodes[node_id]
                continue
            assert node["status"] == "ready"
            assert history[1:] == [dict(row, is_current=False) for row in previous]
            current = history[0]
            version = current["version_id"]
            asset = self.assets[version]
            assert current["is_current"] and version == node["output_asset_version_id"]
            assert current["asset_id"] == node["output_asset_id"] == asset["asset_id"]
            assert asset["status"] == "ready"
            if node["node_type"] != "editing":
                assert current["origin"] == current["provider"] == asset["provider"] == "codex"
                assert current["model_id"] == asset["model_id"] == MAKER
                assert current["media"]["sha256"] == asset["checksum"]
            if previous:
                assert current["version_no"] == previous[0]["version_no"] + 1
                assert current["asset_id"] == previous[0]["asset_id"]
            new_versions.add(version)
        assert len(new_versions) == len(published)
        assert self.assets.keys() - old.assets.keys() == new_versions
        for version, asset in old.assets.items():
            assert self.assets[version] == asset


class Project:
    def __init__(self, stack, settings, app=None):
        self.stack = stack
        self.settings = settings
        self.open(app)
        setup = ok(
            self.client.post(
                API + "/projects",
                json={"name": "Acceptance"},
                headers={"Idempotency-Key": "acceptance"},
            )
        )
        self.project_id = setup["project_id"]
        self.workflow_id = setup["workflow_id"]
        self.path = f"{API}/workflows/{self.workflow_id}"

    def open(self, app=None):
        from app.main import create_app

        self.stack.close()
        self.client = self.stack.enter_context(TestClient(app or create_app(self.settings)))

    def reopen(self):
        self.open()
        project = ok(self.client.get(f"{API}/projects/{self.project_id}"))
        assert project["workflow_id"] == self.workflow_id
        assert self.get()["project_id"] == self.project_id

    def get(self, path=""):
        return ok(self.client.get(self.path + path))

    def post(self, path, body=None):
        return self.client.post(
            self.path + path, json=body, headers={"Idempotency-Key": uuid4().hex}
        )

    def executor(self, choice):
        path = self.path + "/agent-settings"
        return self.client.patch(
            path,
            json={"generation_executor": choice},
            headers={"If-Match": self.client.get(path).headers["etag"]},
        )

    def upload(self, path):
        asset = ok(
            self.client.post(
                self.path + "/assets/upload",
                headers={"Idempotency-Key": "upload"},
                files={"file": (path.name, path.read_bytes(), "image/png")},
                data={"metadata": json.dumps({"media_type": "image", "title": "Three panels"})},
            )
        )["asset"]
        assert asset["status"] == "ready"
        assert asset["checksum"] == sha256(path.read_bytes()).hexdigest()
        return asset

    def download(self, row, digest):
        url = content_url(row)
        if "content_url" in row:
            assert row["content_url"] == url
        response = self.client.get(url)
        assert response.status_code == 200
        assert sha256(response.content).hexdigest() == digest, "Download digest mismatch"
        return response.content

    def snapshot(self):
        canvas = self.get()
        nodes = index(canvas["nodes"], "node_id")
        current = index(canvas["assets"], "asset_id")
        assets = index(self.get("/assets")["assets"], "version_id")
        versions = {}
        for node_id, node in nodes.items():
            history = self.get(f"/nodes/{node_id}/versions")
            assert history["node_id"] == node_id and history["workflow_id"] == self.workflow_id
            versions[node_id] = history["versions"]
            index(versions[node_id], "version_id")
            if node["output_asset_id"]:
                asset = current[node["output_asset_id"]]
                assert node["output_asset_version_id"] == asset["version_id"]
                assert assets[asset["version_id"]]["asset_id"] == asset["asset_id"]
                assert assets[asset["version_id"]]["checksum"] == asset["checksum"]
        return Snapshot(nodes, assets, versions, index(canvas["bindings"], "binding_id"), current)

    def connect(self, video="available"):
        session = "cxs_" + uuid4().hex
        abilities = {
            name: {"state": "available", "tool": MAKER, "runs_in": "both"}
            for name in ("text", "image", "video", "audio", "file_return", "reference_input")
        }
        if video != "available":
            abilities["video"] = {"state": video, "reason": NO_VIDEO}
        report = ok(
            self.client.post(
                API + "/codex/sessions",
                json={
                    "session_id": session,
                    "abilities": abilities,
                    "label": "Scripted supervisor",
                },
            )
        )
        assert report["connected"] and report["session_id"] == session
        for name, ability in abilities.items():
            assert report["abilities"][name]["state"] == ability["state"]
        return session

    def plan(self, *items, seconds=None):
        plan = {
            "request_key": uuid4().hex,
            "target_seconds": seconds,
            "aspect_ratio": "16:9",
            "items": items,
        }
        result = ok(self.post("/codex/plan", plan))
        assert not result["replayed"] and all(row["action"] == "created" for row in result["items"])
        nodes = {row["item_key"]: row["node_id"] for row in result["items"]}
        assert set(nodes) == {item["item_key"] for item in items}
        assert len(set(nodes.values())) == len(items)
        assert not self.get("/codex/tasks?status=open")["tasks"]
        replay = ok(self.post("/codex/plan", plan))
        assert replay["replayed"] or all(row["action"] == "unchanged" for row in replay["items"])
        planned = self.get()["nodes"]
        assert set(index(planned, "node_id")) == set(nodes.values())
        assert not any(row["output_asset_id"] for row in planned)
        return nodes

    def run(self, *nodes):
        accepted = ok(
            self.client.post(
                self.path + "/runs",
                headers={
                    "Idempotency-Key": uuid4().hex,
                    "If-Match": self.client.get(self.path).headers["etag"],
                },
                json={"node_ids": nodes, "scope": "selected_nodes", "source_action": "node_run"},
            )
        )
        assert not accepted["skipped"]
        assert set(
            accepted["accepted_node_ids"]
            + accepted["joined_node_ids"]
            + accepted["waiting_node_ids"]
        ) == set(nodes), accepted
        return self.get("/codex/tasks?status=open")

    def claim(self, session, task):
        role = "storyboard" if task["kind"] == "text" else task["kind"]
        agent = {"role": role, "label": MAKER}
        return self.post(
            f"/codex/tasks/{task['task_id']}/claim", {"session_id": session, "agent": agent}
        )

    def take(self, session, task):
        assert task["status"] == "waiting" and task["claim"] is None
        assert task["brief"]
        claim = ok(self.claim(session, task))
        assigned = claim["task"]
        assert assigned["claim"]["session_id"] == session and assigned["status"] == "claimed"
        assert assigned["node_id"] == task["node_id"] and assigned["kind"] == task["kind"]
        brief = assigned["brief"]
        assert not brief["scope"]["outside_providers_allowed"]
        assert not brief["scope"]["extra_payment_allowed"]
        assert brief["output"]["media_type"] == task["kind"]
        for row in brief["inputs"]:
            if row["media_type"] != "text":
                assert row["version_id"] in brief["scope"]["allowed_version_ids"]
                self.download(row, row["sha256"])
        return claim

    def submit(self, claim, path, **overrides):
        task = claim["task"]
        data = path.read_bytes()
        body = {
            "claim_id": claim["claim_id"],
            "input_version": task["input_version"],
            "execution": {"agent": task["claim"]["agent"], "method": "native_tool", "tool": MAKER},
            "file_sha256": sha256(data).hexdigest(),
            "review_note": "Scripted acceptance fixture.",
            **overrides,
        }
        return self.client.post(
            self.path + f"/codex/tasks/{task['task_id']}/submit",
            data={"submission": json.dumps(body)},
            files={"file": (path.name, data, MIME[path.suffix[1:]])},
        )

    def invalid(self, claim, path):
        detail = refused(self.submit(claim, path), "codex_result_invalid", 422)
        assert detail["problems"]
        for problem in detail["problems"]:
            assert problem["code"] and {"expected", "actual"} <= problem.keys()
        task = self.get(f"/codex/tasks/{claim['task']['task_id']}")
        assert task["status"] == "claimed" and task["error"]["code"] == "codex_result_invalid"
        progress = ok(
            self.post(
                f"/codex/tasks/{task['task_id']}/progress",
                {"claim_id": claim["claim_id"], "stage": "checking"},
            )
        )
        assert progress["error"] is None

    def publish(self, claim, path):
        receipt = ok(self.submit(claim, path))
        assert not receipt["replayed"]
        self.check_receipt(receipt, claim, path)
        return receipt

    def check_receipt(self, receipt, claim, path):
        task = receipt["task"]
        assert task["task_id"] == claim["task"]["task_id"] and task["status"] == "succeeded"
        result = task["result"]
        assert result["execution"]["tool"] == MAKER
        assert result["execution"]["method"] == "native_tool"
        assert result["execution"]["agent"] == claim["task"]["claim"]["agent"]
        assert self.download(result, result["media"]["sha256"]) == path.read_bytes()
        assert result["media"]["size_bytes"] == path.stat().st_size
        node = self.get(f"/nodes/{task['node_id']}")
        assert node["output_asset_version_id"] == result["version_id"]
        assert node["output_asset_id"] == result["asset_id"]


@pytest.fixture
def isolated_settings(tmp_path_factory, monkeypatch):
    # Import the API only after disabling dotenv. Startup also has a separate credential store.
    tmp_path = tmp_path_factory.mktemp("ac")
    allowed = ("PATH", "SYSTEMROOT", "TEMP", "TMP", "FFMPEG_PATH", "FFPROBE_PATH")
    env = {key: os.environ[key] for key in allowed if key in os.environ}
    monkeypatch.setattr(
        os,
        "environ",
        dict(env, PYTHON_DOTENV_DISABLED="1", HOME=str(tmp_path), USERPROFILE=str(tmp_path)),
    )
    log = tmp_path / "outbound.jsonl"
    log.touch()
    recorder = runpy.run_path(str(ROOT / "plugins/adcraft-dev/acceptance/network.py"))
    recorder["install"](log, monkeypatch.setattr)
    from app.core.config import Settings

    monkeypatch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", tmp_path)
    monkeypatch.setattr("app.api.dependencies.PROJECT_ROOT", tmp_path)
    settings = Settings(
        media_data_dir=tmp_path / "data",
        agent_runtime_mode="real",
        media_mode="real",
        agent_runtime_base_url="http://127.0.0.1:0",
        llm_front_desk_model="",
        llm_team_model="",
        image_generation_model="",
        video_generation_model="",
        bgm_model="",
        agent_canvas_prompt_preparation_concurrency=1,
        ffmpeg_path=env.get("FFMPEG_PATH", "ffmpeg"),
        ffprobe_path=env.get("FFPROBE_PATH", "ffprobe"),
    )
    yield settings
    assert log.read_bytes() == b"", log.read_text(encoding="utf-8")


def test_existing_project_and_fixture_upload(isolated_settings, tmp_path):
    """Exercise the real installation and pinned media even before S1–S3 ship."""
    with ExitStack() as stack:
        p = Project(stack, isolated_settings)
        path = make(tmp_path / "three.png", panels=3)
        asset = p.upload(path)
        p.reopen()
        assert p.get("/agent-settings")["generation_executor"] == "provider"
        assert p.download(asset, asset["checksum"]) == path.read_bytes()
        assert ok(p.executor("codex"))["generation_executor"] == "codex"
        refused(p.executor("provider"), "provider_billing_confirmation_required")


def test_scripted_requests_and_tampered_download(isolated_settings, tmp_path):
    """Validate actual client payloads against the contract without a task server."""
    from fastapi import FastAPI, File, Form, Response
    from app.schemas import agent_canvas_codex as wire

    stub = FastAPI()
    example = ROOT / "plugins/adcraft-dev/fixtures/codex/claim.json"
    claim = json.loads(example.read_bytes())
    task = claim["task"]
    (source,) = task["brief"]["inputs"]
    reference = make(tmp_path / "source.png", panels=3).read_bytes()
    source.update(sha256=sha256(reference).hexdigest(), size_bytes=len(reference))
    workflow = f"{API}/workflows/{task['workflow_id']}"
    endpoint = f"{workflow}/codex/tasks/{task['task_id']}"

    @stub.post(API + "/projects")
    def create():
        return {"project_id": task["project_id"], "workflow_id": task["workflow_id"]}

    @stub.post(API + "/codex/sessions")
    def connect(body: dict):
        report = wire.CodexSessionReportV1.model_validate(body)
        task["claim"]["session_id"] = report.session_id
        return dict(body, connected=True)

    @stub.post(endpoint + "/claim")
    def take(body: dict):
        request = wire.CodexTaskClaimRequestV1.model_validate(body)
        assert request.session_id == task["claim"]["session_id"]
        task["claim"]["agent"] = request.agent.model_dump()
        return wire.CodexTaskClaimResultV1.model_validate(claim)

    @stub.get(source["content_url"].split("?")[0])
    def content(v: str):
        assert v == source["version_id"]
        return Response(reference, media_type="image/png")

    @stub.post(endpoint + "/submit")
    def submit(submission: str = Form(), file: bytes = File()):
        sent = wire.CodexTaskSubmissionV1.model_validate_json(submission)
        assert sent.input_version == task["input_version"] and sent.claim_id == claim["claim_id"]
        assert sent.file_sha256 == sha256(file).hexdigest()
        return {"checked": True}

    with ExitStack() as stack:
        p = Project(stack, isolated_settings, stub)
        session = p.connect(video="unavailable")
        waiting = dict(task, status="waiting", claim=None)
        assignment = p.take(session, waiting)
        assert ok(p.submit(assignment, make(tmp_path / "returned.png")))["checked"]
        reference += b"corruption"
        with pytest.raises(AssertionError, match="Download digest mismatch"):
            p.take(session, waiting)

    wire.CodexPlanRequestV1.model_validate(
        {
            "request_key": "acceptance",
            "items": [keyframe(), clip(1, 5, "key"), item("film", "film", "clip1")],
        }
    )


@pytest.fixture
def project(isolated_settings, request):
    from app.main import create_app

    app = create_app(isolated_settings)
    paths = app.openapi()["paths"]
    routes = {
        method.upper() + " " + re.sub(r"\{[^}]+\}", "{}", path.removeprefix(API))
        for path, methods in paths.items()
        if path.startswith(API + "/")
        for method in methods
    }
    common = {
        "POST /codex/sessions",
        "GET /workflows/{}/codex/brief",
        "POST /workflows/{}/codex/plan",
        "GET /workflows/{}/codex/tasks",
        "POST /workflows/{}/codex/tasks/{}/claim",
        "POST /workflows/{}/codex/tasks/{}/submit",
        "GET /workflows/{}/nodes/{}/versions",
        "GET /workflows/{}/outside-calls",
    }

    def start(*additional):
        nonlocal p
        missing = (common | set(additional)) - routes
        if missing:
            pytest.skip(
                f"{request.node.name} requires missing OpenAPI routes " + ", ".join(sorted(missing))
            )
        p = Project(stack, isolated_settings, app)
        assert p.get("/agent-settings")["generation_executor"] == "provider"
        assert ok(p.executor("codex"))["generation_executor"] == "codex"
        assert p.get("/codex/brief")["generation_executor"] == "codex"
        return p

    p = None
    with ExitStack() as stack:
        yield start
        if p is None:
            return
        record = p.get("/outside-calls")
        assert record["sent_under_codex_count"] == record["sent_count"] == 0
        assert all(row["decision"] != "sent" for row in record["calls"])


def item(key, purpose, *inputs, **fields):
    body = {
        "item_key": key,
        "purpose": purpose,
        "title": key,
        "inputs": [{"item_key": row} if isinstance(row, str) else row for row in inputs],
    }
    if purpose not in {"script", "film"}:
        body["prompt"] = "One numbered bottle." if purpose != "music" else "Instrumental track."
    if purpose in {"clip", "keyframe", "product_main", "picture"}:
        body["aspect_ratio"] = "16:9"
    return {**body, **fields}


def clip(number=1, seconds=5, *inputs, audio=False):
    return item(
        f"clip{number}",
        "clip",
        *inputs,
        shot={"number": number, "seconds": seconds},
        needs_audio=audio,
    )


def keyframe():
    return item("key", "keyframe", shot={"number": 1, "seconds": 5})


def trace(row, source):
    linked = [
        i
        for i in row["inputs"]
        if i["asset_id"] == source["asset_id"] and i["version_id"] == source["version_id"]
    ]
    assert linked
    if "scope" in row:
        expected = source["checksum"] if "checksum" in source else source["media"]["sha256"]
        assert all(i["sha256"] == expected for i in linked)


TASK = "GET /workflows/{}/codex/tasks/{}"
INVALID_FILE = (TASK, "POST /workflows/{}/codex/tasks/{}/progress")
FILM = ("GET /workflows/{}/film", "POST /workflows/{}/film/assemble")


def test_a1_existing_project_no_billing_and_cancel(project, tmp_path):
    p = project(
        "GET /workflows/{}/codex",
        "PUT /workflows/{}/nodes/{}/executor",
        "POST /workflows/{}/codex/tasks/{}/cancel",
    )
    existing = p.upload(make(tmp_path / "existing.png", 4))
    p.reopen()
    assert p.get("/codex/brief")["generation_executor"] == "codex"
    p.download(existing, existing["checksum"])
    session = p.connect()
    ids = p.plan(item("first", "picture"), item("second", "picture"))
    first, second = ids["first"], ids["second"]
    before = p.snapshot()
    refused(p.executor("provider"), "provider_billing_confirmation_required")
    refused(
        p.client.put(p.path + f"/nodes/{first}/executor", json={"executor": "provider"}),
        "provider_billing_confirmation_required",
    )
    state = p.get("/codex")
    assert state["generation_executor"] == "codex"
    assert index(state["nodes"], "node_id")[first]["executor"] == "codex"
    tasks = index(p.run(first, second)["tasks"], "node_id")
    live, late = p.take(session, tasks[first]), p.take(session, tasks[second])
    replay = ok(p.claim(session, tasks[first]))
    assert replay["replayed"] and replay["claim_id"] == live["claim_id"]
    cancelled = ok(p.post(f"/codex/tasks/{late['task']['task_id']}/cancel"))
    assert cancelled["status"] == "cancelled"
    frozen = p.snapshot()
    refused(p.submit(late, make(tmp_path / "late.png", 2)), "codex_task_closed")
    assert p.snapshot() == frozen
    p.publish(live, make(tmp_path / "live.png"))
    p.snapshot().compare(before, published=[first], changed=[second])


def test_a2_three_panel_reference_to_single_product(project, tmp_path):
    p = project(*INVALID_FILE)
    session = p.connect()
    source = p.upload(make(tmp_path / "screen.png", panels=3))
    material = index(p.get("/codex/brief")["materials"], "asset_id")[source["asset_id"]]
    assert material["version_id"] == source["version_id"]
    pin = {"asset_id": source["asset_id"], "version_id": source["version_id"]}
    node = p.plan(item("product", "product_main", pin, prompt="One bottle without panels."))[
        "product"
    ]
    before = p.snapshot()
    (task,) = p.run(node)["tasks"]
    claim = p.take(session, task)
    trace(claim["task"]["brief"], source)
    single = make(tmp_path / "single.png")
    refused(p.submit(claim, single, input_version="0" * 64), "codex_input_version_mismatch")
    for bad in ("text", "truncated", "flat", "ratio"):
        p.invalid(claim, make(tmp_path / f"{bad}.png", bad=bad))
    result = p.publish(claim, single)["task"]["result"]["media"]
    assert result["sha256"] != source["checksum"]
    assert (result["width"], result["height"]) == (320, 180)
    after = p.snapshot()
    after.compare(before, published=[node])
    trace(after.versions[node][0], source)


def test_a3_keyframe_to_playable_timeline_clip(project, tmp_path):
    p = project(*INVALID_FILE, *FILM)
    session = p.connect()
    ids = p.plan(
        keyframe(), clip(1, 5, "key", audio=True), item("film", "film", "clip1"), seconds=5
    )
    key, video = ids["key"], ids["clip1"]
    before = p.snapshot()
    run = p.run(key, video)
    assert index(run["queued"], "node_id")[video]["waiting_for_node_ids"] == [key]
    (image,) = run["tasks"]
    assert image["node_id"] == key
    receipt = p.publish(p.take(session, image), make(tmp_path / "frame.png"))
    assert video in receipt["released_node_ids"]
    (task,) = p.get("/codex/tasks?status=open")["tasks"]
    claim = p.take(session, task)
    assert claim["task"]["brief"]["output"]["needs_audio"]
    trace(claim["task"]["brief"], receipt["task"]["result"])
    for bad in ("truncated", "still", "flat", "short", "silent", "no_audio"):
        p.invalid(claim, make(tmp_path / f"{bad}.mp4", audio=bad != "no_audio", bad=bad))
    p.publish(claim, make(tmp_path / "clip.mp4", audio=True))
    ok(p.post("/film/assemble", {"editing_node_id": ids["film"]}))
    after = p.snapshot()
    after.compare(before, published=[key, video], changed=[ids["film"]])
    version = after.versions[video][0]
    trace(version, receipt["task"]["result"])
    report = p.get("/film?editing_node_id=" + ids["film"])
    timeline(after, report, ids, [5])
    assert report["shots"][0]["keyframe_version_id"] == receipt["task"]["result"]["version_id"]
    path = tmp_path / "delivered.mp4"
    path.write_bytes(p.download(version, version["media"]["sha256"]))
    check_film(path, [5], expected_fps=24)


def test_a4_missing_video_tool_keeps_storyboard_and_other_work(project, tmp_path):
    p = project(TASK)
    session = p.connect(video="unavailable")
    ids = p.plan(
        item("story", "script", text="Shot 1 (5s): the bottle moves into view."),
        keyframe(),
        clip(1, 5, "key"),
        item("other", "picture"),
        seconds=5,
    )
    key, video, other = ids["key"], ids["clip1"], ids["other"]
    planned = p.snapshot()
    (image,) = p.run(key)["tasks"]
    path = make(tmp_path / "frame.png")
    p.publish(p.take(session, image), path)
    before = p.snapshot()
    before.compare(planned, published=[key])
    assert "bottle" in json.dumps(before.nodes[ids["story"]]["structured_content"])
    tasks = index(p.run(video, other)["tasks"], "node_id")
    task_id = tasks[video]["task_id"]
    details = refused(p.claim(session, tasks[video]), "codex_ability_missing")
    assert details["task_id"] == task_id and details["ability"] == "video"
    assert details["reason"] == NO_VIDEO
    blocked = p.get(f"/codex/tasks/{task_id}")
    assert blocked["status"] == "blocked" and blocked["result"] is None
    assert blocked["error"]["code"] == "codex_ability_missing"
    assert NO_VIDEO in blocked["error"]["message"]
    p.publish(p.take(session, tasks[other]), make(tmp_path / "other.png", 2))
    after = p.snapshot()
    after.compare(before, published=[other], changed=[video])
    assert (
        after.nodes[video]["status"] in {"draft", "failed"}
        and not after.nodes[video]["output_asset_id"]
    )
    assert not index(p.get("/codex/brief")["nodes"], "node_id")[video]["has_result"]
    pending = p.get("/codex/tasks?status=open")
    assert not pending["tasks"] and not pending["queued"]
    deadline = monotonic() + 5
    while p.get("/runtime")["active_execution_id"]:
        assert monotonic() < deadline, "Blocked task kept the run active"
        sleep(0.1)
    assert (
        p.download(after.versions[key][0], sha256(path.read_bytes()).hexdigest())
        == path.read_bytes()
    )


def test_a5_redo_during_run_then_reconnect_and_submit_in_parallel(project, tmp_path):
    p = project(TASK, "DELETE /codex/sessions/{}")
    session = p.connect()
    ids = p.plan(clip(1, 4), clip(2, 4), clip(3, 5), seconds=13)
    first, second, third = [ids[f"clip{i}"] for i in range(1, 4)]
    initial = p.snapshot()
    tasks = index(p.run(first, second, third)["tasks"], "node_id")
    peer = p.connect()
    active = p.take(peer, tasks[second])["task"]
    p.publish(p.take(session, tasks[first]), make(tmp_path / "first.mp4", 1, 4))
    old_file = make(tmp_path / "old.mp4", 3)
    p.publish(p.take(session, tasks[third]), old_file)
    before = p.snapshot()
    before.compare(initial, published=[first, third], changed=[second])
    redo = index(p.run(third)["tasks"], "node_id")[third]
    assert redo["attempt_no"] > tasks[third]["attempt_no"]
    lost = p.take(session, redo)
    brief = lost["task"]["brief"]
    assert brief["scope"]["replaces_current_result"]
    assert brief["previous_result"]["version_id"] == before.versions[third][0]["version_id"]
    working = p.get(f"/codex/tasks/{active['task_id']}")
    assert working["status"] == "claimed" and working["revision"] == active["revision"]
    assert working["claim"]["session_id"] == peer
    assert p.client.delete(f"{API}/codex/sessions/{session}").status_code == 204
    waiting = index(p.get("/codex/tasks?status=open")["tasks"], "node_id")
    assert waiting[second]["status"] == "claimed" and waiting[third]["status"] == "waiting"
    fresh = p.take(p.connect(), waiting[third])
    assert fresh["claim_id"] != lost["claim_id"]
    assert fresh["task"]["input_version"] == lost["task"]["input_version"]
    checkpoint = p.snapshot()
    refused(p.submit(lost, make(tmp_path / "stale.mp4", 3, variant=1)), "codex_claim_lost")
    assert p.snapshot() == checkpoint

    new_file = make(tmp_path / "new.mp4", 3, variant=2)
    barrier = Barrier(2)

    def publish_once():
        barrier.wait(timeout=5)
        return ok(p.submit(fresh, new_file))

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(publish_once) for _ in range(2)]
        a, b = [future.result() for future in futures]
    assert sorted((a["replayed"], b["replayed"])) == [False, True]
    assert dict(a, replayed=True) == dict(b, replayed=True)
    assert p.get(f"/codex/tasks/{active['task_id']}") == working
    p.check_receipt(a, fresh, new_file)
    after = p.snapshot()
    after.compare(before, published=[third])
    current, previous = after.versions[third]
    assert current["media"]["sha256"] != previous["media"]["sha256"]
    for version in (current, previous):
        view = tmp_path / "view.mp4"
        view.write_bytes(p.download(version, version["media"]["sha256"]))
        check_film(view, [5], first_shot=3, sound=False)
    refused(p.submit(fresh, old_file), "codex_task_already_finished")
    assert p.snapshot() == after


def timeline(state, film, ids, lengths):
    editor = ids["film"]
    assert film["editing_node_id"] == editor and not film["missing_shot_numbers"]
    content = state.nodes[editor]["structured_content"]
    manifest, preview = content["manifest"], content["preview"]
    assert manifest["timeline_duration_seconds"] == sum(lengths)
    assert (
        film["target_seconds"]
        == film["planned_seconds"]
        == film["timeline_seconds"]
        == sum(lengths)
    )

    def source(entry, node):
        assert entry["enabled"]
        if entry["binding_id"]:
            binding = state.bindings[entry["binding_id"]]
            assert binding["enabled"] and binding["target_node_id"] == editor
            assert binding["source"]["source_node_id"] == node
        else:
            assert entry["asset_id"] == state.nodes[node]["output_asset_id"]
        return state.assets[state.nodes[node]["output_asset_version_id"]]

    entries = sorted(
        (entry for entry in manifest["video_entries"] if entry["enabled"]),
        key=lambda entry: entry["timeline_start_seconds"],
    )
    start = 0
    for i, (seconds, shot, entry, view) in enumerate(
        zip(lengths, film["shots"], entries, preview["clips"], strict=True), 1
    ):
        node = ids[f"clip{i}"]
        asset = source(entry, node)
        assert shot["number"] == i and shot["clip_node_id"] == node
        assert shot["clip_state"] == "ready" and shot["clip_version_id"] == asset["version_id"]
        assert shot["clip_origin"] == "codex" and shot["clip_method"] == "native_tool"
        assert view["availability"] == "available" and view["asset_id"] == asset["asset_id"]
        if view["preview_url"]:
            version = parse_qs(urlsplit(view["preview_url"]).query).get("v")
            assert version is None or version == [asset["version_id"]]
        assert shot["timeline_start_seconds"] == entry["timeline_start_seconds"] == start
        assert shot["timeline_seconds"] == shot["planned_seconds"] == seconds
        assert (entry["trim_end_seconds"] or asset["duration_seconds"]) - entry[
            "trim_start_seconds"
        ] == pytest.approx(seconds)
        start += seconds
    if "music" in ids:
        asset = source(manifest["bgm"], ids["music"])
        assert (
            preview["bgm_availability"] == "available"
            and preview["bgm_asset_id"] == asset["asset_id"]
        )
        assert manifest["bgm"]["volume"] > 0
        sound = film["sound"]
        assert sound["music_node_id"] == ids["music"]
        assert sound["music_ready"] and sound["music_on_timeline"] and not sound["silent"]
    return manifest["manifest_revision"]


def test_a6_export_six_shots_and_reopen(project, tmp_path):
    p = project(*INVALID_FILE, *FILM)
    session = p.connect()
    shots = [clip(i, seconds) for i, seconds in enumerate(SHOTS, 1)]
    names = [shot["item_key"] for shot in shots]
    ids = p.plan(
        *shots,
        item("music", "music", seconds=30),
        item("film", "film", *names, "music"),
        seconds=30,
    )
    editor, music = ids["film"], ids["music"]
    clips = [ids[name] for name in names]
    query = "/film?editing_node_id=" + editor
    body = {"editing_node_id": editor}
    before = p.snapshot()
    missing = refused(p.post("/film/assemble", body), "film_shots_missing")
    assert sorted(missing["missing_shot_numbers"]) == list(range(1, 7))
    assert p.get(query)["state"] == "incomplete"
    tasks = index(p.run(*clips, music)["tasks"], "node_id")
    assert set(tasks) == {*clips, music}
    rates = (24, 25, 30, 20, 15, 12)
    for i, (node, seconds, fps) in enumerate(zip(clips, SHOTS, rates, strict=True), 1):
        assert tasks[node]["shot_number"] == i
        claim = p.take(session, tasks[node])
        p.publish(claim, make(tmp_path / f"{i}.mp4", i, seconds + 1 / fps, fps=fps))
    partial = p.get(query)
    assert partial["state"] != "final" and not partial["sound"]["music_ready"]
    assert any(
        row["code"] == "music_missing" and row["severity"] == "blocking"
        for row in partial["problems"]
    )
    sound = p.take(session, tasks[music])
    p.invalid(sound, make(tmp_path / "silent.wav", seconds=30, bad="silent"))
    p.publish(sound, make(tmp_path / "music.wav", seconds=30))
    assembled = ok(p.post("/film/assemble", body))["film"]
    assert assembled["state"] == "ready_to_export"
    ready = p.snapshot()
    ready.compare(before, published=[*clips, music], changed=[editor])
    revision = timeline(ready, assembled, ids, SHOTS)
    # TestClient waits for the export's FastAPI BackgroundTasks before returning.
    job = ok(p.post(f"/nodes/{editor}/export", {"expected_manifest_revision": revision}))
    assert not job["skipped_inputs"]

    def final():
        film = p.get(query)
        assert film["state"] == "final", film["problems"]
        assert not any(problem["severity"] == "blocking" for problem in film["problems"])
        export = film["export"]
        assert export["is_current"] and export["export_id"] == job["export_id"]
        state = p.snapshot()
        timeline(state, film, ids, SHOTS)
        node = state.nodes[editor]
        assert node["output_asset_id"] == export["asset_id"]
        assert node["output_asset_version_id"] == export["version_id"]
        assert not node["structured_content"]["last_successful_export"]["skipped_inputs"]
        asset = state.assets[export["version_id"]]
        return state, p.download(asset, asset["checksum"]), export["frame_rate"]

    exported = final()
    exported[0].compare(ready, published=[editor])
    p.reopen()
    assert final() == exported
    path = tmp_path / "reopened.mp4"
    path.write_bytes(exported[1])
    check_film(path, SHOTS, expected_fps=exported[2])
