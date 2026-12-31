import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { sha } from "../codex-canvas.mjs";
import { codexMock, media } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id, workflow_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const report = { abilities, agent_model, open: false };
const agent = example("claim.request").agent;

function thread(call, threadId, modern = true) {
  const meta = { threadId };
  if (modern) {
    meta["io.modelcontextprotocol/protocolVersion"] = "2026-07-28";
    meta["io.modelcontextprotocol/clientCapabilities"] = {};
  }
  return (verb, args) => call(verb, { project_id, ...args }, meta);
}

for (const modern of [true, false]) {
  test((modern ? "modern" : "legacy") + " threads cannot claim, report or submit for another conversation", async t => {
    const mock = await codexMock(t);
    const call = await mock.connect();
    const a = thread(call, "alpha", modern);
    const b = thread(call, "beta", modern);
    const first = success("takeover", await a("takeover", report));
    const run = success("draw", await a("draw", { prompt: "A bowl", save: false, open: false }));
    const request = run.next[0].arguments;
    const [work] = success("claim", await a("claim", request)).claims;
    const { task_id } = work;
    const file = join(work.out, "reviewed.png");
    await writeFile(file, media.image);
    const input = { task_id, file, file_sha256: sha(media.image), method: "native_tool", tool: "test", agent, review_note: "Checked." };
    const denied = await b("claim", request);
    assert.equal(denied.error?.code, "codex_ability_unchecked");
    assert.ok(!(await b("report", { task_id, stage: "checking" })).ok);
    assert.ok(!(await b("submit", input)).ok);
    assert.equal(mock.requests.filter(r => r.path.endsWith("/claim")).length, 1);
    assert.equal(mock.submissions.length, 0);
    const observed = success("tasks", await b("tasks"));
    assert.ok(!observed.recovery.some(r => r.folder === work.folder));
    const second = success("takeover", await b("takeover", { ...report, agent_model: { used: "second" } }));
    assert.notEqual(second.session_id, first.session_id);
    assert.ok(!(await b("claim", request)).ok);
    assert.ok(!(await b("submit", input)).ok);
    success("submit", await a("submit", input));
    assert.equal(mock.submissions.length, 1);
    const replay = await thread(call, "unchecked", modern)("submit", input);
    assert.equal(replay.error?.code, "codex_ability_unchecked");
    assert.equal(mock.submissions.length, 1);
    assert.ok(mock.requests.filter(r => r.path === "/codex/sessions" && r.method === "POST")
      .every(r => r.body.workflow_id === workflow_id));
    await call.close();
    assert.ok([...mock.sessions.values()].every(s => !s.connected));
  });
}

test("connection identity survives anonymous calls while eviction ends only the oldest thread", async t => {
  const mock = await codexMock(t);
  const call = await mock.connect();
  const anon = thread(call);
  const first = success("takeover", await anon("takeover", report));
  const legacy = success("takeover", await call("takeover", { project_id, ...report }));
  assert.equal(legacy.session_id, first.session_id);
  const oldest = success("takeover", await thread(call, "oldest")("takeover", report));
  for (let i = 0; i < 128; i++) success("tasks", await thread(call, String(i))("tasks"));
  const again = success("takeover", await anon("takeover", report));
  assert.equal(again.session_id, first.session_id);
  assert.equal(mock.sessions.get(oldest.session_id).connected, false);
  assert.equal(mock.sessions.get(first.session_id).connected, true);
});
