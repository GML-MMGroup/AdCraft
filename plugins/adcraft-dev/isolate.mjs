// Loaded before the real skill in black-box tests. Fail closed even if service discovery changes.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { basename } from "node:path";

const origin = new URL(process.env.ADCRAFT_URL);
const target = new URL(process.env.ADCRAFT_TEST_PROXY || origin);
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === "object" ? first : { port: first, host: args[1] };
  if (options.host !== "127.0.0.1" || String(options.port) !== origin.port) {
    throw new Error("Test refused a connection outside the selected mock service");
  }
  // Redirect both node:http discovery and fetch without changing persisted project origins.
  if (typeof first === "object") options.port = Number(target.port);
  else args[0] = Number(target.port);
  return connect.apply(this, args);
};

for (const api of [fs, fs.promises]) {
  for (const name of ["readFile", "open", "readFileSync", "openSync", "createReadStream"]) {
    const original = api[name];
    if (!original) continue;
    api[name] = function (path, ...args) {
      if (/^(?:native)?\.env(?:\.|$)/i.test(basename(String(path)))) {
        throw new Error("Reading environment files is disabled in tests");
      }
      return original.call(this, path, ...args);
    };
  }
}
syncBuiltinESMExports();
