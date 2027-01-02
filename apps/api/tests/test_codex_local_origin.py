"""Browser access and public media are checked before the request body is read."""

from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest
from starlette.responses import StreamingResponse

from app.core.config import Settings
from app.main import create_app
from codex_boundary_support import block_sockets, make_link


@pytest.fixture
def site(tmp_path, monkeypatch):
    block_sockets(monkeypatch)
    root = tmp_path / "data"
    root.mkdir()
    app = create_app(
        Settings(media_data_dir=root, local_settings_allowed_origins=("https://ui.example:7443",))
    )

    @app.get("/api/stream")
    async def stream():
        return StreamingResponse(
            iter(["data: hello\n\n", "data: bye\n\n"]),
            media_type="text/event-stream",
            headers={"ETag": '"1"'},
        )

    return TestClient(app), root


def _publish(root, name):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"sample")
    return path


def test_reject_browser_before_read_or_preflight(site):
    client, root = site
    _publish(root, "assets/originals/sample.png")
    reads = []

    def stream():
        reads.append(True)
        yield b"{}"

    for origin in (
        "https://foreign.example",
        "null",
        "http://localhost:invalid",
        "https://example.org@localhost",
        "https://localhost/path",
        "https://ui.example:7444",
        "https://testserver.invalid",
        "https://testserver?",
    ):
        headers = {"Origin": origin}
        for response in (
            client.get("/api/stream", headers=headers),
            client.get("/media/assets/originals/sample.png", headers=headers),
            client.post("/api/v2/codex/sessions", headers=headers, content=stream()),
            client.options(
                "/api/v2/workflows/x/agent-settings",
                headers={**headers, "Access-Control-Request-Method": "PATCH"},
            ),
        ):
            assert response.status_code == 403, (origin, response.text)
            assert response.json()["detail"]["code"] == "origin_not_allowed"
            assert "access-control-allow-origin" not in response.headers
    assert reads == []
    duplicate = client.get(
        "/api/stream", headers=[("origin", "http://localhost"), ("origin", "https://foreign")]
    )
    assert duplicate.status_code == 403
    mounted = TestClient(client.app, root_path="/app")
    result = mounted.get("/app/api/stream", headers={"Origin": "https://foreign.example"})
    assert result.status_code == 403


def test_vite_preview_nginx_explicit_origin_and_cli(site):
    client, root = site
    _publish(root, "assets/generated/demo/scene.mp4")
    for origin, host in (
        ("http://localhost:4567", "127.0.0.1:5432"),
        ("https://127.0.0.1:1111", "internal.test"),
        ("http://[::1]:4466", "localhost"),
        ("https://editor.test:8088", "Editor.TEST"),
        ("http://editor.test", "editor.test:4455"),
        ("https://ui.example:7443", "internal.test"),
    ):
        headers = {"Host": host, "Origin": origin}
        options = client.options(
            "/api/v2/workflows/x/agent-settings",
            headers={
                **headers,
                "Access-Control-Request-Method": "PATCH",
                "Access-Control-Request-Headers": "if-match,content-type",
            },
        )
        assert options.status_code == 200
        assert "PATCH" in options.headers["access-control-allow-methods"]
        result = client.get("/api/stream", headers=headers)
        assert result.content == b"data: hello\n\ndata: bye\n\n"
        assert "etag" in result.headers["access-control-expose-headers"].lower()
        media = client.get(
            "/media/assets/generated/demo/scene.mp4", headers={**headers, "Range": "bytes=0-2"}
        )
        assert media.status_code == 206 and media.content == b"sam"
        for response in (options, result, media):
            assert response.headers["access-control-allow-origin"] == origin
            assert "origin" in response.headers["vary"].lower()
    cli = client.get("/api/stream")
    assert cli.status_code == 200 and "access-control-allow-origin" not in cli.headers


def test_private_paths_and_dot_tricks_are_not_public_media(site):
    client, root = site
    for name in (
        "v2/adcraft.sqlite3",
        "v2/adcraft.sqlite3-wal",
        "v2/CoDeX-HaNdOfF/wf/result.mp4",
        "v2/staging/result.png",
        "v2/runs/wf/trace.json",
        "v2/runs/wf/preview.png",
        "v2/acceptance-runs/demo/other.html",
        "assets/generated/foo/Model-Calls/request.png",
        "assets/originals/staging/tmp.png",
        "assets/originals/metadata.json",
        "assets/originals/.hidden.png",
        "assets/originals/test.html",
        "assets/originals/demo/review.html",
        "assets/objects/sha256/.temp.png",
        "other/private.mp4",
        "runs/wf/artifact.mp4",
    ):
        _publish(root, name)
        assert client.get("/media/" + name).status_code == 404, name
    for name in (
        "v2/acceptance-runs/demo/review.html",
        "assets/originals/demo/test.png",
        "assets/generated/demo/shot.mp4",
        "assets/sample.png",
        "assets/thumbnails/demo/shot.webp",
        "assets/objects/sha256/ab/cd/abcd.wav",
        "assets/catalogs/recommended/v1.0.0/preview.webp",
        "videos/demo/segments/segment-1.mp4",
        "final/demo/result.mp4",
    ):
        _publish(root, name)
        assert client.get("/media/" + name).content == b"sample", name
    for path in (
        "assets/originals/staging/%2e%2e/demo/test.png",
        "assets/originals/%2e/demo/test.png",
        "assets/originals/demo/test.png%20",
        "assets/originals/demo/test.png%3a%3a$DATA",
        "assets%5coriginals%5cdemo%5ctest.png",
        "assets/originals/demo./test.png",
    ):
        assert client.get("/media/" + path).status_code == 404, path


def test_uploads_keep_working_under_any_name(site):
    """The older API stores an upload under the name that it had on the person's computer."""
    client, root = site
    jpeg, aiff = b"\xff\xd8\xff\xe0sample", b"FORM\0\0\0\x10AIFFsample"
    for name, content in (
        ("photo.jfif", jpeg),
        ("photo.jpe", jpeg),
        ("photo", jpeg),
        ("photo.jpg_large", jpeg),
        ("sound.aiff", aiff),
        ("clip.3gp", b"\0\0\0\x18ftyp3gp4sample"),
    ):
        _publish(root, f"assets/images/asset_1/{name}").write_bytes(content)
        assert client.get(f"/media/assets/images/asset_1/{name}").content == content, name
    for name, content in (
        ("metadata", b'{"local_path": "private"}'),
        ("page", b"<html><script>private()</script>"),
        ("adcraft.db", b"SQLite format 3\0private"),
    ):
        _publish(root, f"assets/images/asset_1/{name}").write_bytes(content)
        assert client.get(f"/media/assets/images/asset_1/{name}").status_code == 404, name


def test_a_vector_logo_is_shown_without_running_its_scripts(site):
    client, root = site
    logo = b'<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/api")</script></svg>'
    _publish(root, "assets/originals/demo/logo.svg").write_bytes(logo)
    response = client.get("/media/assets/originals/demo/logo.svg")
    assert response.content == logo
    policy = response.headers["content-security-policy"]
    assert "sandbox" in policy and "default-src 'none'" in policy
    _publish(root, "assets/originals/demo/photo.png")
    photo = client.get("/media/assets/originals/demo/photo.png")
    assert "content-security-policy" not in photo.headers


def test_media_does_not_follow_links(site, tmp_path):
    client, root = site
    _publish(tmp_path, "private/result.png")
    _publish(root, "assets/originals/own/result.png")
    make_link(root / "assets/originals/linked", tmp_path / "private")
    assert (root / "assets/originals/linked/result.png").read_bytes() == b"sample"
    assert client.get("/media/assets/originals/linked/result.png").status_code == 404
    assert client.get("/media/assets/originals/own/result.png").content == b"sample"


def test_media_in_a_synchronized_folder_is_served(site, monkeypatch):
    client, root = site
    _publish(root, "assets/originals/demo/result.png")
    lstat = Path.lstat

    def synchronized(path):
        entry = lstat(path)
        # OneDrive marks every folder and file with a reparse point of its own.
        return SimpleNamespace(
            st_mode=entry.st_mode,
            st_size=entry.st_size,
            st_mtime=entry.st_mtime,
            st_file_attributes=0x400,
            st_reparse_tag=0x9000001A,
        )

    monkeypatch.setattr(Path, "lstat", synchronized)
    assert client.get("/media/assets/originals/demo/result.png").content == b"sample"
