import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { chat, readDirector } from "../../adcraft/skills/adcraft/scripts/lib/ops/director.mjs";
import { wait } from "../../adcraft/skills/adcraft/scripts/lib/ops/canvas.mjs";

const origin = process.env.ADCRAFT_TEST_URL;

test("live director and adcraft_wait share the same conversation and preserve the complete message", {
  skip: !origin && "Set ADCRAFT_TEST_URL to the throwaway fake instance",
}, async t => {
  const api = new ApiClient({ origin, signal: t.signal });
  const health = (await api.get("/api/v2/health")).data;
  assert.equal(health.service, "AdCraft");
  assert.equal(health.mode, "mock", "Use the fake test agent for this test.");
  const ctx = {
    getApi: async () => api, getEndpoints: async () => ({ api: api.origin, web: null }),
    session: { project: null, lastNodeIds: [] }, state: { remember: async () => {} },
    progress() {}, signal: t.signal, openBrowser: () => assert.fail("Tests must never launch a browser"),
  };
  const message = "  Describe the workflow.\nKeep 冰咖啡 = café as written.  ";
  const { data: start } = await chat(ctx, { message, open: false, wait_seconds: 0 });
  const { project } = start;
  let reply = start;
  if (start.state === "working") {
    assert.ok(start.turn_id);
    reply = (await wait(ctx, { ...start.next[0].arguments, wait_seconds: 10 })).data;
  }
  assert.equal(reply.state, "ready");
  const path = `/api/v2/workflows/${project.workflow_id}/chat/timeline`;
  const { data: { items } } = await api.get(path);
  const original = items.find(i => i.speaker === "user");
  assert.equal(original.content, message);
  const expected = items.filter(i => i.speaker === "adcraft_video_agent").map(i => i.content).join("\n\n");
  assert.ok(expected.length);
  assert.equal(reply.reply, expected);
  if (start.state === "ready") {
    const { data } = await wait(ctx, { project_id: project.id, turn_id: original.metadata.turn_id, wait_seconds: 5 });
    assert.equal(data.reply, expected);
  }
  assert.equal((await readDirector(ctx, project)).reply, expected);
  assert.equal(reply.pending, null);
  t.diagnostic(`${project.id} returned ${reply.state} with reply "${expected}"`);
});
