// Load with --import in each scenario and Agent process, before any HTTP client.
import dgram from "node:dgram";
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { BlockList, Socket, isIP } from "node:net";

const log = process.env.ADCRAFT_NETWORK_LOG;
if (!log) throw new Error("ADCRAFT_NETWORK_LOG is required");
appendFileSync(log, "", { mode: 0o600 });

const local = new BlockList();
local.addSubnet("127.0.0.0", 8);
local.addAddress("::1", "ipv6");

function check(operation, host, port, resolver = false) {
  const family = isIP(host);
  const allowed = family ? local.check(host, family === 6 ? "ipv6" : "ipv4") : host === "localhost";
  if (allowed && !resolver && ![8000, 8765, 5189].includes(Number(port))) return;
  const event = { runtime: "node", operation, host: String(host), port: port ?? null };
  appendFileSync(log, JSON.stringify(event) + "\n");
  throw new Error("Acceptance refused " + operation + " outside loopback");
}

// As in isolate.mjs, handle net's internal normalized argument array too.
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === "object" ? first : { port: first, host: args[1] };
  if (options.port !== undefined) {
    const host = typeof options.host === "string" ? options.host : "localhost";
    check("connect", host, options.port);
    if (host === "localhost" && options.lookup) throw new Error("Custom DNS is disabled");
  }
  return connect.apply(this, args);
};

for (const method of ["send", "connect"]) {
  const original = dgram.Socket.prototype[method];
  dgram.Socket.prototype[method] = function (...args) {
    const index = method === "connect" ? 0 : typeof args[2] === "number" ? 3 : 1;
    const address = args[index + 1];
    if (args[index] !== undefined) {
      check("udp." + method, typeof address === "string" ? address : "localhost", args[index]);
    }
    return original.apply(this, args);
  };
}

for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(api)) {
    if (!/^(lookup|resolve|reverse)/.test(name) || typeof api[name] !== "function") continue;
    const original = api[name];
    api[name] = function (host, ...args) {
      // Explicit resolver queries, even for "localhost", can contact a remote name server.
      check("dns." + name, host, undefined, name !== "lookup");
      return original.call(this, host, ...args);
    };
  }
}
syncBuiltinESMExports();
