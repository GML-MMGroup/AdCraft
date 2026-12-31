"""Offline helpers shared by the canvas boundary integration tests."""

from contextvars import ContextVar
from functools import cache
import os
from pathlib import Path
import socket
import subprocess
from tempfile import TemporaryDirectory


def block_sockets(monkeypatch):
    def blocked(*args, **kwargs):
        raise AssertionError("Unexpected network connection from a canvas test")

    # asyncio on Windows builds its wakeup pipe with a local socketpair.
    creating_pair = ContextVar("creating_pair", default=False)
    socketpair, connect = socket.socketpair, socket.socket.connect

    def local_pair(*args, **kwargs):
        token = creating_pair.set(True)
        try:
            return socketpair(*args, **kwargs)
        finally:
            creating_pair.reset(token)

    def guarded_connect(sock, address):
        if not creating_pair.get():
            blocked()
        return connect(sock, address)

    monkeypatch.setattr(socket, "socketpair", local_pair)
    monkeypatch.setattr(socket.socket, "connect", guarded_connect)
    monkeypatch.setattr(socket.socket, "connect_ex", blocked)
    monkeypatch.setattr(socket, "create_connection", blocked)


def make_link(link, target):
    if os.name == "nt":
        # Unlike a symbolic link, a junction needs no privileges on Windows.
        import _winapi

        _winapi.CreateJunction(str(target), str(link))
    else:
        link.symlink_to(target, target_is_directory=True)


def small_video(path):
    """A real clip: an installation may measure what the user uploads."""
    subprocess.run(
        [os.getenv("FFMPEG_PATH") or "ffmpeg", "-v", "error", "-f", "lavfi"]
        + ["-i", "testsrc=size=64x36:rate=8:duration=1", "-pix_fmt", "yuv420p", str(path)],
        check=True,
        timeout=25,
    )
    return path.read_bytes()


@cache
def sample_video():
    with TemporaryDirectory() as folder:
        return small_video(Path(folder) / "sample.mp4")


def set_executor(client, workflow_id, executor="codex"):
    path = f"/api/v2/workflows/{workflow_id}/agent-settings"
    current = client.get(path)
    response = client.patch(
        path,
        headers={"If-Match": current.headers["etag"]},
        json={"generation_executor": executor, "confirm_provider_billing": executor == "provider"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["generation_executor"] == executor
    return response.json()


def cancel_codex_task(client, workflow_id, node_id):
    """A refused dispatch waits for Codex. Close it before the provider may try again."""
    path = f"/api/v2/workflows/{workflow_id}/codex/tasks"
    response = client.get(path, params={"node_id": node_id, "status": "open"})
    assert response.status_code == 200, response.text
    (task,) = response.json()["tasks"]
    assert task["status"] == "waiting", task
    cancelled = client.post(f"{path}/{task['task_id']}/cancel")
    assert cancelled.json()["status"] == "cancelled", cancelled.text


def outside_calls(client, workflow_id):
    response = client.get(f"/api/v2/workflows/{workflow_id}/outside-calls")
    assert response.status_code == 200, response.text
    report = response.json()
    assert report["sent_under_codex_count"] == 0
    return report


def admit_agent_send(settings, request):
    """Simulate the physical callback of an offline PiAgentRuntimeClient."""
    from app.services.agent_request_admission import admit_live_run
    from app.services.agent_canvas_outside_calls import CodexExecutorActive
    from app.services.pi_agent_runtime_client import PiAgentRuntimeError

    try:
        admit_live_run(settings, request.run_id, preflight=False)
    except CodexExecutorActive as error:
        raise PiAgentRuntimeError(error.code, str(error)) from error
