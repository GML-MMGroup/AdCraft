"""Install before importing the API. A TestClient can supply monkeypatch.setattr."""

import ipaddress
import json
import os
import socket
import sys
from pathlib import Path


def _local(host):
    if host is None:
        return True
    if isinstance(host, bytes):
        host = os.fsdecode(host)
    if str(host).lower() == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return (getattr(address, "ipv4_mapped", None) or address).is_loopback


def install(log_path, patch=setattr):
    log = Path(log_path)
    log.touch(exist_ok=True)

    def check(operation, address):
        host, port = address[:2] if isinstance(address, tuple) else (address, None)
        if _local(host) and port not in (8000, 8765, 5189):
            return
        event = {
            "runtime": "python",
            "operation": operation,
            "host": str(host),
            "port": port,
        }
        with log.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(event, default=str) + "\n")
        raise PermissionError(f"Acceptance refused {operation} outside loopback")

    def wrap(owner, name, destination):
        original = getattr(owner, name)

        def guarded(*args, **kwargs):
            check(name, destination(*args, **kwargs))
            return original(*args, **kwargs)

        patch(owner, name, guarded)

    def host_arg(host, *args, **kwargs):
        return host

    for name in (
        "getaddrinfo",
        "gethostbyname",
        "gethostbyname_ex",
        "gethostbyaddr",
        "getnameinfo",
    ):
        wrap(socket, name, host_arg)

    def peer(sock, address):
        return address if sock.family in (socket.AF_INET, socket.AF_INET6) else None

    for name in ("connect", "connect_ex"):
        wrap(socket.socket, name, peer)
    wrap(socket.socket, "sendto", lambda sock, *args: peer(sock, args[-1]))
    if hasattr(socket.socket, "sendmsg"):
        wrap(
            socket.socket,
            "sendmsg",
            lambda sock, *args: peer(sock, args[3] if len(args) > 3 else None),
        )

    if sys.platform == "win32":
        # ProactorEventLoop can call ConnectEx and WSASendTo directly.
        from asyncio.windows_events import IocpProactor

        wrap(IocpProactor, "connect", lambda self, conn, address: peer(conn, address))
        wrap(
            IocpProactor,
            "sendto",
            lambda self, conn, buf, flags=0, addr=None: peer(conn, addr),
        )

    if patch is setattr:
        # Cover cached aliases and low-level _socket calls too. Permanent audit
        # hooks are only installed in the disposable server process.
        def audit(event, args):
            if event in ("socket.connect", "socket.sendto", "socket.sendmsg"):
                check(event, peer(*args))
            elif event in (
                "socket.getaddrinfo",
                "socket.gethostbyname",
                "socket.gethostbyaddr",
                "socket.getnameinfo",
            ):
                check(event, args[0])
            elif event == "open" and not isinstance(args[0], int):
                name = os.path.basename(os.fsdecode(args[0])).lower()
                if name == ".env" or (name.startswith(".env.") and name != ".env.credentials.lock"):
                    raise PermissionError("Environment files are disabled during acceptance")

        sys.addaudithook(audit)
