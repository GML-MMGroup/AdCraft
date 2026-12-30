// Observe the port actually bound by the real runtime before sending it a token.
import { tracingChannel } from "node:diagnostics_channel";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.once("disconnect", () => process.exit(0));
tracingChannel("net.server.listen").asyncEnd.subscribe(({ server }) => {
  const { address, port } = server.address();
  if (address !== "127.0.0.1") throw new Error("Expected a loopback Agent service");
  process.send(port);
});
await import(pathToFileURL(resolve("src/main.ts")));
