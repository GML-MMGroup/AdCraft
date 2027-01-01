// Compares the built canvas page with the API. Uses the browser of the page's own tests.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { until } from "./client.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));

function chromium(root = repo) {
  return createRequire(join(root, "apps/web/package.json"))("playwright").chromium;
}

// Each worker gets a private home, where Playwright cannot find the installed browser.
export function browserFolder(root = repo) {
  try {
    if (!existsSync(join(root, "apps/web/dist/index.html"))) return null;
    const folder = chromium(root).executablePath().split(/[\\/]chromium-\d/)[0];
    return existsSync(folder) ? folder : null;
  } catch {
    return null;
  }
}

async function reported(client) {
  const { nodes } = await client.wf("/codex");
  const { nodes: canvas } = await client.wf();
  const states = {};
  for (const { node_id, task, queued } of nodes) {
    if (!task && !queued) continue;
    const { output_asset_version_id } = canvas.find(node => node.node_id === node_id);
    const result = !queued && task.status === "succeeded" && task.result.version_id === output_asset_version_id;
    states[node_id] = { status: queued ? "waiting" : task.status, version: result ? "v" + task.result.version_no : null };
  }
  const films = {};
  for (const { node_id, node_type, output_asset_id } of canvas) {
    if (node_type !== "editing" || !output_asset_id) continue;
    films[node_id] = (await client.wf("/film?editing_node_id=" + encodeURIComponent(node_id))).state === "final";
  }
  return { states, films };
}

export async function comparePage(web, client, { root, picture } = {}) {
  const browser = await chromium(root).launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: "en-US" });
    const outside = [];
    await context.route(url => url.protocol.startsWith("http") && url.origin !== web, route => {
      outside.push(route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const { project_id } = await client.brief();
    await page.goto(web + "/workflow/" + encodeURIComponent(project_id));
    const { states, films } = await reported(client);
    let shown;
    await until("the canvas page", async () => {
      shown = await page.evaluate(() => ({
        strip: Boolean(document.querySelector(".codex-status-strip")),
        nodes: Object.fromEntries([...document.querySelectorAll(".react-flow__node")].map(node => [node.dataset.id, {
          status: node.querySelector(".codex-node-badge")?.dataset.taskStatus ?? null,
          version: node.querySelector(".codex-node-badge__version")?.textContent ?? null,
          final: node.querySelector(".film-export-label")?.dataset.final === "true",
        }])),
      }));
      return shown.strip
        && Object.entries(states).every(([id, { status, version }]) => shown.nodes[id]?.status === status
          && (!version || shown.nodes[id].version === version))
        && Object.entries(films).every(([id, final]) => shown.nodes[id]?.final === final);
    }, 20_000).catch(error => {
      error.message += ". Expected " + JSON.stringify({ states, films }) + ", shown " + JSON.stringify(shown);
      throw error;
    }).finally(() => picture && page.screenshot({ path: picture }));
    assert.deepEqual(errors, []);
    assert.deepEqual(outside, [], "The page asked for something outside this installation");
  } finally {
    await browser.close();
  }
}
