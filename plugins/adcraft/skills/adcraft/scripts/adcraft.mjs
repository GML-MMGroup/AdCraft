#!/usr/bin/env node

const argv = process.argv.slice(2);
const boundary = argv.indexOf("--");
const options = boundary < 0 ? argv : argv.slice(0, boundary);
const args = options.includes("--help") || options.includes("-h")
  ? ["help", ...options.filter((arg) => !["help", "--help", "-h"].includes(arg))]
  : argv;

if (args[0] === "mcp") {
  // Even an accidental console.log in an operation must stay off the protocol stream.
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const { serve } = await import("./lib/mcp.mjs");
  // An update can remove these files while the conversation is open. A module that fails reports it when called.
  const { loadOperations } = await import("./lib/tools.mjs");
  await loadOperations().catch(() => {});
  serve(write);
} else {
  const { runCli } = await import("./lib/cli.mjs");
  process.exitCode = await runCli(args);
}
