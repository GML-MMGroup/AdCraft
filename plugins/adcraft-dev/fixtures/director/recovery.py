"""Reproduce a failed handoff after an applied edit and a stale provider retry."""
from contextlib import redirect_stdout
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

import gateway
from app.services.pi_agent_runtime_client import PiAgentRuntimeError


class RecoveryGateway(gateway.GuidedGateway):
    revision_failed = False

    def run_capability(self, **kwargs):
        if kwargs["request_identity"].startswith("proposal-revision:") and not self.revision_failed:
            self.revision_failed = True
            raise PiAgentRuntimeError("agent_provider_timeout", "The provider timed out.", retryable=True)
        return super().run_capability(**kwargs)

    def classify_turn_intent(self, context, *, turn_id):
        if context.user_input.startswith("Separate task"):
            return gateway.TurnIntentDecisionV2(
                mode="targeted_authoring", objective=context.user_input,
                requested_capability="product_design", response_locale="en",
            )
        if context.user_input.startswith("Timeout"):
            raise PiAgentRuntimeError("agent_provider_timeout", "The provider timed out.", retryable=True)
        return super().classify_turn_intent(context, turn_id=turn_id)


if __name__ == "__main__":
    output = sys.stdout
    with TemporaryDirectory() as temp, redirect_stdout(sys.stderr), patch.object(gateway, "GuidedGateway", RecoveryGateway):
        gateway.serve(Path(temp), output)
