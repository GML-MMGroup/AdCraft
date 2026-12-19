import { describe, expect, it } from "vitest";

import { classifyAgentTransportFailure } from "../src/operation-recovery.js";

describe("classifyAgentTransportFailure", () => {
  it("treats Volcengine Ark AccountOverdueError as a billing failure", () => {
    expect(classifyAgentTransportFailure({ status: 403, code: "AccountOverdueError" }).code)
      .toBe("agent_provider_insufficient_balance");
    expect(
      classifyAgentTransportFailure({ status: 403, error: { code: "AccountOverdueError" } }).code,
    ).toBe("agent_provider_insufficient_balance");
  });

  it("keeps other 403 permission errors as transport failures", () => {
    expect(classifyAgentTransportFailure({ status: 403, code: "AccessDenied" }).code)
      .toBe("agent_provider_transport_failed");
  });
});
