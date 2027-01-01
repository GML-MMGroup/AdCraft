import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { openBrowser, pageUrl } from "../../adcraft/skills/adcraft/scripts/lib/browser.mjs";
import { PAGES } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";

const local = "http://127.0.0.1:15207";
const project = { projectId: "proj_123", workflowId: "workflow_456" };

test("the router uses project IDs for canvases and workflow IDs for logs", () => {
  const paths = {
    canvas: "/workflow/proj_123",
    home: "/",
    projects: "/projects",
    assets: "/assets",
    models: "/api-space",
    trash: "/trash",
    logs: "/logs/workflow_456",
  };
  for (const page of PAGES) {
    assert.equal(pageUrl(local + "/?q=x", page, project), local + paths[page]);
  }
  assert.equal(pageUrl(local, "canvas"), local + "/workflow");
  assert.equal(pageUrl(local, "logs"), local + "/logs");
  assert.equal(pageUrl(local, "canvas", { ...project, nodeId: "node_1" }), local + paths.canvas);
  assert.throws(() => pageUrl(local, "__proto__"), { code: "invalid_page" });
  assert.throws(() => pageUrl(null, "home"), { code: "web_unavailable" });
});

test("path parameters are one encoded segment and cannot change routes", () => {
  const projectId = "proj_/../a?x=1&y=2#z";
  assert.equal(pageUrl(local, "canvas", { projectId }), local + "/workflow/" + encodeURIComponent(projectId));
  for (const workflowId of ["", " ", ".", "..", "\ud800"]) {
    assert.throws(() => pageUrl(local, "logs", { workflowId }), { code: "invalid_request" });
  }
});

function launcher(platform, env = {}, outcomes = [0]) {
  const calls = [];
  function spawnImpl(command, args, options) {
    const child = new EventEmitter();
    child.unref = () => { child.unreferenced = true; };
    calls.push({ command, args, options, child });
    const outcome = outcomes[calls.length - 1];
    if (outcome === "throw") throw new Error("private launcher details");
    queueMicrotask(() => {
      if (outcome === "ENOENT") child.emit("error", { code: "ENOENT" });
      else if (typeof outcome === "number") child.emit("exit", outcome);
    });
    return child;
  }
  return { calls, options: { platform, env, spawnImpl } };
}

test("even opted-in remote API addresses cannot launch the browser", async () => {
  const { calls, options } = launcher("win32", { ADCRAFT_ALLOW_REMOTE: "1" });
  const remote = "https://example.invalid";
  assert.throws(() => pageUrl(remote, "home"), { code: "remote_not_allowed" });
  assert.equal(pageUrl(remote, "home", { allowRemote: true }), remote + "/");
  for (const url of [
    remote, "javascript:alert(1)", "file:///tmp/", "ftp://localhost/path", "//localhost/path",
    "https://127.0.0.1.example.invalid/", "http://localhost@example.invalid/", "http://[::]/",
    "http://user:private@127.0.0.1/", "http://private:bad@/", null, "localhost:99",
  ]) {
    const result = await openBrowser(url, options);
    assert.equal(result.opened, false);
    assert.match(result.reason, /loopback/);
    assert.doesNotMatch(result.reason, /private/);
  }
  assert.equal(calls.length, 0);
});

test("URL is passed as data, detached from the host's streams, on each desktop", async () => {
  const url = new URL("https://[::1]/?x=\"&calc.exe;$(id)'|%PATH%#extra").href;
  for (const platform of ["win32", "darwin", "linux"]) {
    const { calls, options } = launcher(platform, { WAYLAND_DISPLAY: "wayland-0" });
    assert.deepEqual(await openBrowser(url, options), { opened: true });
    assert.equal(calls.length, 1);
    const { command, args, options: spawnOptions, child } = calls[0];
    assert.equal(spawnOptions.shell, false);
    assert.equal(spawnOptions.stdio, "ignore");
    assert.equal(child.unreferenced, true);
    if (platform === "win32") {
      assert.match(command, /\\powershell\.exe$/i);
      assert.equal(spawnOptions.windowsHide, true);
      assert.equal(spawnOptions.env.ADCRAFT_OPEN_URL, url);
      assert.ok(!args.join(" ").includes("calc.exe"));
      assert.match(args.at(-1), /\$env:ADCRAFT_OPEN_URL/);
    } else {
      assert.equal(spawnOptions.detached, true);
      assert.equal(command, platform === "darwin" ? "/usr/bin/open" : "xdg-open");
      assert.deepEqual(args, [url]);
    }
  }
});

test("disabled, headless and cancelled sessions report why nothing opened", async () => {
  for (const [platform, env, reason] of [
    ["linux", {}, /desktop/],
    ["darwin", { SSH_CONNECTION: "host" }, /desktop/],
    ["win32", { SESSIONNAME: "Services" }, /desktop/],
    ["win32", { ADCRAFT_NO_BROWSER: "1" }, /ADCRAFT_NO_BROWSER/],
  ]) {
    const { calls, options } = launcher(platform, env);
    const result = await openBrowser(local, options);
    assert.equal(result.opened, false);
    assert.match(result.reason, reason);
    assert.equal(calls.length, 0);
  }
  const controller = new AbortController();
  const { calls, options } = launcher("win32", {}, [null]);
  options.signal = controller.signal;
  const pending = openBrowser(local, options);
  controller.abort();
  assert.match((await pending).reason, /cancelled/);
  assert.match((await openBrowser(local, options)).reason, /cancelled/);
  assert.equal(calls.length, 1);
});

test("missing xdg-open falls back to gio on X11", async () => {
  const { calls, options } = launcher("linux", { DISPLAY: ":0" }, ["ENOENT", 0]);
  assert.deepEqual(await openBrowser("http://localhost/projects", options), { opened: true });
  assert.deepEqual(calls.map((call) => call.command), ["xdg-open", "gio"]);
  assert.deepEqual(calls[1].args, ["open", "http://localhost/projects"]);
});

test("launchers can reject the request after spawning or fail synchronously", async () => {
  for (const outcome of [1, 2, "ENOENT", "throw"]) {
    const { options } = launcher("win32", {}, [outcome]);
    const result = await openBrowser(local, options);
    assert.equal(result.opened, false);
    assert.match(result.reason, /desktop/);
    assert.doesNotMatch(result.reason, /private/);
  }
});

const web = process.env.ADCRAFT_TEST_URL;
test("the web server serves the app for all seven routes", { skip: !web }, async () => {
  for (const page of PAGES) {
    const address = pageUrl(web, page, project);
    const response = await fetch(address, { redirect: "error", signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200, page);
    assert.match(response.headers.get("content-type"), /text\/html/i, page);
    assert.match(await response.text(), /id=["']root["']/, page);
  }
});
