import assert from "node:assert/strict";
import test from "node:test";

import { AdcraftError } from "../../adcraft/skills/adcraft/scripts/lib/errors.mjs";
import { findTool, invokeTool, TOOLS } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { validate } from "../../adcraft/skills/adcraft/scripts/lib/validate.mjs";

function input(verb, args) {
  return validate(findTool(`adcraft_${verb}`).inputSchema, args);
}

test("the CLI and MCP call budget aborts outstanding work even if a batch stalls", async () => {
  let operation;
  const stalled = { run: ctx => { operation = ctx.signal; return new Promise(() => {}); } };
  const caller = new AbortController();
  await assert.rejects(invokeTool(stalled, {}, options => options, { signal: caller.signal }, 20), { name: "TimeoutError" });
  assert.equal(operation.aborted, true);
  assert.equal(caller.signal.aborted, false);
});

function rejects(verb, args, pattern) {
  assert.throws(() => input(verb, args), (error) => {
    assert.ok(error instanceof AdcraftError);
    assert.equal(error.code, "invalid_arguments");
    assert.match(error.message, pattern);
    return true;
  });
}

test("the MCP catalog stays in the supported schema subset", () => {
  const allowed = new Set(["type", "properties", "enum", "default", "minimum", "maximum", "minLength", "maxLength",
    "items", "minItems", "maxItems", "required", "additionalProperties"]);
  function visit(schema) {
    for (const key of Object.keys(schema)) assert.ok(allowed.has(key), key);
    if (schema.items) visit(schema.items);
    for (const field of Object.values(schema.properties ?? {})) visit(field);
  }
  for (const tool of TOOLS) visit(tool.inputSchema);
});

test("every tool accepts a minimal input and applies its declared defaults", () => {
  function minimal(field) {
    if (field.enum) return field.enum[0];
    if (field.type === "object") return Object.fromEntries(field.required.map(key => [key, minimal(field.properties[key])]));
    if (field.type === "array") return [minimal(field.items)];
    return "x";
  }
  for (const { name, inputSchema: schema } of TOOLS) {
    const args = minimal(schema);
    const expected = { ...args };
    for (const [key, child] of Object.entries(schema.properties)) {
      if (Object.hasOwn(child, "default")) expected[key] = child.default;
    }
    assert.deepEqual(validate(schema, args), expected, name);
  }
});

test("the workbench accepts wire examples and requires all six abilities and explicit consent flags", async () => {
  const { readFile } = await import("node:fs/promises");
  const example = async name => JSON.parse(await readFile(
    new URL("../fixtures/codex/" + name + ".request.json", import.meta.url)));
  const { session_id, workflow_id, ...report } = await example("session-report");
  const { agent, request_key, ...plan } = await example("plan");
  assert.equal(workflow_id, "adwf_v2_example");
  assert.equal(agent.role, "main");
  assert.equal(agent.model, report.abilities.text.model);
  assert.equal((await example("claim")).own_file, false);
  assert.deepEqual((await example("submission")).contains_version_ids, []);
  assert.equal(input("plan", plan).items.length, 16);
  assert.deepEqual(input("plan", { ...plan, writer: agent }).writer, agent);
  rejects("plan", { ...plan, writer: { model: agent.model } }, /writer/);
  rejects("takeover", { ...report, workflow_id }, /workflow_id/);
  assert.equal(input("takeover", report).use_codex, false);
  rejects("takeover", { ...report, session_id }, /session_id/);
  rejects("takeover", { ...report, use_codex: "true" }, /use_codex/);
  rejects("executor", { executor: "provider", confirm_cost: "true" }, /confirm_cost/);
  rejects("plan", { ...plan, replace_finished: 1 }, /replace_finished/);
  delete report.abilities.video;
  rejects("takeover", report, /video/);
});

test("draw normalizes numeric strings and singleton references, preserving explicit false and zero", () => {
  const args = Object.freeze({
    prompt: "冰汽水", count: " 4 ", duration_seconds: "1.5e1", wait_seconds: "0", references: "汽水.png", open: false,
  });
  assert.deepEqual(input("draw", args), {
    prompt: "冰汽水", count: 4, duration_seconds: 15, wait_seconds: 0, references: ["汽水.png"], open: false,
    media: "image", save: true, confirm_cost: false,
  });
  assert.equal(args.count, " 4 ");
  assert.equal(args.references, "汽水.png");
});

test("rejects non-numeric, fractional integer and out-of-bounds values", () => {
  for (const count of ["", "  ", "0x2", "2s", "1e999", true, null, [], NaN, Infinity]) {
    rejects("draw", { prompt: "p", count }, /count.*number/);
  }
  rejects("draw", { prompt: "p", count: "2.5" }, /count.*integer/);
  rejects("draw", { prompt: "p", count: 0 }, /count.*1.*4/);
  rejects("draw", { prompt: "p", duration_seconds: 601 }, /duration_seconds.*1.*600/);
  rejects("wait", { wait_seconds: "46" }, /wait_seconds.*0.*45/);
  assert.equal(input("wait", { wait_seconds: 45 }).wait_seconds, 45);
});

test("a string or number cannot authorize payment, installation or overwriting", () => {
  for (const value of ["true", "false", 1, 0, null, {}]) {
    rejects("draw", { prompt: "p", confirm_cost: value }, /confirm_cost.*true.*false/);
    rejects("start", { install: value }, /install.*true.*false/);
    rejects("save", { overwrite: value }, /overwrite.*true.*false/);
  }
  assert.equal(input("run", { confirm_cost: true }).confirm_cost, true);
});

test("diagnostics identify the field, required value or allowed choices", () => {
  rejects("answer", {}, /pending_id.*required/);
  rejects("draw", { prompt: 42 }, /prompt.*string/);
  rejects("open", { page: "settings" }, /page.*canvas.*home.*models.*logs/);
  rejects("draw", { prompt: "p", aspect_ratio: "21:9" }, /aspect_ratio.*1:1.*16:9.*3:4/);
  rejects("draw", { prompt: "p", aspectRatio: "1:1" }, /aspectRatio.*unknown.*aspect_ratio/);
  for (const value of [null, [], false, "args"]) rejects("status", value, /arguments.*object/);
});

test("unknown prototype keys are rejected just like other additional properties", () => {
  for (const key of ["__proto__", "toString", "constructor"]) {
    rejects("status", { [key]: true }, /unknown/);
  }
});

test("list bounds, item paths and independent output arrays", () => {
  rejects("upload", { paths: [] }, /paths.*1.*10/);
  rejects("upload", { paths: Array(11).fill("a") }, /paths.*1.*10/);
  rejects("upload", { paths: {} }, /paths.*list/);
  rejects("upload", { paths: ["a", 1] }, /paths\[1\].*string/);
  rejects("upload", { paths: ["a", ""] }, /paths\[1\].*at least 1 character\./);
  const paths = Object.freeze(["照片 1.jpg", "照片 2.jpg"]);
  const result = input("upload", { paths });
  assert.deepEqual(result.paths, paths);
  assert.notEqual(result.paths, paths);
});

test("string lengths count Unicode code points", () => {
  const name = "𠮷".repeat(120);
  assert.equal(input("new_project", { name }).name, name);
  rejects("new_project", { name: "" }, /name.*1.*120/);
  rejects("new_project", { name: name + "a" }, /name.*120/);
  rejects("new_project", { name, description: "a".repeat(2001) }, /description.*at most 2000 characters/);
});
