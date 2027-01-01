import { once } from "node:events";
import { createServer, request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { checkOrigin, testUrl } from "./harness.mjs";

async function forward(req, origin) {
  // Never resolve the request path against an arbitrary host or follow redirects.
  const upstream = request({
    hostname: origin.hostname, port: origin.port, method: req.method, path: req.url,
    headers: { ...req.headers, host: origin.host, "accept-encoding": "identity", connection: "close" },
    signal: AbortSignal.timeout(16_000),
  });
  req.pipe(upstream);
  const [reply] = await once(upstream, "response");
  const chunks = [];
  for await (const chunk of reply) chunks.push(chunk);
  const headers = { ...reply.headers };
  delete headers["transfer-encoding"];
  delete headers.connection;
  return { status: reply.statusCode, headers, body: Buffer.concat(chunks) };
}

async function listen(server) {
  for (let port = 15305; port <= 15309; port++) {
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      return "http://127.0.0.1:" + port;
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
    }
  }
  throw new Error("All fault proxy ports are in use");
}

export function json(status, value) {
  return { status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(value)) };
}

// A rule can reject a request before forwarding, or alter the answer *after* the real transaction commits.
export async function faultProxy(t) {
  const origin = new URL(checkOrigin(testUrl));
  const calls = [];
  const failures = [];
  const proxy = { calls, rule: () => null, hits: 0 };
  const server = createServer(async (req, res) => {
    try {
      const call = {
        method: req.method, path: req.url.split("?")[0], key: req.headers["idempotency-key"],
        etag: req.headers["if-match"],
      };
      calls.push(call);
      const fault = await proxy.rule(call);
      if (fault) proxy.hits++;
      if (fault?.reply) req.resume();
      const reply = fault?.reply ?? await forward(req, origin);
      call.status = reply.status;
      if (fault?.lost) return res.destroy();
      if (fault?.delay) await sleep(fault.delay);
      if (fault?.edit) fault.edit(reply);
      if (res.destroyed) return;
      res.writeHead(reply.status, { ...reply.headers, "content-length": reply.body.length });
      if (fault?.cut) {
        res.write(reply.body.subarray(0, Math.ceil(reply.body.length / 2)));
        await sleep(40);
        res.destroy();
      } else {
        res.end(reply.body);
      }
    } catch (error) {
      failures.push(error);
      res.destroy();
    }
  });
  proxy.url = await listen(server);
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    if (failures.length) throw failures[0];
  });
  return proxy;
}
