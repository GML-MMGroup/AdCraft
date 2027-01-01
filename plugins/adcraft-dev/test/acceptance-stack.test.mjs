import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Client } from "../acceptance/client.mjs";
import { picture } from "../acceptance/media.mjs";
import { startStack } from "../acceptance/stack.mjs";
import { mockEnvironment } from "../mock-stack.mjs";

const cwd = fileURLToPath(new URL("../acceptance/", import.meta.url));
const python = join(cwd, "../../../apps/api/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "ac-test-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("SQLite backup includes uncheckpointed WAL data and copies media without modifying the source", async t => {
  const dir = await scratch(t);
  await promisify(execFile)(python, ["-s", "-B", "-c", `
import os, sqlite3
from pathlib import Path
from service import copy_data
home = Path(os.environ["HOME"])
source = home / "source with spaces"
destination = home / "data"
(source / "v2").mkdir(parents=True)
destination.mkdir()
media = Path("assets/example.png")
(source / media).parent.mkdir()
(source / media).write_bytes(b"original")
db = Path("v2/adcraft.sqlite3")
writer = sqlite3.connect(source / db)
assert writer.execute("pragma journal_mode=wal").fetchone()[0] == "wal"
writer.execute("create table sample(value)")
writer.execute("insert into sample values (123)")
writer.commit()
writer.execute("insert into sample values (456)")
copy_data(source, destination)
writer.rollback()
assert not (destination / "v2/adcraft.sqlite3-wal").exists()
copy = sqlite3.connect(destination / db)
assert copy.execute("select value from sample").fetchall() == [(123,)]
copy.execute("delete from sample")
copy.commit()
assert (destination / media).read_bytes() == b"original"
(destination / media).write_bytes(b"changed")
assert (source / media).read_bytes() == b"original"
assert writer.execute("select value from sample").fetchall() == [(123,)]
copy.close()
writer.close()
`], { cwd, env: mockEnvironment(dir), windowsHide: true, timeout: 10_000 });
});

test("an unusable source fails startup even after launching the Agent", async t => {
  const dir = await scratch(t);
  const networkLog = join(dir, "network.jsonl");
  await assert.rejects(startStack({ data: join(dir, "missing"), networkLog }), /FileNotFoundError/);
  assert.deepEqual(await readFile(networkLog), Buffer.alloc(0));
});

test("real keyless API and Agent open an uploaded asset after API restart and stop together", async t => {
  const stack = await startStack();
  t.after(() => stack.stop());
  const origins = [stack.api, stack.agent, stack.web].filter(Boolean);
  assert.equal(new Set(origins).size, origins.length);
  for (const origin of origins) {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(!["8000", "8765", "5189"].includes(new URL(origin).port));
  }
  const defaults = await (await fetch(stack.api + "/api/v1/model-defaults")).json();
  assert.deepEqual(defaults.defaults, {});
  if (stack.web) {
    assert.match(await (await fetch(stack.web)).text(), /<html/i);
    assert.equal((await (await fetch(stack.web + "/api/v2/health")).json()).mode, "real");
  }
  const client = new Client(stack.api);
  const { project_id } = await client.open();
  const image = await picture({ panels: 3 });
  const asset = await client.upload(image);
  const copy = await startStack({ data: stack.data });
  try {
    assert.notEqual(copy.data, stack.data);
    const other = new Client(copy.api);
    await other.open(project_id);
    assert.deepEqual(await other.content({ ...asset, sha256: asset.checksum }), image);
    await other.executor("codex");
    assert.equal((await other.wf("/agent-settings")).generation_executor, "codex");
  } finally {
    assert.deepEqual(await copy.stop(), []);
  }
  await stack.restartApi();
  await client.open(project_id);
  assert.equal((await client.wf("/agent-settings")).generation_executor, "provider");
  assert.deepEqual(await client.content({ ...asset, sha256: asset.checksum }), image);
  assert.deepEqual(await stack.stop(), []);
  await assert.rejects(access(stack.dir), { code: "ENOENT" });
  for (const origin of origins) {
    await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(2000) }), /fetch failed/);
  }
});
