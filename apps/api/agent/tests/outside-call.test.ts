import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { PiModelAdapter } from "../src/pi-model-adapter.js";
import { PiStructuredTransportRouter } from "../src/pi-structured-transport.js";
import { PythonInternalClient } from "../src/python-internal-client.js";
import { adapterCredential, adapterRoutingRequest, arkToolCallResponse } from "./adapter-fixtures.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const refused = () => Response.json({ detail: { code: "codex_executor_active" } }, { status: 409 });
const accepted = { intent: "ordinary_conversation" };
const reply = (content = JSON.stringify(accepted)) =>
  Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });

function fixture(kind: string, switchOnSend: boolean) {
  const tool = kind === "streamed tool continuation";
  const fallback = kind === "capability fallback";
  const retry = kind === "transport retry";
  const base = adapterCredential(tool ? "streamed_tool_call" :
    fallback ? "non_streaming_json_schema" :
    kind === "streaming" ? "streaming_json_object" : "non_streaming_json_object");
  const modelRef = fallback ? "openrouter:openai/gpt-5.6-sol" : base.model_ref;
  const request = adapterRoutingRequest(modelRef);
  const extraPolicy = retry
    ? { recovery_mode: "transport_retry_or_structured_repair" as const, transport_retry_limit: 1 }
    : {};
  const credential = {
    ...base,
    base_url: "https://provider.invalid",
    source_kind: "provider",
    trace_mode: "disabled",
    model_ref: modelRef,
    ...(fallback ? {
      model_id: "openai/gpt-5.6-sol",
      provider: "openrouter",
      openrouter_routing: {
        routing_policy_id: "openrouter-openai-only-v1",
        routing_policy_digest: "sha256:" + "1".repeat(64),
        provider_only: ["openai"],
        require_parameters: true, allow_fallbacks: false,
      },
    } : {}),
    execution_policy: {
      ...base.execution_policy, model_ref: modelRef,
      json_object_fallback_certified: fallback,
      ...extraPolicy,
    },
  };
  const history: string[] = [];
  const admission = vi.fn(async () =>
    switchOnSend && history.includes("send") ? refused() : Response.json({ allowed: true }));
  const python = new PythonInternalClient({
    baseUrl: "https://internal.invalid", internalToken: "fixture",
    fetchImpl: async (url, init) => {
      if (String(url).includes("agent-runtime-config")) return Response.json(credential);
      expect(String(url)).toBe("https://internal.invalid/internal/v1/agent-runs/" + request.run_id + "/outside-call");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({ authorization: "Bearer fixture" });
      expect(init?.body).toBeUndefined();
      history.push("admit");
      return admission();
    },
  });
  vi.spyOn(python, "recordWorkflowModelCall").mockResolvedValue();
  const executeTool = vi.spyOn(python, "executeTool").mockImplementation(async call => ({
    protocol_version: "1",
    run_id: call.run_id,
    tool_call_id: call.tool_call_id,
    ...(tool && history.filter(event => event === "send").length === 1
      ? { status: "failed" as const, error_code: "agent_structured_output_invalid", result: { repair_allowed: true } }
      : { status: "completed" as const, result: { accepted: true, value: accepted } }),
  }));
  const send = vi.fn<typeof fetch>().mockImplementation(async () => {
    const first = !history.includes("send");
    history.push("send");
    if (tool) return arkToolCallResponse(accepted);
    if (!first) return reply();
    if (fallback) return Response.json({ error: { code: "json_schema_unsupported" } }, { status: 400 });
    if (retry) throw new DOMException("Request timed out", "TimeoutError");
    if (kind === "SDK retry") return Response.json({ error: {} }, { status: 503 });
    return reply("invalid JSON");
  });
  vi.stubGlobal("fetch", send);
  const adapter = new PiModelAdapter(python, new PiStructuredTransportRouter({ sleep: async () => {} }));
  const run = () => adapter.run(
    { ...request, policy: { ...request.policy!, ...extraPolicy } },
    new AbortController().signal, async () => {},
  );
  return { history, send, admission, executeTool, run };
}

it.each(["structured repair", "capability fallback", "transport retry", "streamed tool continuation"])(
  "rechecks the physical %s after switching and admits both calls when still on provider",
  async kind => {
    const switched = fixture(kind, true);
    const result = await switched.run().catch(error => error);
    expect(switched.send).toHaveBeenCalledOnce();
    expect(switched.history).toEqual(["admit", "send", "admit"]);
    expect(result).toMatchObject({ code: "codex_executor_active", retryable: false, modelSubmissions: 1 });
    expect(switched.executeTool).toHaveBeenCalledTimes(kind === "streamed tool continuation" ? 1 : 0);

    const provider = fixture(kind, false);
    await expect(provider.run()).resolves.toMatchObject(accepted);
    expect(provider.history).toEqual(["admit", "send", "admit", "send"]);
    for (const [, init] of provider.send.mock.calls) {
      expect(init?.redirect).toBe("error");
      expect(typeof init?.body).toBe("string");
    }
  },
);

it.each([true, false])("admits each SDK retry when switching is %s", async switched => {
  const { run, history, send } = fixture("SDK retry", switched);
  vi.useFakeTimers();
  const request = OpenAI.prototype.request;
  vi.spyOn(OpenAI.prototype, "request").mockImplementationOnce(function(this: OpenAI, options) {
    return request.call(this, options, 2);
  });
  const result = run().catch(error => error);
  await vi.advanceTimersByTimeAsync(2000);
  if (switched) {
    expect(await result).toMatchObject({ code: "codex_executor_active", modelSubmissions: 1 });
    expect(send).toHaveBeenCalledOnce();
    expect(history).toEqual(["admit", "send", "admit"]);
  } else {
    expect(await result).toMatchObject(accepted);
    expect(history).toEqual(["admit", "send", "admit", "send"]);
  }
});

it.each(["streaming", "streamed tool continuation"])("blocks a first %s attempt", async kind => {
  const { run, send, admission } = fixture(kind, false);
  admission.mockResolvedValueOnce(refused());
  await expect(run()).rejects.toMatchObject({
    code: "codex_executor_active", modelSubmissions: 0, retryable: false,
  });
  expect(send).not.toHaveBeenCalled();
  expect(admission).toHaveBeenCalledOnce();
});

it.each([
  ["Codex", refused],
  ["unavailable", () => new Response(null, { status: 503 })],
  ["invalid", () => Response.json({ allowed: "true" })],
] as const)("fails closed on %s admission", async (_, response) => {
  const { run, admission, send } = fixture("structured repair", false);
  admission.mockResolvedValueOnce(response());
  await expect(run()).rejects.toMatchObject({ modelSubmissions: 0, retryable: false });
  expect(send).not.toHaveBeenCalled();
  expect(admission).toHaveBeenCalledOnce();
});

const networkModule = /^(?:(?:node:)?(?:https?|net|tls)|undici|openai|@earendil-works\/pi-ai\/api)(?:\/|$)/;
const guardedImport = "@earendil-works/pi-ai";

function networkSites(code: string): string[] {
  const sites: string[] = [];
  const source = ts.createSourceFile("agent.ts", code, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    const parent = node.parent;
    if (ts.isStringLiteralLike(node) && (networkModule.test(node.text) || node.text === guardedImport)) {
      if (ts.isImportDeclaration(parent)) {
        if (parent.importClause?.isTypeOnly) return;
        const bindings = parent.importClause?.namedBindings;
        if (parent.importClause?.name || !bindings || ts.isNamespaceImport(bindings)) {
          sites.push(node.text);
        }
        if (bindings && ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            const name = (spec.propertyName ?? spec.name).text;
            if (node.text !== guardedImport || /^(?:stream|complete)(?:Simple)?$/.test(name)) {
              if (!spec.isTypeOnly) sites.push(node.text + "." + name);
            }
          }
        }
      } else if (ts.isExportDeclaration(parent) || ts.isExternalModuleReference(parent) ||
          (ts.isCallExpression(parent) && /^(?:require|import)$/.test(parent.expression.getText()))) {
        sites.push(node.text);
      }
    }
    if (ts.isIdentifier(node) && /^(?:fetch|WebSocket|EventSource)$/.test(node.text) &&
        !ts.isTypeQueryNode(parent) &&
        !((ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.name === node)) {
      sites.push(node.text);
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) &&
        /^(?:fetch|WebSocket|EventSource)$/.test(node.argumentExpression.text)) {
      sites.push(node.argumentExpression.text);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === "OpenAI") sites.push("new OpenAI");
      if (node.expression.text === "Agent") {
        sites.push(node.getText().includes("streamFn:") ? "Agent with streamFn" : "unguarded Agent");
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "withOptions") sites.push("withOptions");
    ts.forEachChild(node, visit);
  }
  visit(source);
  return sites.sort();
}

it.each([
  'const opts = { fetch: fetch };',
  'import { request as post } from "undici";',
  'const tls = require("node:tls");',
  'await import("node:https");',
  'import * as net from "node:net";',
  'import { get } from "node:http";',
  'new WebSocket("wss://blocked.invalid");',
  'new EventSource("https://blocked.invalid");',
])("detects new agent network access in %s", code => {
  expect(networkSites(code)).not.toHaveLength(0);
});

it("keeps all SDK construction and Pi streaming in the guarded model client", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const reviewed: Record<string, string[]> = {
    "model-client.ts": [
      "@earendil-works/pi-ai/api/openai-completions.withClient",
      "openai", "new OpenAI", "undici.getGlobalDispatcher", "fetch", "fetch", "fetch",
    ],
    "pi-model-adapter.ts": ["Agent with streamFn"],
    "python-internal-client.ts": ["fetch"],
    "server.ts": ["node:http.createServer"],
    "provider-conformance.ts": ["node:http.request", "node:https.request"],
  };
  for (const path of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const code = readFileSync(join(src, path), "utf8");
    const reason = path + " changed network access. Route model sends through ModelAdmission in model-client.ts. " +
      "For other transports, document the guard and add a boundary test before updating the inventory.";
    if (path !== "provider-conformance.ts") {
      expect(code.match(/admission\s*:\s*["']conformance["']/g), reason).toBeNull();
    }
    expect(networkSites(code), reason).toEqual((reviewed[path] ?? []).sort());
  }
});
