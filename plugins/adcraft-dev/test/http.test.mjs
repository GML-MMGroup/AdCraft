import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { ApiClient, assertAllowedOrigin } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";

async function serve(t, handler) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request);
    handler(request, response, requests.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { api: new ApiClient({ origin }), origin, requests };
}

const json = (response, value, status = 200, headers = {}) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(value));
};

// Announce more than is sent, then drop the connection.
const cutOff = (response) => {
  response.writeHead(200, { "content-type": "application/json", "content-length": 100 });
  response.write('{"par', () => response.destroy());
};

// Node's built-in fetch ends the process with each of these sizes. Whether it does depends on how the
// last piece of the body lines up with its buffers, so a single round number can hide the problem.
test("a slow reader survives a server that closes the connection after a large body", async (t) => {
  const { api } = await serve(t, (request, response) => {
    const body = Buffer.alloc(Number(request.url.slice(1)), 7);
    response.writeHead(200, { "content-length": body.length, connection: "close" });
    response.end(body);
  });
  for (const size of [150_000, 300_000, 479_122, 1_000_003]) {
    const { data } = await api.get(`/${size}`, { as: "response" });
    let bytes = 0;
    const slow = new Writable({
      highWaterMark: 1024,
      write(chunk, encoding, done) {
        bytes += chunk.length;
        setTimeout(done, 2);
      },
    });
    await pipeline(Readable.fromWeb(data.body), slow);
    assert.equal(bytes, size);
    assert.equal((await api.get(`/${size}`, { as: "bytes" })).data.length, size);
  }
});

test("JSON edits send exact text and headers, and return the ETag", async (t) => {
  const { api } = await serve(t, async (request, response) => {
    const sent = Buffer.concat(await request.toArray()).toString("utf8");
    json(response, { method: request.method, url: request.url, headers: request.headers, sent }, 201, { etag: 'W/"7"' });
  });
  const { status, data, etag } = await api.patch("/api/v2/x", {
    query: { q: "冰 汽水&", skip: null }, json: { title: "柠檬 🍋\n" }, ifMatch: '"6"', idempotencyKey: "key-1",
  });
  assert.equal(status, 201);
  assert.equal(etag, 'W/"7"');
  assert.equal(new URL(data.url, "http://x").searchParams.get("q"), "冰 汽水&");
  assert.ok(!data.url.includes("skip"));
  assert.deepEqual(JSON.parse(data.sent), { title: "柠檬 🍋\n" });
  assert.equal(Number(data.headers["content-length"]), Buffer.byteLength(data.sent));
  assert.equal(data.headers["if-match"], '"6"');
  assert.equal(data.headers["idempotency-key"], "key-1");
});

test("a form upload keeps the file bytes, its Chinese name and the metadata", async (t) => {
  const file = Buffer.from(Array.from({ length: 200_000 }, (_, index) => (index * 31) & 255));
  const { api } = await serve(t, async (request, response) => {
    const body = Buffer.concat(await request.toArray());
    const form = await new Response(body, { headers: { "content-type": request.headers["content-type"] } }).formData();
    const part = form.get("file");
    const same = Buffer.from(await part.arrayBuffer()).equals(file);
    json(response, { name: part.name, type: part.type, same, metadata: form.get("metadata") });
  });
  const form = new FormData();
  form.append("file", new Blob([file], { type: "image/png" }), '产品 "主图".png');
  form.append("metadata", '{"title":"主图"}');
  const { data } = await api.post("/upload", { form, idempotencyKey: "upload-1" });
  assert.deepEqual(data, { name: '产品 "主图".png', type: "image/png", same: true, metadata: '{"title":"主图"}' });
});

test("an answer cut off half way is requested again only when repeating is safe", async (t) => {
  const flaky = (request, response, count) => (count === 1 ? cutOff(response) : json(response, { count }));
  const read = await serve(t, flaky);
  assert.deepEqual((await read.api.get("/x")).data, { count: 2 });

  const keyed = await serve(t, flaky);
  assert.deepEqual((await keyed.api.post("/x", { json: {}, idempotencyKey: "same" })).data, { count: 2 });
  assert.deepEqual(keyed.requests.map((request) => request.headers["idempotency-key"]), ["same", "same"]);

  const edit = await serve(t, flaky);
  await assert.rejects(edit.api.post("/x", { json: {} }), (error) => {
    assert.equal(error.code, "adcraft_unreachable");
    assert.equal(error.retryable, false);
    assert.match(error.message, /may or may not have been applied/);
    assert.match(error.hint, /adcraft_canvas/);
    return true;
  });
  await sleep(800);
  assert.equal(edit.requests.length, 1);
});

test("a stopped service is reported as such, and an edit is sent once it is back", async (t) => {
  const reserved = net.createServer().listen(0, "127.0.0.1");
  await once(reserved, "listening");
  const { port } = reserved.address();
  reserved.close();
  await once(reserved, "close");
  const api = new ApiClient({ origin: `http://127.0.0.1:${port}` });
  await assert.rejects(api.post("/x", { json: {} }), { code: "adcraft_unreachable", retryable: true, hint: /adcraft_start/ });

  const edit = api.post("/x", { json: {} });
  await sleep(60);
  const server = http.createServer((request, response) => json(response, { ok: true })).listen(port, "127.0.0.1");
  t.after(() => server.close());
  assert.deepEqual((await edit).data, { ok: true });
});

test("time limits and cancellation also apply while a body is being read", async (t) => {
  const { api, requests } = await serve(t, (request, response) => {
    if (request.url === "/silent") return;
    response.writeHead(200, { "content-type": "application/json" });
    response.write("{");
  });
  for (const path of ["/silent", "/stalled"]) {
    await assert.rejects(api.get(path, { timeoutMs: 80 }), { code: "timeout", retryable: true });
    await assert.rejects(api.post(path, { json: {}, timeoutMs: 80 }), { code: "timeout", retryable: false });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(api.get(path, { signal: controller.signal }), { code: "cancelled" });
  }
  const before = requests.length;
  await assert.rejects(api.get("/silent", { signal: AbortSignal.abort() }), { code: "cancelled" });
  assert.equal(requests.length, before);
});

test("redirects are refused, empty answers are accepted and server errors keep their code", async (t) => {
  const { api, requests } = await serve(t, (request, response) => {
    if (request.url === "/moved") response.writeHead(307, { location: "/elsewhere" }).end();
    else if (request.url === "/empty") response.writeHead(204).end();
    else if (request.url === "/html") response.end("<html>");
    else if (request.url === "/fields") json(response, { detail: [{ loc: ["body", "title"], msg: "Too long" }] }, 422);
    else json(response, { detail: { code: "workflow_revision_conflict", message: "Stale." } }, 412);
  });
  await assert.rejects(api.post("/moved", { json: {} }), { status: 307 });
  assert.deepEqual(requests.map((request) => request.url), ["/moved"]);
  assert.deepEqual(await api.get("/empty").then(({ status, data }) => [status, data]), [204, null]);
  await assert.rejects(api.get("/html"), { code: "unexpected_response" });
  await assert.rejects(api.get("/fields"), { code: "invalid_request", message: "title: Too long" });
  await assert.rejects(api.patch("/stale", { json: {} }), { code: "workflow_revision_conflict", retryable: true });
});

test("only local addresses are allowed unless the user opted in", () => {
  for (const address of ["http://localhost:5189", "http://127.0.0.1:1/path", "http://[::1]:8000"]) {
    assert.equal(assertAllowedOrigin(address), new URL(address).origin);
  }
  for (const address of ["http://192.168.1.2", "http://127.0.0.1.example.com", "https://example.com"]) {
    assert.throws(() => assertAllowedOrigin(address), { code: "remote_not_allowed" });
    assert.equal(assertAllowedOrigin(address, { allowRemote: true }), new URL(address).origin);
  }
  for (const address of ["file:///etc/passwd", "http://user:pw@127.0.0.1", "nonsense"]) {
    assert.throws(() => assertAllowedOrigin(address), { code: "invalid_url" });
  }
});
