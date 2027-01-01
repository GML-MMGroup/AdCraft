import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { AdcraftError } from "./errors.mjs";

function fileError(file, action, cause) {
  return new AdcraftError("settings_error", `Could not ${action} ${file} (${cause.code ?? "file error"}).`, {
    hint: "Check the folder permissions and available space, then try again.",
    cause,
  });
}

export async function readSettings(file, kind, fallback, validate) {
  let bytes;
  try {
    if (!(await fs.lstat(file)).isFile()) {
      throw new AdcraftError(`invalid_${kind}`, `Expected a regular file at ${file}.`, {
        hint: "Move the existing item aside or choose a different AdCraft configuration folder.",
      });
    }
    bytes = await fs.readFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    if (error instanceof AdcraftError) throw error;
    throw fileError(file, "read", error);
  }

  // JSON parse errors can include part of the input. Never pass the text through to the host.
  let value;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new AdcraftError(`invalid_${kind}`, `Cannot read ${file} as UTF-8 JSON.`, {
      hint: "Repair the file or move it aside to start fresh. The original is unchanged.",
    });
  }
  if (!validate(value)) {
    throw new AdcraftError(`invalid_${kind}`, `Invalid AdCraft ${kind} in ${file}.`, {
      hint: "Check the version and fields or move the file aside to start fresh. The original is unchanged.",
    });
  }
  return value;
}

export async function writeSettings(file, value) {
  try {
    await publish(file, JSON.stringify(value, null, 2) + "\n");
  } catch (error) {
    throw fileError(file, "save", error);
  }
}

export async function publish(file, content) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, content, { flag: "wx", mode: 0o600 });
    // Windows can deny replacement briefly while another host reads the previous version.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tmp, file);
        return;
      } catch (error) {
        if (process.platform !== "win32" || attempt >= 7 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) {
          throw error;
        }
        await sleep(10 * 2 ** attempt);
      }
    }
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

function lockContention(error) {
  return ["EEXIST", "ENOTEMPTY"].includes(error.code) ||
    (process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(error.code));
}

// Publish a non-empty directory in a single rename. Removing a stale owner's *unique* marker
// and then using rmdir (empty only) cannot evict another host that acquired the lock meanwhile.
async function clearDeadOwner(lock) {
  const entries = await fs.readdir(lock);
  if (entries.length > 1) return;
  const name = entries[0];
  if (name) {
    const match = /^([1-9]\d*)-[0-9a-f-]{36}$/.exec(name);
    if (!match) return;
    try {
      process.kill(Number(match[1]), 0);
      return;
    } catch (error) {
      if (error.code !== "ESRCH") return;
    }
    await fs.unlink(path.join(lock, name));
  }
  await fs.rmdir(lock);
}

async function acquire(lock, owner, signal, timeoutMs) {
  const pending = `${lock}.${owner}`;
  await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  await fs.mkdir(pending, { mode: 0o700 });
  try {
    await fs.writeFile(path.join(pending, owner), "", { flag: "wx", mode: 0o600 });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      try {
        await fs.rename(pending, lock);
        return;
      } catch (error) {
        if (!lockContention(error)) throw error;
      }
      try {
        await clearDeadOwner(lock);
      } catch (error) {
        if (error.code !== "ENOENT" && !lockContention(error)) throw error;
      }
      if (Date.now() >= deadline) {
        throw new AdcraftError("lock_timeout", `Another AdCraft operation is using ${lock}.`, {
          hint: "Wait for the other operation to finish, then try again.",
          retryable: true,
        });
      }
      await sleep(25 + Math.random() * 50, undefined, { signal: signal ?? undefined });
    }
  } catch (error) {
    await fs.unlink(path.join(pending, owner)).catch(() => {});
    await fs.rmdir(pending).catch(() => {});
    throw error;
  }
}

export async function withFileLock(file, fn, { signal, timeoutMs = 55_000 } = {}) {
  const lock = `${file}.lock`;
  const owner = `${process.pid}-${randomUUID()}`;
  try {
    signal?.throwIfAborted();
    await acquire(lock, owner, signal, timeoutMs);
  } catch (error) {
    if (signal?.aborted) throw new AdcraftError("cancelled", "The operation was cancelled.");
    if (error instanceof AdcraftError) throw error;
    throw fileError(file, "lock", error);
  }
  try {
    if (signal?.aborted) throw new AdcraftError("cancelled", "The operation was cancelled.");
    return await fn();
  } finally {
    await fs.unlink(path.join(lock, owner));
    // Another writer may already have reclaimed the empty directory.
    await fs.rmdir(lock).catch((error) => {
      if (error.code !== "ENOENT" && !lockContention(error)) throw fileError(file, "unlock", error);
    });
  }
}

/** How long a canvas opened in the browser is assumed to still be there. */
const CANVAS_STAYS_OPEN_MS = 60 * 60 * 1000;

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value) => typeof value === "string" && value.trim() !== "";
const date = (value) => nonempty(value) && Number.isFinite(Date.parse(value));

function validOrigin(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.origin === value;
  } catch {
    return false;
  }
}

function validProject(project) {
  return project === null || (
    record(project) && nonempty(project.id) && nonempty(project.workflow_id) &&
    typeof project.name === "string" && (project.canvas_url === null || nonempty(project.canvas_url))
  );
}

function validEntry(entry) {
  return record(entry) && validProject(entry.project) &&
    Array.isArray(entry.last_node_ids) && entry.last_node_ids.every(nonempty) &&
    date(entry.updated_at) && (entry.canvas_opened_at === undefined || date(entry.canvas_opened_at)) &&
    (entry.canvases === undefined || (record(entry.canvases) &&
      Object.entries(entry.canvases).every(([id, time]) => nonempty(id) && date(time))));
}

const validRepo = (dir) => nonempty(dir) && !dir.includes("\0") && path.isAbsolute(dir);

function validState(value) {
  return record(value) && value.version === 1 && record(value.origins) &&
    (value.repo === undefined || validRepo(value.repo)) &&
    Object.entries(value.origins).every(([origin, entry]) => validOrigin(origin) && validEntry(entry));
}

function recentCanvases(entry) {
  const times = new Map(Object.entries(entry?.canvases ?? {}));
  if (entry?.canvas_opened_at && entry.project) times.set(entry.project.id, entry.canvas_opened_at);
  const now = Date.now();
  for (const [id, time] of times) {
    const age = now - Date.parse(time);
    if (age < 0 || age >= CANVAS_STAYS_OPEN_MS) times.delete(id);
  }
  return times;
}

export class StateStore {
  #file;

  constructor({ dir }) {
    this.#file = path.join(dir, "state.json");
  }

  #read() {
    return readSettings(this.#file, "state", { version: 1, origins: {} }, validState);
  }

  #update(change) {
    return withFileLock(this.#file, async () => {
      const state = await this.#read();
      change(state);
      await writeSettings(this.#file, state);
    });
  }

  async repo() {
    return (await this.#read()).repo ?? null;
  }

  async rememberRepo(repo) {
    if (!validRepo(repo)) throw new AdcraftError("invalid_path", "Expected the full AdCraft folder path.");
    if (await this.repo() === repo) return;
    await this.#update((state) => { state.repo = repo; });
  }

  async project(origin) {
    return (await this.#read()).origins[origin]?.project ?? null;
  }

  async lastNodeIds(origin) {
    return (await this.#read()).origins[origin]?.last_node_ids ?? [];
  }

  async canvasRecentlyOpened(origin, projectId) {
    return recentCanvases((await this.#read()).origins[origin]).has(projectId);
  }

  async remember(origin, { project, lastNodeIds, canvasOpened = false }) {
    if (!validOrigin(origin)) throw new AdcraftError("invalid_url", "Expected an AdCraft origin for project history.");
    await this.#update((state) => {
      const prior = state.origins[origin];
      // Another host may have selected a different project while the browser was opening.
      const confirmation = canvasOpened && lastNodeIds === undefined && Boolean(prior);
      const selected = project === undefined ? prior?.project ?? null : project;
      const current = confirmation ? prior.project : selected;
      const changedProject = prior?.project && current?.id !== prior.project.id;
      const retained = changedProject ? [] : prior?.last_node_ids ?? [];
      const now = new Date().toISOString();
      const canvases = recentCanvases(prior);
      if (canvasOpened && selected?.id) canvases.set(selected.id, now);
      const entry = {
        project: current,
        last_node_ids: lastNodeIds === undefined ? retained : lastNodeIds,
        ...(canvases.size && { canvases: Object.fromEntries(canvases) }),
        updated_at: confirmation ? prior.updated_at : now,
      };
      if (!validEntry(entry)) throw new AdcraftError("invalid_state", "Cannot remember this project or its node ids.");
      state.origins[origin] = entry;
    });
  }
}

export function createStateStore(config) {
  return new StateStore(config);
}
