"""Durable explicit Export lifecycle for Agent Canvas Editing nodes."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
from threading import Event, Lock, Thread
from time import monotonic
from uuid import uuid4
from typing import Literal

from filelock import Timeout

from app.persistence.agent_canvas_editing_commit_repository import (
    AgentCanvasEditingExportCommitRepository,
)
from app.persistence.agent_canvas_editing_repository import (
    AgentCanvasEditingExportRepository,
)
from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.schemas.agent_canvas import CanvasNodeErrorV2
from app.schemas.agent_canvas_editing import (
    EditingExportAcceptedV2,
    EditingExportCancelResponseV2,
    EditingExportRequestV2,
    EditingExportRuntimeV2,
    EditingManifestV2,
)
from app.schemas.agent_canvas_editing_authority import (
    EditingExportCommitCommandV2,
    EditingExportStartCommandV2,
    EditingStagingMetadataV2,
    FencedLeaseTokenV2,
    RevisionAssertionV2,
)
from app.schemas.v2_persistence import V2EventInsert
from app.schemas.agent_canvas_production_closure import GuidedClosurePlanV1
from app.services.agent_canvas_assets import AgentCanvasAssetService
from app.services.agent_canvas_composition_renderer import (
    AgentCanvasCompositionRenderer,
)
from app.services.agent_canvas_editing import (
    EditingInputResolver,
    EditingNodeService,
    ResolvedEditingInputs,
)
from app.services.agent_canvas_editing_commit import AgentCanvasEditingExportCommitService
from app.services.agent_canvas_export_files import ExportFiles, cleanup_exports


Clock = Callable[[], datetime]
_EARLIER_RENDERER = "agent-canvas-composition-renderer-v4"


class _EditingLeaseGuard:
    """Renew one Editing lease while a blocking operation is in flight."""

    def __init__(self, *, repository, lease, ttl: timedelta, clock: Clock) -> None:
        self._repository = repository
        self.lease = lease
        self._ttl = ttl
        self._clock = clock
        self._stop = Event()
        self._lock = Lock()
        self._error: BaseException | None = None

    def run(self, operation):
        thread = Thread(target=self._heartbeat, daemon=True)
        thread.start()
        try:
            result = operation()
        finally:
            self._stop.set()
            thread.join()
        if self._error is not None:
            raise self._error
        with self._lock:
            self._repository.assert_current_lease(self.lease, now=self._clock())
        return result

    def _heartbeat(self) -> None:
        interval = max(self._ttl.total_seconds() / 3, 0.01)
        while not self._stop.wait(interval):
            try:
                with self._lock:
                    self.lease = self._repository.renew_lease(
                        self.lease,
                        now=self._clock(),
                        ttl=self._ttl,
                    )
            except BaseException as error:
                self._error = error
                self._stop.set()
                return


class EditingExportService:
    """Snapshot, render, and publish one explicit Editing export."""

    def __init__(
        self,
        *,
        data_dir: Path,
        workflows: AgentCanvasWorkflowRepository,
        nodes: EditingNodeService,
        inputs: EditingInputResolver,
        assets: AgentCanvasAssetService,
        exports: AgentCanvasEditingExportRepository,
        events: EventRepository,
        renderer: AgentCanvasCompositionRenderer,
        clock: Clock = lambda: datetime.now(timezone.utc),
        lease_ttl: timedelta = timedelta(seconds=60),
        worker_id_factory: Callable[[], str] = lambda: f"editing_worker_{uuid4().hex}",
        commit_service: AgentCanvasEditingExportCommitService | None = None,
        on_completed: Callable[[str, str, str], object] | None = None,
    ) -> None:
        self._data_dir = data_dir
        self._workflows = workflows
        self._nodes = nodes
        self._inputs = inputs
        self._assets = assets
        self._exports = exports
        self._events = events
        self._renderer = renderer
        self._clock = clock
        self._lease_ttl = lease_ttl
        self._worker_id_factory = worker_id_factory
        self._on_completed = on_completed
        self._commits = commit_service or AgentCanvasEditingExportCommitService(
            AgentCanvasEditingExportCommitRepository(
                exports.database,
                V2AssetLibraryRepository(exports.database),
                events,
            )
        )

    def start(
        self,
        workflow_id: str,
        node_id: str,
        request: EditingExportRequestV2,
        *,
        idempotency_key: str,
        required_ready_outputs: dict[str, str] | None = None,
        expected_workflow_revision: int | None = None,
    ) -> EditingExportAcceptedV2:
        content = self._nodes.content(workflow_id, node_id)
        manifest = content.manifest
        if request.expected_manifest_revision != manifest.manifest_revision:
            raise _error(
                "editing_manifest_revision_conflict",
                "Editing manifest revision does not match.",
            )
        resolved = self._inputs.resolve(workflow_id, node_id, manifest)
        if required_ready_outputs is not None and resolved.skipped:
            raise _error(
                "editing_inputs_pending", "Automatic export is waiting for all media inputs."
            )
        renderer_payload = _renderer_fingerprint_payload(self._renderer)
        fingerprint = _fingerprint(manifest.model_dump(mode="json"), resolved, renderer_payload)
        reusable = self._exports.find_completed(workflow_id, node_id, fingerprint)
        reusable_export_id = None
        if reusable is not None:
            previous_id, asset_id, version_id = reusable
            try:
                self._assets.resolve_asset_version_path(asset_id, version_id)
            except (OSError, V2PersistenceError):
                pass
            else:
                reusable_export_id = previous_id
        workflow = self._workflows.get_workflow(workflow_id)
        node = self._workflows.get_node(workflow_id, node_id)
        source_assets = tuple(
            dict.fromkeys(
                [item.asset.asset_id for item in resolved.videos]
                + ([resolved.bgm.asset.asset_id] if resolved.bgm is not None else [])
            )
        )
        source_assertions = tuple(
            RevisionAssertionV2(
                asset_id=asset_id,
                sha256=next(
                    item.asset.checksum
                    for item in (*resolved.videos, *((resolved.bgm,) if resolved.bgm else ()))
                    if item.asset.asset_id == asset_id
                ),
            )
            for asset_id in source_assets
        )
        now = self._clock()
        command = EditingExportStartCommandV2(
            workflow_id=workflow_id,
            expected_workflow_revision=expected_workflow_revision or workflow.revision,
            node_id=node_id,
            expected_node_revision=node.revision,
            manifest_revision=manifest.manifest_revision,
            manifest=manifest,
            renderer_digest=_sha256_json(renderer_payload),
            resolved_input_digest=_sha256_json(
                {
                    "videos": [
                        {"asset_id": item.asset.asset_id, "sha256": item.asset.checksum}
                        for item in resolved.videos
                    ],
                    "bgm": (
                        {
                            "asset_id": resolved.bgm.asset.asset_id,
                            "sha256": resolved.bgm.asset.checksum,
                        }
                        if resolved.bgm is not None
                        else None
                    ),
                    "skipped": [item.model_dump(mode="json") for item in resolved.skipped],
                }
            ),
            fingerprint=fingerprint,
            idempotency_key=idempotency_key,
            request_digest=_sha256_json(request.model_dump(mode="json")),
            ready_video_node_ids=tuple(
                item.node_id for item in resolved.videos if item.node_id is not None
            ),
            source_asset_assertions=source_assertions,
            required_ready_outputs=required_ready_outputs or {},
            automatic_default=required_ready_outputs is not None,
            skipped_inputs=resolved.skipped,
            bgm_node_id=resolved.bgm.node_id if resolved.bgm else None,
            verified_reusable_export_id=reusable_export_id,
            created_at=now,
        )
        result = self._exports.start_or_reuse(command)
        return self._accepted(workflow_id, node_id, result.export)

    def resume(self, export_id: str) -> None:
        workflow_id, node_id = self._exports.identity(export_id)
        runtime = self._exports.get(export_id)
        if runtime.status == "completed":
            self._run_completed_effect(workflow_id, node_id, export_id)
            return
        if runtime.status not in {"queued", "exporting"}:
            return
        files = ExportFiles(self._data_dir, workflow_id, export_id)
        try:
            with files.lock:
                self._resume(files, node_id)
        except Timeout:
            return
        cleanup_exports(self._exports.database, self._data_dir)

    def _resume(self, files: ExportFiles, node_id: str) -> None:
        workflow_id, export_id = files.workflow_id, files.export_id
        try:
            lease = self._exports.claim_lease(
                export_id,
                owner_id=self._worker_id_factory(),
                now=self._clock(),
                ttl=self._lease_ttl,
            )
        except V2PersistenceError as error:
            if error.code in {
                "editing_export_lease_unavailable",
                "editing_export_already_terminal",
            }:
                return
            raise
        try:
            runtime = self._exports.get(export_id)
            if self._exports.is_cancel_requested(export_id):
                self._finish_cancelled(workflow_id, node_id, runtime, lease)
                return
            manifest = self._exports.manifest(export_id)
            resolved = self._require_current_manifest(workflow_id, node_id, runtime)
            try:
                files.reserve(self._exports.database, lease)
            except BlockingIOError:
                # An orphaned FFmpeg can outlive its worker and the previous SQL lease.
                return
            staging, metadata_path = files.render, files.metadata
            renderer_digest = _sha256_json(_renderer_fingerprint_payload(self._renderer))
            recover = getattr(self._renderer, "recover", None)
            reusable = self._validated_staging(
                staging,
                metadata_path,
                runtime=runtime,
                renderer_digest=renderer_digest,
                lease=lease,
            )
            if reusable and callable(recover):
                result, lease = self._with_heartbeat(
                    lease,
                    lambda: recover(resolved, manifest.output, staging_path=staging),
                )
            else:
                result, lease = self._with_heartbeat(
                    lease,
                    lambda: self._renderer.render(
                        resolved,
                        manifest.output,
                        staging_path=staging,
                        cancelled=lambda: self._exports.is_cancel_requested(export_id),
                    ),
                )
                if self._exports.is_cancel_requested(export_id):
                    self._finish_cancelled(workflow_id, node_id, runtime, lease)
                    return
                self._write_staging_metadata(
                    metadata_path,
                    staging,
                    runtime=runtime,
                    renderer_digest=renderer_digest,
                    lease=lease,
                )
            self._exports.append_progress(
                lease,
                now=self._clock(),
                stage="rendered",
                progress=0.75,
            )
            self._require_current_manifest(workflow_id, node_id, runtime)
            prepared, lease = self._with_heartbeat(
                lease,
                lambda: self._assets.prepare_generated_bytes(
                    workflow_id,
                    node_id=node_id,
                    execution_id=export_id,
                    filename="final.mp4",
                    mime_type="video/mp4",
                    content=result.output_path.read_bytes(),
                    fingerprint=runtime.fingerprint,
                    source_type="editing_export",
                    export_files=(staging, files.copy),
                    before_object_publish=lambda planned: self._exports.pin_publication(
                        lease,
                        planned.prepared_object.storage_key,
                        digest=planned.prepared_object.sha256,
                        now=self._clock(),
                    ),
                ),
            )
            committed_at = self._clock()
            self._exports.assert_current_lease(lease, now=committed_at)
            self._commits.commit(
                EditingExportCommitCommandV2(
                    export_id=export_id,
                    workflow_id=workflow_id,
                    node_id=node_id,
                    logical_commit_key=f"editing-export:{export_id}",
                    payload_digest=_terminal_digest(
                        export_id,
                        "completed",
                        prepared.payload_digest,
                    ),
                    fingerprint=runtime.fingerprint,
                    lease=lease,
                    outcome="completed",
                    rendered_inputs=tuple(
                        (item.node_id, item.asset.asset_id, item.asset.version_id)
                        for item in (*resolved.videos, *((resolved.bgm,) if resolved.bgm else ()))
                    ),
                    prepared_object=prepared.prepared_object,
                    asset_id=prepared.asset_id,
                    version_id=prepared.version_id,
                    asset_metadata=prepared.asset_metadata,
                    committed_at=committed_at,
                )
            )
            self._run_completed_effect(workflow_id, node_id, export_id)
        except Exception as error:
            if self._exports.is_cancel_requested(export_id):
                try:
                    self._finish_cancelled(workflow_id, node_id, runtime, lease)
                except V2PersistenceError as cancel_error:
                    if cancel_error.code not in {
                        "editing_export_already_terminal",
                        "stale_editing_export_lease",
                    }:
                        raise
                return
            if getattr(error, "code", "") in {
                "editing_export_cancelled",
                "editing_export_already_terminal",
                "stale_editing_export_lease",
            }:
                return
            self._finish_failed(workflow_id, node_id, runtime, lease, error)

    def _run_completed_effect(
        self,
        workflow_id: str,
        node_id: str,
        export_id: str,
    ) -> None:
        if self._on_completed is None:
            return
        try:
            self._on_completed(workflow_id, node_id, export_id)
        except Exception as error:  # noqa: BLE001 - Export remains terminal and recoverable.
            error_code = getattr(error, "code", "guided_completion_failed")
            error_message = str(error)
            # One error code can describe different blockers across recovery attempts.
            failure_digest = hashlib.sha256(error_message.encode("utf-8")).hexdigest()
            self._events.append(
                V2EventInsert(
                    workflow_id=workflow_id,
                    execution_id=export_id,
                    node_id=node_id,
                    event_type="guided_completion_failed",
                    transition_key=(
                        f"guided-completion:{export_id}:failed:{error_code}:{failure_digest}"
                    ),
                    created_at=self._clock().isoformat(),
                    payload={
                        "export_id": export_id,
                        "error_code": error_code,
                        "error_message": error_message,
                        "retryable": True,
                        "refresh": ["conversation", "runtime", "events"],
                    },
                )
            )

    def cancel(
        self,
        workflow_id: str,
        node_id: str,
        export_id: str,
    ) -> EditingExportCancelResponseV2:
        identity = self._exports.identity(export_id)
        if identity != (workflow_id, node_id):
            raise _error("editing_export_not_found", "Editing export was not found.")
        runtime = self._exports.get(export_id)
        self._exports.request_cancel(export_id, now=self._clock())
        try:
            with ExportFiles(self._data_dir, workflow_id, export_id).lock:
                lease = self._exports.claim_lease(
                    export_id,
                    owner_id=self._worker_id_factory(),
                    now=self._clock(),
                    ttl=self._lease_ttl,
                )
                receipt = self._finish_cancelled(workflow_id, node_id, runtime, lease)
        except Timeout:
            receipt = self._wait_for_cancel_terminal(export_id)
        except V2PersistenceError as error:
            if error.code != "editing_export_lease_unavailable":
                raise
            receipt = self._wait_for_cancel_terminal(export_id)
        cleanup_exports(self._exports.database, self._data_dir)
        return EditingExportCancelResponseV2(
            workflow_id=workflow_id,
            node_id=node_id,
            export_id=export_id,
            status="cancelled",
            events_cursor=receipt.event_cursor,
        )

    def _wait_for_cancel_terminal(self, export_id: str):
        deadline = monotonic() + min(max(self._lease_ttl.total_seconds(), 1.0), 30.0)
        while monotonic() < deadline:
            runtime = self._exports.get(export_id)
            if runtime.status == "cancelled":
                return self._commits.receipt_for_export(export_id)
            if runtime.status in {"completed", "failed"}:
                raise _error(
                    "editing_export_already_terminal",
                    "Editing export is already terminal.",
                )
            Event().wait(0.01)
        raise _error(
            "editing_export_cancel_pending",
            "Editing export cancellation is still pending with its current worker.",
        )

    def resume_active(self, *, expired_only: bool = False) -> tuple[str, ...]:
        resumed: list[str] = []
        if not expired_only:
            cleanup_exports(self._exports.database, self._data_dir)
        for runtime in self._exports.list_active(
            expired_at=self._clock(), include_unclaimed=not expired_only
        ):
            self.resume(runtime.export_id)
            resumed.append(runtime.export_id)
        if not expired_only and self._on_completed is not None:
            for runtime in self._exports.list_completed_all():
                workflow_id, node_id = self._exports.identity(runtime.export_id)
                self._run_completed_effect(workflow_id, node_id, runtime.export_id)
        return tuple(resumed)

    def require_complete_guided_export(
        self, closure: GuidedClosurePlanV1, node_id: str, export_id: str
    ) -> None:
        """Read-only proof that this Export contains the exact current confirmed set."""
        runtime = self._exports.get(export_id)
        if (
            self._exports.identity(export_id) != (closure.workflow_id, node_id)
            or runtime.status != "completed"
            or runtime.skipped_inputs
        ):
            raise _error(
                "guided_export_incomplete", "Export does not cover current guided delivery."
            )
        self._require_current_manifest(closure.workflow_id, node_id, runtime, exact_versions=True)
        manifest = self._nodes.content(closure.workflow_id, node_id).manifest
        resolved = self._inputs.resolve(closure.workflow_id, node_id, manifest)
        sources = (*resolved.videos, *((resolved.bgm,) if resolved.bgm is not None else ()))
        actual = sorted(
            (
                item.node_id or "",
                item.asset.media_type,
                item.asset.asset_id,
                item.asset.version_id or "",
                item.asset.checksum,
            )
            for item in sources
        )
        expected = sorted(
            (item.node_id, item.media_role, item.asset_id, item.asset_version_id, item.asset_digest)
            for item in closure.ordered_inputs
        )
        if not resolved.videos or resolved.skipped or actual != expected:
            raise _error(
                "guided_export_incomplete", "Export does not cover current guided delivery."
            )

    def is_current(
        self,
        runtime: EditingExportRuntimeV2,
        manifest: EditingManifestV2,
        resolved: ResolvedEditingInputs,
    ) -> bool:
        """Match an active render or a complete delivery against the current cut."""
        if runtime.status == "completed":
            if runtime.skipped_inputs or resolved.skipped:
                return False
        elif runtime.status not in {"queued", "exporting"}:
            return False
        return (
            manifest.manifest_revision == runtime.manifest_revision
            and runtime.fingerprint
            == _fingerprint(
                manifest.model_dump(mode="json"),
                resolved,
                self._renderer.film_fingerprint_payload()
                if isinstance(self._renderer, AgentCanvasCompositionRenderer)
                else _renderer_fingerprint_payload(self._renderer),
            )
        )

    def _require_current_manifest(
        self,
        workflow_id: str,
        node_id: str,
        runtime: EditingExportRuntimeV2,
        *,
        exact_versions: bool = False,
    ) -> ResolvedEditingInputs:
        manifest = self._nodes.content(workflow_id, node_id).manifest
        if manifest.manifest_revision != runtime.manifest_revision:
            raise _error(
                "editing_export_stale",
                "Editing manifest changed after this export was accepted.",
            )
        resolved = self._inputs.resolve(workflow_id, node_id, manifest)
        content = manifest.model_dump(mode="json")
        renderer = _renderer_fingerprint_payload(self._renderer)
        # An export that was accepted before an update of AdCraft still shows this cut.
        renderers = (renderer, {**renderer, "contract": _EARLIER_RENDERER})
        # Existing exports predate version-bound fingerprints; retain their
        # original admission contract, never use it as new full-delivery proof.
        contracts: tuple[Literal[2, 3], ...] = (3,) if exact_versions else (3, 2)
        if not any(
            runtime.fingerprint
            == _fingerprint(content, resolved, identity, contract_version=contract)
            for identity in renderers
            for contract in contracts
        ):
            raise _error(
                "editing_export_stale",
                "Editing source versions changed after this export was accepted.",
            )
        return resolved

    def _finish_cancelled(
        self,
        workflow_id: str,
        node_id: str,
        runtime: EditingExportRuntimeV2,
        lease: FencedLeaseTokenV2,
    ):
        now = self._clock()
        detail = CanvasNodeErrorV2(
            code="editing_export_cancelled",
            message="Editing export was cancelled.",
            retryable=False,
        )
        return self._commits.commit(
            self._terminal_command(runtime, workflow_id, node_id, lease, "cancelled", detail, now)
        )

    def _finish_failed(
        self,
        workflow_id: str,
        node_id: str,
        runtime: EditingExportRuntimeV2,
        lease: FencedLeaseTokenV2,
        error: Exception,
    ) -> None:
        detail = CanvasNodeErrorV2(
            code=getattr(error, "code", "editing_export_failed"),
            message=str(error),
            retryable=False,
        )
        self._commits.commit(
            self._terminal_command(
                runtime,
                workflow_id,
                node_id,
                lease,
                "failed",
                detail,
                self._clock(),
            )
        )

    @staticmethod
    def _terminal_command(runtime, workflow_id, node_id, lease, outcome, error, now):
        return EditingExportCommitCommandV2(
            export_id=runtime.export_id,
            workflow_id=workflow_id,
            node_id=node_id,
            logical_commit_key=f"editing-export:{runtime.export_id}",
            payload_digest=_terminal_digest(runtime.export_id, outcome, error.code),
            fingerprint=runtime.fingerprint,
            lease=lease,
            outcome=outcome,
            error=error,
            committed_at=now,
        )

    def _with_heartbeat(self, lease, operation):
        guard = _EditingLeaseGuard(
            repository=self._exports,
            lease=lease,
            ttl=self._lease_ttl,
            clock=self._clock,
        )
        return guard.run(operation), guard.lease

    def _validated_staging(
        self,
        staging: Path,
        metadata_path: Path,
        *,
        runtime: EditingExportRuntimeV2,
        renderer_digest: str,
        lease: FencedLeaseTokenV2,
    ) -> bool:
        self._exports.assert_current_lease(lease, now=self._clock())
        if not metadata_path.stat().st_size:
            return False
        try:
            metadata = EditingStagingMetadataV2.model_validate_json(metadata_path.read_text())
            content = staging.read_bytes()
            valid = (
                metadata.export_id == runtime.export_id
                and metadata.fingerprint == runtime.fingerprint
                and metadata.manifest_revision == runtime.manifest_revision
                and metadata.renderer_digest == renderer_digest
                and metadata.writer_generation <= lease.generation
                and metadata.size_bytes == len(content)
                and metadata.sha256 == hashlib.sha256(content).hexdigest()
            )
        except (OSError, ValueError):
            valid = False
        if not valid:
            return False
        if metadata.writer_generation < lease.generation:
            self._write_staging_metadata(
                metadata_path,
                staging,
                runtime=runtime,
                renderer_digest=renderer_digest,
                lease=lease,
            )
        return True

    def _write_staging_metadata(
        self,
        metadata_path: Path,
        staging: Path,
        *,
        runtime: EditingExportRuntimeV2,
        renderer_digest: str,
        lease: FencedLeaseTokenV2,
    ) -> None:
        self._exports.assert_current_lease(lease, now=self._clock())
        content = staging.read_bytes()
        metadata = EditingStagingMetadataV2(
            export_id=runtime.export_id,
            fingerprint=runtime.fingerprint,
            manifest_revision=runtime.manifest_revision,
            renderer_digest=renderer_digest,
            writer_generation=lease.generation,
            sha256=hashlib.sha256(content).hexdigest(),
            size_bytes=len(content),
        )
        # The job lock excludes readers. An interrupted metadata write forces a fresh render.
        with metadata_path.open("w", encoding="utf-8") as stream:
            stream.write(metadata.model_dump_json())
            stream.flush()
            os.fsync(stream.fileno())

    def _accepted(
        self,
        workflow_id: str,
        node_id: str,
        runtime: EditingExportRuntimeV2,
    ) -> EditingExportAcceptedV2:
        return EditingExportAcceptedV2(
            workflow_id=workflow_id,
            node_id=node_id,
            export_id=runtime.export_id,
            status=runtime.status,
            manifest_revision=runtime.manifest_revision,
            ready_video_node_ids=runtime.ready_video_node_ids,
            skipped_inputs=runtime.skipped_inputs,
            bgm_node_id=runtime.bgm_node_id,
            events_cursor=self._events.max_seq(workflow_id),
        )


def _fingerprint(
    manifest: dict[str, object],
    resolved,
    renderer: dict[str, object],
    *,
    contract_version: Literal[2, 3] = 3,
) -> str:
    payload = {
        "contract": f"agent-canvas-editing-v{contract_version}",
        "manifest": manifest,
        "renderer": renderer,
        "videos": [
            {
                "binding_id": item.binding_id,
                "asset_id": item.asset.asset_id,
                **({"asset_version_id": item.asset.version_id} if contract_version == 3 else {}),
                "checksum": item.asset.checksum,
                "duration_seconds": item.asset.duration_seconds,
            }
            for item in resolved.videos
        ],
        "bgm": (
            {
                "binding_id": resolved.bgm.binding_id,
                "asset_id": resolved.bgm.asset.asset_id,
                **(
                    {"asset_version_id": resolved.bgm.asset.version_id}
                    if contract_version == 3
                    else {}
                ),
                "checksum": resolved.bgm.asset.checksum,
            }
            if resolved.bgm
            else None
        ),
    }
    encoded = json.dumps(
        payload,
        ensure_ascii=True,
        separators=(",", ":"),
        sort_keys=True,
    ).encode()
    return f"sha256:{hashlib.sha256(encoded).hexdigest()}"


def _renderer_fingerprint_payload(renderer: object) -> dict[str, object]:
    provider = getattr(renderer, "fingerprint_payload", None)
    if callable(provider):
        payload = provider()
        if isinstance(payload, dict):
            return payload
    return {
        "contract": "agent-canvas-composition-renderer-v2",
        "implementation": f"{type(renderer).__module__}.{type(renderer).__qualname__}",
    }


def _sha256_json(payload: object) -> str:
    encoded = json.dumps(
        payload,
        ensure_ascii=True,
        separators=(",", ":"),
        sort_keys=True,
    ).encode()
    return hashlib.sha256(encoded).hexdigest()


def _terminal_digest(export_id: str, outcome: str, detail: str) -> str:
    return _sha256_json({"export_id": export_id, "outcome": outcome, "detail": detail})


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="agent_canvas_editing_export")
