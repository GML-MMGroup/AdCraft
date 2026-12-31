import asyncio
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import logging

from fastapi import FastAPI
from app.api.local_origin import LocalOriginMiddleware
from app.api.protected_media import ProtectedMediaFiles

from app.api.v1.router import api_router as api_v1_router
from app.api.internal.router import router as internal_agent_router
from app.api.internal.model_calls import router as internal_model_calls_router
from app.api.v2.persistence import v2_persistence_exception_handler
from app.api.v2.router import api_router as api_v2_router
from app.api.v2.endpoints.agent_canvas import (
    AgentCanvasRuntime,
    create_agent_canvas_runtime,
    recover_agent_canvas_turns,
)
from app.core.config import Settings, get_settings
from app.core.failure_summary import failure_summary
from app.persistence.errors import V2PersistenceError
from app.schemas.v2_persistence import PersistenceBootstrapFailure
from app.services.persistence_bootstrap import PersistenceBootstrapService
from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.database import create_v2_database
from app.services.v2_asset_catalog import V2AssetCatalogService
from app.services.v2_asset_catalog_coordinator import V2AssetCatalogCoordinator
from app.services.agent_canvas_execution_state import AgentCanvasExecutionStateMachine
from app.services.agent_model_trace_sessions import (
    agent_model_trace_session_from_environment,
)
from app.services.agent_model_replay_policy import AgentModelReplayPolicyService

logger = logging.getLogger(__name__)
AgentCanvasRuntimeFactory = Callable[[Settings], AgentCanvasRuntime]


def create_app(
    settings: Settings | None = None,
    *,
    agent_canvas_runtime_factory: AgentCanvasRuntimeFactory | None = None,
) -> FastAPI:
    """Construct the HTTP application without touching persistence or media data."""

    resolved_settings = settings or get_settings()
    application = FastAPI(
        title=resolved_settings.app_name,
        version=resolved_settings.app_version,
        lifespan=_lifespan(
            resolved_settings,
            runtime_factory=agent_canvas_runtime_factory,
            settings_provider=_settings_provider(settings),
        ),
    )
    trace_session = agent_model_trace_session_from_environment()
    if trace_session is not None:
        application.state.agent_model_trace_session = trace_session

    application.add_middleware(
        LocalOriginMiddleware, allowed_origins=resolved_settings.local_settings_allowed_origins
    )

    if settings is not None:
        application.dependency_overrides[get_settings] = lambda: resolved_settings
    application.mount(
        "/media",
        ProtectedMediaFiles(directory=resolved_settings.media_data_dir, check_dir=False),
        name="media",
    )
    application.add_exception_handler(V2PersistenceError, v2_persistence_exception_handler)
    application.include_router(api_v1_router, prefix="/api/v1")
    application.include_router(api_v2_router, prefix="/api/v2")
    application.include_router(internal_agent_router)
    application.include_router(internal_model_calls_router)
    return application


def _settings_provider(explicit: Settings | None) -> Callable[[], Settings]:
    """Return the settings source background cycles re-read on every cycle.

    Without explicit settings the process settings are used, which the API
    space refreshes when a credential is saved, so keys saved after startup
    reach background recovery without a restart.
    """

    if explicit is None:
        return get_settings
    return lambda: explicit


def _lifespan(
    settings: Settings,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
    settings_provider: Callable[[], Settings] | None = None,
) -> Callable[[FastAPI], AsyncIterator[None]]:
    """Build a lifespan hook that gates V2 recovery on verified persistence."""

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        try:
            application.state.v2_persistence_state = PersistenceBootstrapService(
                settings
            ).bootstrap()
            trace_session = getattr(application.state, "agent_model_trace_session", None)
            if getattr(trace_session, "mode", None) == "replay":
                bundle = getattr(trace_session, "replay_bundle", None)
                if bundle is None:
                    raise RuntimeError("acceptance_model_trace_invalid")
                application.state.agent_model_replay_policy = AgentModelReplayPolicyService(
                    settings
                ).prepare(bundle)
        except V2PersistenceError as error:
            application.state.v2_persistence_state = PersistenceBootstrapFailure(
                code=error.code,
                message=str(error),
                stage=error.stage,
            )
            logger.error(
                "V2 persistence bootstrap failed: code=%s stage=%s",
                error.code,
                error.stage,
            )
            yield
            return

        coordinator = _create_asset_catalog_coordinator(settings)
        application.state.v2_asset_catalog_coordinator = coordinator
        coordinator.ensure_indexed()
        try:
            recovery_kwargs = (
                {"runtime_factory": runtime_factory} if runtime_factory is not None else {}
            )
            _recover_agent_canvas_chat_turns(settings, **recovery_kwargs)
            _recover_agent_canvas_continuations(settings, **recovery_kwargs)
            _recover_agent_canvas_executions(settings, **recovery_kwargs)
            _recover_agent_canvas_editing_exports(settings, **recovery_kwargs)
            provider_poll_stop = asyncio.Event()
            provider_poll_task = asyncio.create_task(
                _poll_agent_canvas_provider_tasks(
                    settings,
                    provider_poll_stop,
                    settings_provider=settings_provider,
                    **recovery_kwargs,
                )
            )
            continuation_poll_stop = asyncio.Event()
            continuation_poll_task = asyncio.create_task(
                _poll_agent_canvas_continuations(
                    settings,
                    continuation_poll_stop,
                    settings_provider=settings_provider,
                    **recovery_kwargs,
                )
            )
            default_export_stop = asyncio.Event()
            default_export_task = asyncio.create_task(
                _poll_agent_canvas_default_exports(
                    settings,
                    default_export_stop,
                    settings_provider=settings_provider,
                    **recovery_kwargs,
                )
            )
            brand_poll_stop = asyncio.Event()
            brand_poll_task = asyncio.create_task(
                _poll_brand_continuations(
                    settings, brand_poll_stop, settings_provider=settings_provider
                )
            )
            deletion_poll_stop = asyncio.Event()
            deletion_poll_task = asyncio.create_task(
                _poll_project_deletion_cleanup(settings, deletion_poll_stop)
            )
            guided_media_resume_poll_stop = asyncio.Event()
            guided_media_resume_poll_task = asyncio.create_task(
                _poll_agent_canvas_guided_media_resumes(
                    settings,
                    guided_media_resume_poll_stop,
                    settings_provider=settings_provider,
                    **recovery_kwargs,
                )
            )
            try:
                yield
            finally:
                default_export_stop.set()
                provider_poll_stop.set()
                continuation_poll_stop.set()
                guided_media_resume_poll_stop.set()
                brand_poll_stop.set()
                deletion_poll_stop.set()
                await default_export_task
                await provider_poll_task
                await continuation_poll_task
                await guided_media_resume_poll_task
                await brand_poll_task
                await deletion_poll_task
        finally:
            coordinator.shutdown()

    return lifespan


async def _poll_project_deletion_cleanup(settings: Settings, stop: asyncio.Event) -> None:
    """Retry durable deletion cleanup after restart or transient filesystem errors."""
    from app.services.agent_request_admission import drop_abandoned_remakes
    from app.services.project_permanent_deletion import ProjectPermanentDeletionService

    def recover() -> None:
        database = create_v2_database(settings.media_data_dir)
        try:
            drop_abandoned_remakes(database)
            ProjectPermanentDeletionService(database, settings.media_data_dir).recover_pending()
        finally:
            database.dispose()

    while not stop.is_set():
        try:
            await asyncio.to_thread(recover)
        except Exception as error:
            logger.error("Project deletion cleanup recovery failed: %s", failure_summary(error))
        try:
            await asyncio.wait_for(stop.wait(), timeout=30)
        except asyncio.TimeoutError:
            continue


async def _poll_brand_continuations(
    settings: Settings,
    stop: asyncio.Event,
    *,
    settings_provider: Callable[[], Settings] | None = None,
) -> None:
    """Independent bounded delivery lane; Brand model latency cannot block media recovery."""
    from app.services.brand_continuation import BrandContinuationWorker

    def recover(current: Settings) -> None:
        database = create_v2_database(current.media_data_dir)
        try:
            BrandContinuationWorker(database, settings=current).run_once()
        finally:
            database.dispose()

    while not stop.is_set():
        try:
            await asyncio.wait_for(
                stop.wait(), timeout=max(1, settings.v2_provider_task_poll_interval_seconds)
            )
            return
        except asyncio.TimeoutError:
            pass
        try:
            await asyncio.to_thread(recover, settings_provider() if settings_provider else settings)
        except Exception as error:
            logger.error("Brand continuation recovery cycle failed: %s", failure_summary(error))


def _recover_agent_canvas_chat_turns(
    settings: Settings,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
) -> None:
    """Resume durable queued Agent Canvas turns after process restart."""

    runtime = (runtime_factory or create_agent_canvas_runtime)(settings)
    try:
        runtime.commands.recover_applying_plans()
        runtime.conversations.reconcile_terminal_expert_activities()
        recover_agent_canvas_turns(runtime)
    finally:
        runtime.database.dispose()


def _recover_agent_canvas_executions(
    settings: Settings,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
) -> None:
    """Resume persisted non-terminal Agent Canvas scheduler memberships."""

    runtime = (runtime_factory or create_agent_canvas_runtime)(settings)
    try:
        runtime.runtime_repository.reconcile_cancelled_nodes(now=datetime.now(timezone.utc))
        if codex := getattr(runtime.provider_recovery, "codex", None):
            codex.sweep_handoffs()
        runtime.provider_recovery.recover_due_tasks()
        runtime.post_ready_effects.run_once()
        state_machine = AgentCanvasExecutionStateMachine()
        for execution in runtime.runtime_repository.list_active_executions():
            state_machine.reconcile(
                runtime.runtime_repository,
                execution.execution_id,
                now=execution.updated_at,
                workflows=runtime.workflows,
            )
        _resume_agent_canvas_executions(runtime)
    finally:
        runtime.database.dispose()


async def _poll_agent_canvas_continuations(
    settings: Settings,
    stop: asyncio.Event,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
    settings_provider: Callable[[], Settings] | None = None,
) -> None:
    interval = max(1, settings.v2_provider_task_poll_interval_seconds)
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
            continue
        except asyncio.TimeoutError:
            pass
        try:
            cycle_settings = settings_provider() if settings_provider else settings
            if runtime_factory is None:
                await asyncio.to_thread(_recover_agent_canvas_continuations, cycle_settings)
            else:
                await asyncio.to_thread(
                    _recover_agent_canvas_continuations,
                    cycle_settings,
                    runtime_factory=runtime_factory,
                )
        except Exception as error:  # noqa: BLE001 - later poll cycles must remain available.
            logger.error(
                "Agent Canvas continuation polling cycle failed: %s", failure_summary(error)
            )


def _recover_agent_canvas_continuations(
    settings: Settings,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
) -> None:
    concurrency = max(1, settings.agent_canvas_prompt_preparation_concurrency)
    recovery_kwargs = {"runtime_factory": runtime_factory} if runtime_factory is not None else {}
    with ThreadPoolExecutor(max_workers=concurrency) as executor:
        recoveries = [
            executor.submit(
                _recover_agent_canvas_prompt_preparations,
                settings,
                **recovery_kwargs,
            )
            for _ in range(concurrency)
        ]
        for recovery in recoveries:
            try:
                recovery.result()
            except BaseException as error:  # noqa: BLE001 - later slots must remain available.
                logger.error(
                    "Agent Canvas prompt-preparation recovery slot failed: %s",
                    failure_summary(error),
                )

    runtime = (runtime_factory or create_agent_canvas_runtime)(settings)
    try:
        runtime.continuation_worker.run_once()
        runtime.auto_run_dispatcher.run_once()
        recover_agent_canvas_turns(runtime)
    finally:
        runtime.database.dispose()


def _recover_agent_canvas_prompt_preparations(
    settings: Settings,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
) -> int:
    runtime = (runtime_factory or create_agent_canvas_runtime)(settings)
    try:
        prompt_preparation_worker = getattr(runtime, "prompt_preparation_worker", None)
        if prompt_preparation_worker is None:
            return 0
        cycle = prompt_preparation_worker.run_once()
        return int(getattr(cycle, "claimed", 0))
    finally:
        runtime.database.dispose()


async def _poll_agent_canvas_guided_media_resumes(
    settings: Settings,
    stop: asyncio.Event,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
    settings_provider: Callable[[], Settings] | None = None,
) -> None:
    """Recover durable media-confirmation resumes without delaying startup."""

    interval = max(1, settings.v2_provider_task_poll_interval_seconds)
    while not stop.is_set():
        try:
            cycle_settings = settings_provider() if settings_provider else settings
            if runtime_factory is None:
                await asyncio.to_thread(_recover_agent_canvas_guided_media_resumes, cycle_settings)
            else:
                await asyncio.to_thread(
                    _recover_agent_canvas_guided_media_resumes,
                    cycle_settings,
                    runtime_factory=runtime_factory,
                )
        except Exception as error:  # noqa: BLE001 - later poll cycles must remain available.
            logger.error(
                "Agent Canvas guided media resume polling cycle failed: %s",
                failure_summary(error),
            )
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except asyncio.TimeoutError:
            continue


def _recover_agent_canvas_guided_media_resumes(
    settings: Settings,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
) -> None:
    runtime = (runtime_factory or create_agent_canvas_runtime)(settings)
    try:
        runtime.guided_media_resume_worker.run_once()
    finally:
        runtime.database.dispose()


async def _poll_agent_canvas_provider_tasks(
    settings: Settings,
    stop: asyncio.Event,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
    settings_provider: Callable[[], Settings] | None = None,
) -> None:
    interval = max(1, settings.v2_provider_task_poll_interval_seconds)
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
            continue
        except asyncio.TimeoutError:
            pass
        try:
            cycle_settings = settings_provider() if settings_provider else settings
            if runtime_factory is None:
                await asyncio.to_thread(_recover_agent_canvas_provider_tasks, cycle_settings)
            else:
                await asyncio.to_thread(
                    _recover_agent_canvas_provider_tasks,
                    cycle_settings,
                    runtime_factory=runtime_factory,
                )
        except Exception as error:  # noqa: BLE001 - later poll cycles must remain available.
            logger.error("Agent Canvas provider polling cycle failed: %s", failure_summary(error))


def _resume_agent_canvas_executions(runtime: AgentCanvasRuntime) -> None:
    for execution in runtime.runtime_repository.list_active_executions():
        runtime.scheduler.resume(execution.execution_id)
    # The scheduler may just have finished the cancellation that held up a confirmation.
    for receipt in runtime.commands.recover_applying_plans(deferred_only=True):
        for execution_id in receipt.queued_execution_ids:
            runtime.scheduler.resume(execution_id)


def _recover_agent_canvas_provider_tasks(
    settings: Settings,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
) -> None:
    runtime = (runtime_factory or create_agent_canvas_runtime)(settings)
    try:
        runtime.provider_recovery.recover_due_tasks()
        runtime.post_ready_effects.run_once()
        _resume_agent_canvas_executions(runtime)
    finally:
        runtime.database.dispose()


async def _poll_agent_canvas_default_exports(
    settings: Settings,
    stop: asyncio.Event,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
    settings_provider: Callable[[], Settings] | None = None,
) -> None:
    """Poll durable automatic delivery independently of model and media generation."""

    def recover(cycle_settings: Settings) -> None:
        runtime = (runtime_factory or create_agent_canvas_runtime)(cycle_settings)
        try:
            completion = getattr(runtime, "guided_final_completion", None)
            if completion is not None:
                completion.reconcile_saved_editor_exports()
            worker = getattr(runtime, "editing_default_exports", None)
            if worker is not None:
                worker.run_once()
        finally:
            runtime.database.dispose()

    while not stop.is_set():
        cycle_settings = settings_provider() if settings_provider else settings
        try:
            await asyncio.to_thread(recover, cycle_settings)
        except Exception as error:
            logger.error(
                "Automatic default Editing export polling failed: %s", failure_summary(error)
            )
        try:
            await asyncio.wait_for(
                stop.wait(), timeout=max(1, cycle_settings.v2_provider_task_poll_interval_seconds)
            )
        except asyncio.TimeoutError:
            continue


def _recover_agent_canvas_editing_exports(
    settings: Settings,
    *,
    runtime_factory: AgentCanvasRuntimeFactory | None = None,
) -> None:
    """Resume persisted non-terminal Agent Canvas Editing exports."""

    runtime = (runtime_factory or create_agent_canvas_runtime)(settings)
    try:
        runtime.editing_exports.resume_active()
    finally:
        runtime.database.dispose()


def _create_asset_catalog_coordinator(settings: Settings) -> V2AssetCatalogCoordinator:
    """Create the local-catalog coordinator once for the application lifespan."""

    return V2AssetCatalogCoordinator(
        V2AssetCatalogService(
            data_dir=settings.media_data_dir,
            repository=V2AssetLibraryRepository(create_v2_database(settings.media_data_dir)),
            catalog_root=settings.v2_recommended_catalog_root,
        )
    )


app = create_app()
