"""Handoff files stay below the data folder, also while the folders are being created."""

from threading import Barrier, Thread

import pytest

from app.services.agent_canvas_codex_files import handoff_path, temporary_handoff
from codex_boundary_support import make_link

TASK_ID = "cxt_" + "a" * 32


def test_a_folder_that_another_request_is_creating_is_not_a_link(tmp_path):
    # Windows answered nearly every such check with another spelling of the same path.
    for round_number in range(60):
        workflow_id = f"wf{round_number}"
        expected = tmp_path.resolve() / "v2" / "runs" / workflow_id / "codex" / TASK_ID
        start = Barrier(2)

        def create():
            start.wait(timeout=15)
            expected.parent.mkdir(parents=True, exist_ok=True)

        other = Thread(target=create)
        other.start()
        start.wait(timeout=15)
        for _ in range(4):
            assert handoff_path(tmp_path, workflow_id, TASK_ID) == expected
        other.join(timeout=15)


@pytest.mark.parametrize("linked", ["v2/runs", "v2/runs/wf", "v2/runs/wf/codex"])
def test_a_handoff_never_passes_through_a_link(tmp_path, linked):
    data, elsewhere = tmp_path / "data", tmp_path / "elsewhere"
    link = data / linked
    link.parent.mkdir(parents=True)
    elsewhere.mkdir()
    make_link(link, elsewhere)
    with pytest.raises(OSError, match="cannot contain links"):
        handoff_path(data, "wf", TASK_ID)


def test_staging_never_passes_through_a_link(tmp_path):
    data, elsewhere = tmp_path / "data", tmp_path / "elsewhere"
    (data / "v2" / "runs").mkdir(parents=True)
    elsewhere.mkdir()
    make_link(data / "v2" / "runs" / "codex", elsewhere)
    with pytest.raises(OSError, match="cannot contain links"):
        with temporary_handoff(data, TASK_ID):
            pass
    assert not list(elsewhere.iterdir())
