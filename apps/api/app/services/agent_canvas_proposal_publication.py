"""Deterministic worker for accepted Agent Canvas Proposal options."""

from __future__ import annotations

from collections.abc import Callable
import logging

from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_materialization import (
    CapabilityMaterializationExecutionResultV1,
    ProposalPublicationEnvelopeV1,
)
from app.services.pi_agent_runtime_client import PiAgentRuntimeError


_LOGGER = logging.getLogger(__name__)
_MAX_PUBLICATION_ATTEMPTS = 3


class ProposalPublicationSuperseded(Exception):
    """An accepted option needs a fresh plan before its first commit."""


class ProposalPublicationRunner:
    """Publish visible Drafts from one frozen concise Proposal option."""

    def __init__(
        self,
        *,
        publisher: Callable[[ProposalPublicationEnvelopeV1, None, Callable[[], None]], str | None],
    ) -> None:
        self._publisher = publisher

    def execute(
        self,
        envelope: ProposalPublicationEnvelopeV1,
        *,
        lease_guard: Callable[[], None],
    ) -> CapabilityMaterializationExecutionResultV1:
        try:
            for _ in range(_MAX_PUBLICATION_ATTEMPTS):
                lease_guard()
                try:
                    node_id = self._publisher(envelope, None, lease_guard)
                    break
                except ProposalPublicationSuperseded:
                    continue
            else:
                raise _publication_error(proposal_retryable=True)
        except (PiAgentRuntimeError, V2PersistenceError):
            raise
        except Exception as error:  # noqa: BLE001 - transaction boundary normalization.
            _LOGGER.exception(
                "Proposal publication failed unexpectedly: materialization_id=%s "
                "workflow_id=%s capability_id=%s error_type=%s",
                envelope.materialization_id,
                envelope.workflow_id,
                envelope.capability_id,
                type(error).__name__,
            )
            raise _publication_error(proposal_retryable=False) from error
        return CapabilityMaterializationExecutionResultV1(
            materialization_id=envelope.materialization_id,
            node_id=node_id,
            repaired=False,
        )


def _publication_error(*, proposal_retryable: bool) -> V2PersistenceError:
    return V2PersistenceError(
        "proposal_publication_failed",
        "Proposal publication failed.",
        stage="proposal_publication",
        details={"retryable": False, "proposal_retryable": proposal_retryable},
    )
