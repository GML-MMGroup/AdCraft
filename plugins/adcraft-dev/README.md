# AdCraft plugin checks

From the repository root, with `ADCRAFT_TEST_URL` unset, run

```sh
node plugins/adcraft-dev/check.mjs
```

Use Node 22.12 or newer in the 22.x line, FFmpeg and FFprobe on PATH, a prepared
`apps/api/.venv`, web dependencies in `apps/web/node_modules`, and the Codex CLI
on PATH. The checks install no dependencies. The runner covers every test in this
directory plus real host discovery. It prints one line per test file and the details
of each failure, finishes the other files even if one fails, and then exits with a
nonzero code. Claude Code is started only on request, with
`node plugins/adcraft-dev/host-check.mjs claude`.

## What runs

- Up to five temporary stacks run concurrently so media jobs do not compete for a
  database. Each uses the real API and Vite, a fake director and mock media.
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
