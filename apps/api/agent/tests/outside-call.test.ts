import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { ModelAdmission, modelClient } from "../src/model-client.js";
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
      expect(typeof init?.body).toBe("string");
    }
  },
);

it("reaches a provider that redirects, as part of the permitted request", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/old/chat/completions") {
      response.writeHead(307, { location: "/new/chat/completions" }).end();
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: request.url } }] }));
    }
  });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  try {
    const admitOutsideCall = vi.fn(async () => {});
    const client = modelClient({
      admission: new ModelAdmission({ admitOutsideCall }, "run"),
      apiKey: "fixture",
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/old`,
    });
    const answer = await client.chat.completions.create({ model: "fixture", messages: [] });
    expect(answer.choices[0]?.message.content).toBe("/new/chat/completions");
    expect(admitOutsideCall).toHaveBeenCalledOnce();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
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

const networkModule = /^(?:(?:node:)?(?:https?|net|tls)|undici|openai|@earendil-works\/(?:pi-ai\/api|pi-agent-core))(?:\/|$)/;
const guardedImport = "@earendil-works/pi-ai";
const globalTransport = /^(?:fetch|WebSocket|EventSource)$/;

function importedModule(node: ts.CallExpression): string | undefined {
  const specifier = node.arguments[0];
  if (!specifier || !ts.isStringLiteralLike(specifier)) return;
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require")) return specifier.text;
}

function networkSites(code: string): string[] {
  const sites: string[] = [];
  const source = ts.createSourceFile("agent.ts", code, ts.ScriptTarget.Latest, true);
  const transports = new Set(["fetchImpl", "dispatch", "OpenAI", "modelClient", "piClient"]);

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.isTypeOnly) continue;
    const bindings = clause?.namedBindings;
    const guardedClient = module === "./model-client.js";
    if (!guardedClient && !networkModule.test(module) && module !== guardedImport) continue;
    if (clause?.name || !bindings || ts.isNamespaceImport(bindings)) {
      sites.push(module);
      if (clause?.name) remember(clause.name);
      if (bindings && ts.isNamespaceImport(bindings)) remember(bindings.name);
    }
    if (bindings && ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (spec.isTypeOnly) continue;
        const name = (spec.propertyName ?? spec.name).text;
        if (module === guardedImport && !/^(?:stream|complete)(?:Simple)?$/.test(name)) continue;
        if (guardedClient && !/^(?:modelClient|piClient)$/.test(name)) continue;
        if (!guardedClient) sites.push(module + "." + name);
        remember(spec.name);
      }
    }
  }

  // Follow the receiver, so a new method on an existing client needs no method-name rule.
  function usesTransport(node: ts.Expression): boolean {
    if (ts.isIdentifier(node)) return globalTransport.test(node.text) || transports.has(node.text);
    if (ts.isCallExpression(node) && networkModule.test(importedModule(node) ?? "")) return true;
    if (ts.isAwaitExpression(node)) {
      // A completed method call yields response data. Keep tracking imported factories.
      const value = node.expression;
      return (!ts.isCallExpression(value) ||
        (ts.isIdentifier(value.expression) && !/^fetch(?:Impl)?$/.test(value.expression.text)) ||
        value.expression.kind === ts.SyntaxKind.ImportKeyword) && usesTransport(value);
    }
    if (ts.isConditionalExpression(node)) return usesTransport(node.whenTrue) || usesTransport(node.whenFalse);
    if (ts.isBinaryExpression(node)) return usesTransport(node.left) || usesTransport(node.right);
    if (ts.isPropertyAccessExpression(node) &&
        (/^(?:#fetch|fetchImpl)$/.test(node.name.text) || globalTransport.test(node.name.text))) return true;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ||
        ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isParenthesizedExpression(node) ||
        ts.isNonNullExpression(node) || ts.isAsExpression(node)) return usesTransport(node.expression);
    return false;
  }

  function remember(name: ts.BindingName): void {
    if (ts.isIdentifier(name)) transports.add(name.text);
    else for (const item of name.elements) if (ts.isBindingElement(item)) remember(item.name);
  }

  function visit(node: ts.Node): void {
    const parent = node.parent;
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isStringLiteralLike(node) && (networkModule.test(node.text) || node.text === guardedImport) &&
        (ts.isExportDeclaration(parent) || ts.isExternalModuleReference(parent) ||
          (ts.isCallExpression(parent) && importedModule(parent)))) {
      sites.push(node.text);
    }
    if (ts.isIdentifier(node) && globalTransport.test(node.text) &&
        !((ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.name === node)) {
      sites.push(node.text);
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) &&
        globalTransport.test(node.argumentExpression.text)) {
      sites.push(node.argumentExpression.text);
    }
    if (ts.isVariableDeclaration(node) && node.initializer && usesTransport(node.initializer)) {
      remember(node.name);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left) && usesTransport(node.right)) remember(node.left);
    if (ts.isCallExpression(node)) {
      for (const arg of node.arguments) {
        if ((ts.isIdentifier(arg) || ts.isPropertyAccessExpression(arg) || ts.isElementAccessExpression(arg)) &&
            usesTransport(arg)) sites.push("passed " + arg.getText());
      }
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && usesTransport(node.expression)) {
      const target = node.expression;
      const method = ts.isPropertyAccessExpression(target) ? target.name.text :
        ts.isElementAccessExpression(target) ? target.argumentExpression.getText() :
        ts.isIdentifier(target) ? target.text : "indirect";
      sites.push((ts.isNewExpression(node) ? "new " : "call ") + method);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Agent") {
      sites.push(node.getText().includes("streamFn:") ? "Agent with streamFn" : "unguarded Agent");
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "withOptions") sites.push("withOptions");
    ts.forEachChild(node, visit);
  }
  visit(source);
  return sites.sort();
}

it.each([
  ["model-client.ts", "getGlobalDispatcher().dispatch(options, handler);", "return new OpenAI("],
  ["model-client.ts", "if (dispatcher) dispatcher.request(options);", "return new OpenAI("],
  ["model-client.ts", "if (dispatcher) dispatcher['pipeline'](options, handler);", "return new OpenAI("],
  ["model-client.ts", "if (dispatcher) { const { stream: write } = dispatcher; write(options, factory); }", "return new OpenAI("],
  ["provider-conformance.ts", "httpRequest(endpoint);", "const call = request("],
  ["provider-conformance.ts", "request(endpoint);", "const call = request("],
  ["pi-structured-transport.ts", "client.chat.completions.create(body);", "const stream = await client.chat."],
  ["pi-model-adapter.ts", "await agent.prompt(userPrompt);", "await agent.prompt(userPrompt);"],
  ["python-internal-client.ts", "this.#fetch(url);", "const response = await this.#fetch("],
] as const)("detects another use of an existing transport in %s: %s", (path, send, anchor) => {
  const code = readFileSync(new URL("../src/" + path, import.meta.url), "utf8");
  expect(code).toContain(anchor);
  expect(networkSites(code.replace(anchor, send + "\n" + anchor))).not.toEqual(networkSites(code));
});

it.each([
  ['import { getGlobalDispatcher as dispatcher } from "undici";', 'Reflect.apply(dispatcher, null, []).request(options);'],
  ['const { request: send } = require("node:https");', "send(endpoint);"],
  ['const net = await import("node:net");', 'net.createConnection(options);'],
  ['import { modelClient as create } from "./model-client.js";', 'create(settings).post(url);'],
  ['import { request as send } from "node:https";', 'urls.forEach(send);'],
  ['import { getGlobalDispatcher } from "undici"; let d; d = getGlobalDispatcher();', "d.dispatch(options, handler);"],
  ['import { getGlobalDispatcher } from "undici"; const d = await getGlobalDispatcher();', "d.dispatch(options, handler);"],
  ["const options = {};", "options.fetchImpl?.(url);"],
] as const)("counts repeated calls through an aliased transport in %s", (setup, send) => {
  expect(networkSites(setup + send + send)).not.toEqual(networkSites(setup + send));
});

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
  const piStream = ["call piClient", "call stream", "call result"];
  const reviewed: Record<string, string[]> = {
    "model-client.ts": [
      "@earendil-works/pi-ai/api/openai-completions.withClient",
      "openai", "new OpenAI", "undici.getGlobalDispatcher", "fetch", "fetch", "fetch",
      "call compose", "call dispatch", "call fetch", "call getGlobalDispatcher", "call withClient", "call modelClient",
    ],
    "pi-model-adapter.ts": [
      "@earendil-works/pi-agent-core.Agent", "Agent with streamFn", "new Agent",
      "call abort", "call abort", "call subscribe", "call unsubscribe", "call prompt", "call piClient", "call streamSimple",
    ],
    "pi-structured-transport.ts": ["call modelClient", "call create", "call create"],
    "remake-script.ts": piStream,
    "remake-vision.ts": piStream,
    "python-internal-client.ts": ["fetch", "call fetchImpl", ...Array(5).fill("call #fetch")],
    "server.ts": ["node:http.createServer", "call createServer", "call on"],
    "provider-conformance.ts": [
      "node:http.request", "node:https.request", "call request", "call destroy", "call end", "call on", "call once",
    ],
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
