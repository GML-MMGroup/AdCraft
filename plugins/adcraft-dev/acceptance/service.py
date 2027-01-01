"""Run the actual API on sockets bound by this child, owned by the parent's pipe."""

import json
import os
import shutil
import socket
import sqlite3
import stat
import sys
import threading
import time
from contextlib import closing
from pathlib import Path

from network import install


def check_entry(path):
    info = path.lstat()
    # Junctions have the name surrogate bit, folders synchronized by OneDrive do not.
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0) & 0x20000000:
        raise ValueError("Refusing a link or junction in the data source")
    if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
        raise ValueError("Expected a regular file or directory in the data source")


def copy_data(source, destination):
    """Capture the live database through SQLite, never copy its WAL or hardlink files."""
    check_entry(source)
    source = source.resolve(strict=True)
    if destination.resolve().is_relative_to(source):
        raise ValueError("Temporary data must be outside the source")
    relative_db = Path("v2/adcraft.sqlite3")
    database = source / relative_db
    check_entry(database.parent)
    check_entry(database)
    for path in database.parent.glob("adcraft.sqlite3-*"):
        check_entry(path)
    (destination / relative_db.parent).mkdir()
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as original:
        with closing(sqlite3.connect(destination / relative_db)) as backup:
            original.backup(backup)

    def ignore(directory, names):
        ignored = set()
        for name in names:
            path = Path(directory, name)
            if (
                name.startswith(".")
                or name.lower().endswith((".env", ".key", ".pem"))
                or name == "migration-backups"
                or (path.parent == database.parent and name.startswith(database.name))
            ):
                ignored.add(name)
            else:
                check_entry(path)
        return ignored

    shutil.copytree(
        source,
        destination,
        ignore=ignore,
        dirs_exist_ok=True,
        copy_function=shutil.copyfile,
    )


def bound(port):
    sock = socket.socket()
    if sys.platform != "win32":
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", port))
    return sock


def main():
    install(os.environ["ADCRAFT_NETWORK_LOG"])
    sockets = [bound(int(sys.argv[1]))]
    dist = Path.cwd().parent / "web/dist"
    if (dist / "index.html").is_file():
        sockets.append(bound(int(sys.argv[2])))
    ports = [s.getsockname()[1] for s in sockets]
    print(json.dumps(ports), flush=True)
    sys.stdout = sys.stderr
    os.environ["LOCAL_SETTINGS_ALLOWED_ORIGINS"] = ",".join(f"http://127.0.0.1:{p}" for p in ports)
    os.environ["AGENT_RUNTIME_BASE_URL"] = f"http://127.0.0.1:{int(sys.stdin.readline())}"
    server = None

    def watch_parent():
        # A Windows venv launcher can exit before its actual Python interpreter.
        sys.stdin.buffer.readline()
        if server is not None:
            server.should_exit = True
            time.sleep(5)
        os._exit(0)

    threading.Thread(target=watch_parent, daemon=True).start()
    if len(sys.argv) > 3:
        copy_data(Path(sys.argv[3]), Path(os.environ["MEDIA_DATA_DIR"]))
    sys.path.insert(0, str(Path.cwd()))
    import uvicorn
    from starlette.exceptions import HTTPException
    from starlette.staticfiles import StaticFiles

    from app.api import dependencies
    from app.core.config import get_settings
    from app.main import app
    from app.services import provider_model_bootstrap

    # These stores can inspect .env directly, independent of load_dotenv().
    provider_model_bootstrap.PROJECT_ROOT = dependencies.PROJECT_ROOT = Path(os.environ["HOME"])
    settings = get_settings()
    if settings.media_mode != "real" or settings.agent_runtime_mode != "real":
        raise RuntimeError("Real media and Agent modes required")
    if any(value for field, value in vars(settings).items() if "key" in field):
        raise RuntimeError("Refusing to run with provider keys")

    class Page(StaticFiles):
        async def get_response(self, path, scope):
            try:
                return await super().get_response(path, scope)
            except HTTPException as error:
                # The page has its own routes, so a canvas link must open the same document.
                route = Path(path)
                if error.status_code != 404 or route.suffix or route.parts[:1] == ("api",):
                    raise
                return await super().get_response("index.html", scope)

    if len(sockets) == 2:
        # Both listeners serve the app so the built page can use same-origin API paths.
        app.mount("/", Page(directory=dist, html=True))
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=ports[0], loop="asyncio"))
    server.run(sockets=sockets)


if __name__ == "__main__":
    main()
