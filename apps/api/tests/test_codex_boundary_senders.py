"""Require a guard review for each new application transport, even in a known module."""

import ast
from pathlib import Path
import re

import pytest

_APP = Path(__file__).resolve().parents[1] / "app"
_MODULES = (
    "urllib.request requests httpx http.client aiohttp socket websockets websocket urllib3 "
    "httpcore openai anthropic litellm google.genai google.generativeai boto3 botocore "
    "volcenginesdkarkruntime huggingface_hub mistralai cohere replicate fal_client"
).split()
_PREFIXES = tuple(name + "." for name in _MODULES)
_CLIENT_METHOD = re.compile(
    r"\b(?:_?client|session|opener|sock|requests|httpx)\."
    r"(?:get|post|put|patch|delete|stream|send|request|open|connect|sendall)\b"
)
_DIRECT = (
    "socket urlopen urlretrieve create_connection HTTPConnection HTTPSConnection OpenAI AsyncOpenAI "
    "Anthropic AsyncAnthropic WebSocket send_prepared send_httpx"
).split()
_HINTS = (*_DIRECT, *_MODULES, "urllib", "http", "google")
# Module imports and counts of physical or guarded sends. A known file can acquire a new sender.
_REVIEWED = {
    "cli/run_agent_stack.py": (
        "Local stack readiness",
        "create_connection socket urllib.request urlopen",
    ),
    "services/agent_canvas_media_transport.py": (
        "OutsideCallGuard.check at send_prepared",
        "httpx send_prepared",
    ),
    "services/agent_request_admission.py": (
        "Internal remake, ModelAdmission at Agent fetch",
        "Client httpx send",
    ),
    "services/agent_runtime_recovery.py": ("Exception handling only", "httpx"),
    "services/canvas_remake_preparation.py": ("Exceptions only, sends via post_remake", "httpx"),
    "services/media_inputs.py": ("Legacy asset HEAD and GET", "urllib.request urlopen urlopen"),
    "services/pi_agent_runtime_client.py": (
        "Internal Agent service, ModelAdmission at fetch",
        "Client get httpx post stream",
    ),
    "services/provider_credentials.py": (
        "send_prepared or explicit settings test",
        "send_prepared urllib.request",
    ),
    "services/provider_native_adapters.py": (
        "send_prepared via UrllibProviderHttpTransport and paid download",
        "http.client open urllib.request",
    ),
    "services/remake_script.py": ("Exceptions only, sends via post_remake", "httpx"),
    "services/tianpuyue_callback_lease.py": (
        "send_httpx for callback lease",
        "Client httpx send_httpx",
    ),
    "services/v2_agent_credential_broker.py": (
        "LiteLLM gateway health check only",
        "urllib.request urlopen",
    ),
    "services/v2_provider_executor.py": (
        "Exceptions only, canvas_media wraps submits",
        "http.client socket",
    ),
    "tools/ark_reference_files.py": (
        "send_httpx for upload and status",
        "Client httpx send_httpx send_httpx",
    ),
    "tools/legacy_bgm_adapter.py": (
        "send_prepared and paid download",
        "send_prepared urllib.request urlopen",
    ),
    "tools/media.py": ("Legacy re-export only", "urllib.request"),
    "tools/real_media_provider.py": (
        "send_prepared for Seedream/Seedance, paid polling and downloads",
        "send_prepared send_prepared socket urllib.request urlopen urlopen urlopen",
    ),
    "tools/tianpuyue_pure_music.py": (
        "send_httpx and paid download",
        "Client httpx send_httpx stream",
    ),
    "tools/v2_production_acceptance.py": (
        "Operator-run acceptance CLI, internal API",
        "Client get get httpx post",
    ),
    "tools/volcengine_pure_music.py": (
        "send_httpx and paid download",
        "Client httpx send_httpx stream",
    ),
}


def _network(name: str) -> bool:
    return name in _MODULES or name.startswith(_PREFIXES)


def _sites(source: str) -> list[str] | None:
    if not any(token in source for token in _HINTS) and not _CLIENT_METHOD.search(source):
        return None
    tree = ast.parse(source)
    imports = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            prefix = node.module + "." if isinstance(node, ast.ImportFrom) and node.module else ""
            for item in node.names:
                if _network(prefix + item.name):
                    imports[item.asname or item.name] = prefix + item.name
    modules = {
        m for m in _MODULES if any(v == m or v.startswith(m + ".") for v in imports.values())
    }
    imported = tuple(alias + "." for alias in imports)
    calls = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, (ast.Attribute, ast.Name)):
            continue
        name = ast.unparse(node.func)
        if name in {"__import__", "import_module", "importlib.import_module"} and node.args:
            arg = node.args[0]
            if isinstance(arg, ast.Constant) and isinstance(arg.value, str) and _network(arg.value):
                calls.append(arg.value)
            continue
        method = imports.get(name, name).rsplit(".", 1)[-1]
        if method in {"Request", "Timeout", "ProxyHandler", "build_opener", "create_ssl_context"}:
            continue
        if (
            method in _DIRECT
            or _CLIENT_METHOD.search(name)
            or name in imports
            or name.startswith(imported)
        ):
            calls.append(method)
    return sorted([*modules, *calls]) if imports or calls else None


def test_network_senders_are_reviewed():
    found = {}
    for path in _APP.rglob("*.py"):
        sites = _sites(path.read_text(encoding="utf-8-sig"))
        if sites is not None:
            found[path.relative_to(_APP).as_posix()] = sites
    expected = {path: sorted(sites.split()) for path, (_, sites) in _REVIEWED.items()}
    differences = {
        path: found.get(path)
        for path in found.keys() | expected.keys()
        if found.get(path) != expected.get(path)
    }
    assert not differences, (
        "Network access changed. Use send_prepared/send_httpx for canvas media or the guarded "
        "Agent service for model calls. Document the guard and add a transport test before "
        f"changing _REVIEWED. Changed sites: {differences}"
    )


@pytest.mark.parametrize(
    "source",
    [
        "from urllib import request as r; r.urlopen(url)",
        "from  http import client as transport",
        "import http; http.client.HTTPSConnection(host)",
        "socket.socket()",
        "import requests as r; r.post(url)",
        "from httpx import Client as C",
        "import aiohttp",
        "import socket as s; s.create_connection(address)",
        "import websockets",
        "from openai import OpenAI as Client",
        "from google import genai",
        "importlib.import_module('anthropic')",
        "client.post(url, json={})",
    ],
)
def test_new_network_module_is_detected(source):
    assert _sites(source) is not None


def test_added_send_in_a_reviewed_module_is_detected():
    source = (_APP / "tools/real_media_provider.py").read_text(encoding="utf-8")
    extra = "\ndef unchecked(url, body):\n    urllib_request.urlopen(url, data=body)\n"
    assert _sites(source + extra) != _sites(source)
