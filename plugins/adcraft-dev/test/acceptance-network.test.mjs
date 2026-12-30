import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { mockEnvironment } from "../mock-stack.mjs";

const cwd = fileURLToPath(new URL("../acceptance/", import.meta.url));
const python = join(cwd, "../../../apps/api/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

async function exercise(t, executable, args, operations) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft net-"));
  const log = join(dir, "refused.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const server = createServer((_, response) => response.end("local"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const env = {
    ...mockEnvironment(dir), ADCRAFT_NETWORK_LOG: log, LOCAL: "http://127.0.0.1:" + server.address().port,
  };
  await promisify(execFile)(executable, args, { cwd, env, windowsHide: true, timeout: 15_000 });
  const lines = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(lines.map(row => row.operation), operations);
  for (const row of lines) {
    assert.equal(row.runtime, executable === python ? "python" : "node");
    assert.match(row.host, /^(?:192\.0\.2\.1|2001:db8::1|example\.invalid)$/);
  }
}

test("Python logs httpx, urllib, direct TCP/UDP, DNS and async attempts and permits loopback", t =>
  exercise(t, python, ["-B", "-s", "-c", `
import os, socket, asyncio
from network import install
install(os.environ["ADCRAFT_NETWORK_LOG"])
import httpx, urllib.request
assert httpx.get(os.environ["LOCAL"]).text == "local"
assert urllib.request.urlopen(os.environ["LOCAL"]).read() == b"local"
with socket.socket() as tcp, socket.socket(type=socket.SOCK_DGRAM) as udp:
    for call in (
        lambda: httpx.get("http://example.invalid/"),
        lambda: urllib.request.urlopen("http://example.invalid/"),
        lambda: tcp.connect(("192.0.2.1", 9)),
        lambda: tcp.connect_ex(("192.0.2.1", 9)),
        lambda: udp.sendto(b"x", ("192.0.2.1", 9)),
        lambda: socket.gethostbyname("example.invalid"),
        lambda: socket.getaddrinfo("example.invalid", 443),
        lambda: asyncio.run(asyncio.open_connection("192.0.2.1", 9)),
    ):
        try:
            call()
        except (OSError, httpx.ConnectError) as exc:
            assert "Acceptance refused" in str(exc), exc
        else:
            raise AssertionError("connection escaped")
`], ["getaddrinfo", "getaddrinfo", "connect", "connect_ex", "sendto", "gethostbyname", "getaddrinfo", "connect"]));

test("Node logs fetch, net, DNS (including Resolver) and UDP and permits loopback", t =>
  exercise(t, process.execPath, [
    "--import", new URL("../acceptance/network.mjs", import.meta.url).href, "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import net from "node:net";
      import dns from "node:dns";
      import dgram from "node:dgram";
      assert.equal(await (await fetch(process.env.LOCAL)).text(), "local");
      await assert.rejects(fetch("http://example.invalid"), e => /Acceptance refused/.test(e.cause.message));
      const udp = dgram.createSocket("udp4");
      for (const call of [
        () => net.connect(9, "192.0.2.1"),
        () => net.connect({ port: 9, host: "2001:db8::1" }),
        () => dns.lookup("example.invalid", () => {}),
        () => dns.promises.resolve4("example.invalid"),
        () => new dns.Resolver().resolve4("example.invalid", () => {}),
        () => new dns.promises.Resolver().resolve6("example.invalid"),
        () => udp.send("x", 9, "192.0.2.1"),
        () => udp.send(Buffer.from("x"), 0, 1, 9, "192.0.2.1", () => {}),
        () => udp.connect(9, "192.0.2.1"),
      ]) assert.throws(call, /Acceptance refused/);
      udp.close();
    `,
  ], [
    "connect", "connect", "connect", "dns.lookup", "dns.resolve4", "dns.resolve4", "dns.resolve6",
    "udp.send", "udp.send", "udp.connect",
  ]));
