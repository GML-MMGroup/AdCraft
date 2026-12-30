"""Offline helpers shared by the canvas boundary integration tests."""

from contextvars import ContextVar
import socket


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


def outside_calls(client, workflow_id):
    response = client.get(f"/api/v2/workflows/{workflow_id}/outside-calls")
    assert response.status_code == 200, response.text
    report = response.json()
    assert report["sent_under_codex_count"] == 0
    return report
