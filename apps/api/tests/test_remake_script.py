import pytest

from app.services.remake_script import clip_window, format_shots
from app.schemas.remake_script import RemakeShot


def test_selected_clip_uses_source_time_but_script_starts_at_zero():
    assert clip_window(32.23, "ending") == pytest.approx((18.23, 14))
    assert clip_window(5, "opening") == (0, 5)
    shots = [
        RemakeShot(start=0, end=6, description="Show the pack."),
        RemakeShot(start=6, end=14, description="Close on the logo."),
    ]
    assert format_shots(shots, 14).startswith("0–6s")
    with pytest.raises(ValueError):
        format_shots(shots, 8)
    with pytest.raises(ValueError):
        format_shots(shots[1:], 14)


def _analysis_inputs(tmp_path):
    from types import SimpleNamespace
    from unittest.mock import Mock

    from app.schemas.remake_script import RemakeScriptRequest

    assets = Mock()
    assets.list_project_assets.return_value = [
        SimpleNamespace(asset_id="clip", version_id="v1", media_type="video", status="ready")
    ]
    settings = SimpleNamespace(media_data_dir=tmp_path)
    request = RemakeScriptRequest(asset_id="clip", version_id="v1", segment="ending", locale="en")
    return assets, settings, request


def test_analysis_checks_project_and_reuses_completed_version(tmp_path, monkeypatch):
    from unittest.mock import Mock

    from app.persistence.errors import V2PersistenceError
    from app.schemas.remake_script import RemakeScriptResult
    from app.services import remake_script

    assets, settings, request = _analysis_inputs(tmp_path)
    analyze = Mock(
        return_value=RemakeScriptResult(
            content="0–14s Product",
            source_start_seconds=18,
            duration_seconds=14,
            aspect_ratio="16:9",
        )
    )
    monkeypatch.setattr(remake_script, "_analyze", analyze)
    assert (
        remake_script.analyze_workflow_clip("workflow", assets, settings, request)
        == analyze.return_value
    )
    assert (
        remake_script.analyze_workflow_clip("workflow", assets, settings, request)
        == analyze.return_value
    )
    assert analyze.call_count == 1
    invalid = request.model_copy(update={"version_id": "other-project"})
    with pytest.raises(V2PersistenceError, match="ready video in this project"):
        remake_script.analyze_workflow_clip("workflow", assets, settings, invalid)
    assert analyze.call_count == 1


def _attempt_concurrent_analysis(tmp_path):
    from unittest.mock import patch

    from app.persistence.errors import V2PersistenceError
    from app.services import remake_script

    with patch.object(remake_script, "_analyze", side_effect=AssertionError("duplicate call")):
        with pytest.raises(V2PersistenceError) as error:
            remake_script.analyze_workflow_clip("workflow", *_analysis_inputs(tmp_path))
        return error.value.code


def test_analysis_rejects_concurrent_process_and_releases_failed_claim(tmp_path, monkeypatch):
    import multiprocessing

    from app.services import remake_script

    def fail_analysis(*args):
        with multiprocessing.get_context("spawn").Pool(1) as pool:
            pending = pool.apply_async(_attempt_concurrent_analysis, (tmp_path,))
            assert pending.get(timeout=30) == "remake_script_busy"
        raise RuntimeError("provider unavailable")

    monkeypatch.setattr(remake_script, "_analyze", fail_analysis)
    with pytest.raises(RuntimeError, match="provider unavailable"):
        remake_script.analyze_workflow_clip("workflow", *_analysis_inputs(tmp_path))

    def retry(*args):
        raise RuntimeError("retry reached provider")

    monkeypatch.setattr(remake_script, "_analyze", retry)
    with pytest.raises(RuntimeError, match="retry reached provider"):
        remake_script.analyze_workflow_clip("workflow", *_analysis_inputs(tmp_path))
