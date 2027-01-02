# AdCraft plugin checks

From the repository root, with `ADCRAFT_TEST_URL` unset, run

```sh
node plugins/adcraft-dev/check.mjs
```

Use Node 22.12 or newer in the 22.x line, FFmpeg and FFprobe on PATH and a prepared
`apps/api/.venv`. The checks install no dependencies. The runner covers every test
in this directory. By default it also installs the plugin in an isolated temporary
home for real host discovery, which requires the Codex CLI on PATH.
It prints one line per test file and the details
of each failure, finishes the other files even if one fails, and then exits with a
nonzero code. Claude Code is started only on request, with
`node plugins/adcraft-dev/host-check.mjs claude`.

To run the test files without installing a plugin or invoking real host CLIs,
set `ADCRAFT_SKIP_HOST_CHECK=1` for the runner. It reports the skipped check.
Offline package and host configuration tests still run.

```powershell
$env:ADCRAFT_SKIP_HOST_CHECK = '1'
node plugins/adcraft-dev/check.mjs
```

```sh
ADCRAFT_SKIP_HOST_CHECK=1 node plugins/adcraft-dev/check.mjs
```

## What runs

- The Codex workbench tests start a loopback Node fixture for the new API routes.
  They validate the published JSON examples and requests and responses against
  `schemas.json`, start real MCP and CLI processes and exercise restarts,
  refusal, replay and editing. The six-shot test uploads synthetic FFmpeg
  footage, renders it in the fixture and decodes the saved 30-second export.
  This tests the plugin against the contract. It does not test the server's
  implementation of the Codex routes or any real generation tool.
- Up to four temporary stacks run concurrently so media jobs do not compete for a
  database. Each uses the real API, a fake director and mock media. With Vite
  installed in `apps/web/node_modules`, the stack uses the project's Vite server.
  If Vite is missing, the runner reports a `node:http` fallback that serves
  `apps/web/index.html` on the app routes and streams `/api/` requests to the same temporary
  Python API. This checks plugin HTTP traffic without bundling or running the
  web client. The stack JSON identifies the server in `webServer`.
  The runner checks status, stops its own services and removes its temporary data
  even when tests fail. Browser launch is disabled.
- The MCP journey starts the shipped stdio server. The CLI journey uses a new
  process per command. The tests read project, workflow, runtime, timeline, event
  and asset endpoints independently, decode previews to pixels with FFmpeg and
  compare saved bytes with the versioned original.
- A loopback HTTP proxy injects faults. A test-only Node preload routes both
  discovery and API traffic to the proxy and rejects other socket destinations.
  It never supplies product results. API verification bypasses the proxy.
  The tests count generation starts and publications, including after a lost
  response.
- The launcher tests run the shared functions of the launchers in `scripts/` against
  stand-ins for Docker and the services. On Windows, the test for the Linux launcher
  needs the path of a bash in `ADCRAFT_TEST_BASH`, such as `usr\bin\bash.exe` of Git
  for Windows, and is skipped without it.
- Offline validation scans both plugin manifests, the local marketplaces, MCP
  launchers, path targets, tool names, documentation, imports, encoding and
  recognizable private data. Its YAML checks cover the front matter forms used
  here. Pattern checks cannot guarantee absence of every name or secret.
- Host checks stage each marketplace and plugin in a fresh temporary home, install
  with the real CLI, and inspect the enabled plugin, skill and exact MCP catalog.
  Claude exposes the agent in its inventory. Codex exposes no Claude agent registry,
  so its check verifies the installed agent file. No prompt or model call is sent.

## Run one check

```sh
node --test plugins/adcraft-dev/test/codex.test.mjs plugins/adcraft-dev/test/codex-executor.test.mjs
node plugins/adcraft-dev/validate-plugin.mjs
node plugins/adcraft-dev/host-check.mjs
node plugins/adcraft-dev/mock-stack.mjs start
node plugins/adcraft-dev/mock-stack.mjs status
node plugins/adcraft-dev/mock-stack.mjs stop
```

The stack commands print JSON. An optional final directory argument identifies
an independent stack. The CLI retains its data and logs under that directory
(by default a worktree-specific location in the system temporary directory).
Each start after a stop creates a fresh run folder. Stop contacts the supervisor
which owns the service handles. It never kills a PID from disk. Service ports are
18300–18304 and 15300–15304, with 15305–15309 reserved for fault proxies.
Start refuses dotenv files in the repository root, API and web folders without
reading them. Use a clean checkout.

To run just the live tests, start the stack and set `ADCRAFT_TEST_URL` to the
returned **web** URL in the same shell. For example, if the URL ends in 15300,
use `$env:ADCRAFT_TEST_URL='http://127.0.0.1:15300'` in PowerShell or
`export ADCRAFT_TEST_URL=http://127.0.0.1:15300` in a POSIX shell. Then run

```sh
node --test plugins/adcraft-dev/test/e2e.test.mjs
node --test plugins/adcraft-dev/test/resilience.test.mjs
```

Stop a manually started stack with the matching `stop` command. Without the
variable the live tests skip. With it, even the full runner reuses the
selected instance and leaves its projects in place. Use only a disposable mock
on the allowed loopback ports. The shared development mock uses port 15189.
Live tests require mock health and available fake image, video and audio defaults.
Do not point them at a personal installation.
