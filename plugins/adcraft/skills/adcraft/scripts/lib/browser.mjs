import { spawn } from "node:child_process";
import { win32 } from "node:path";

import { AdcraftError } from "./errors.mjs";
import { assertAllowedOrigin } from "./http.mjs";

// App.tsx uses the project id on the canvas and the workflow id in the call history.
// The canvas has no route parameter, query string or fragment for focusing a node.
const ROUTES = {
  canvas: "/workflow",
  home: "/",
  projects: "/projects",
  assets: "/assets",
  models: "/api-space",
  trash: "/trash",
  logs: "/logs",
};

export function pageUrl(web, page, { projectId, workflowId, allowRemote = false } = {}) {
  if (!web) {
    throw new AdcraftError("web_unavailable", "AdCraft's web app is unavailable.", {
      hint: "Run adcraft_start, then try opening the page again.",
    });
  }
  if (!Object.hasOwn(ROUTES, page)) throw new AdcraftError("invalid_page", "Choose an AdCraft page.");
  const address = assertAllowedOrigin(web, { allowRemote }) + ROUTES[page];
  const id = page === "canvas" ? projectId : page === "logs" ? workflowId : null;
  if (id == null) return address;
  if (typeof id !== "string" || !id.trim() || id === "." || id === ".." || !id.isWellFormed()) {
    throw new AdcraftError("invalid_request", "Choose a valid AdCraft project.");
  }
  return address + "/" + encodeURIComponent(id);
}

const NO_DESKTOP = "No desktop is available in this session. Open the link on the computer running AdCraft.";
const FAILED = "The desktop could not open the default browser. Open the link manually.";
const CANCELLED = "Opening the browser was cancelled.";

// Pass the URL as data, never as part of a PowerShell command or through cmd.exe.
const WINDOWS_OPEN = [
  "$ErrorActionPreference = 'Stop'",
  "if (-not [Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 2 }",
  "Start-Process -FilePath $env:ADCRAFT_OPEN_URL",
].join("; ");

function launch(command, args, { env, platform, spawnImpl, signal }) {
  return new Promise((resolve) => {
    const child = spawnImpl(command, args, {
      env,
      stdio: "ignore",
      windowsHide: true,
      detached: platform !== "win32",
      shell: false,
    });
    const finish = (result) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(result);
    };
    const cancel = () => finish("cancelled");
    // xdg-open can stay alive until the browser closes. Leave it independent of the host.
    const timer = setTimeout(() => finish(command === "xdg-open" ? "opened" : "unconfirmed"), 3000);
    signal?.addEventListener("abort", cancel, { once: true });
    child.once("error", (error) => finish(error.code === "ENOENT" ? "missing" : "failed"));
    child.once("exit", (code) => {
      if (platform === "win32" && code === 2) finish("headless");
      else finish(code === 0 ? "opened" : "failed");
    });
    child.unref();
  });
}

/**
 * Failure to open a browser must never undo a successful operation on a project.
 * Windows closes what an MCP server starts together with its chat. Such a server passes windowsTask.
 */
export async function openBrowser(value, { env = process.env, platform = process.platform, spawnImpl = spawn, signal, windowsTask } = {}) {
  let url;
  try {
    url = new URL(value);
    assertAllowedOrigin(url);
  } catch {
    return { opened: false, reason: "Only HTTP or HTTPS loopback links without credentials can be opened." };
  }

  if (env.ADCRAFT_NO_BROWSER === "1") return { opened: false, reason: "ADCRAFT_NO_BROWSER=1 disables browser launch." };
  if (signal?.aborted) return { opened: false, reason: CANCELLED };
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || env.SESSIONNAME?.toLowerCase() === "services" ||
      (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY)) {
    return { opened: false, reason: NO_DESKTOP };
  }

  try {
    if (platform === "win32" && windowsTask) {
      const opened = await windowsTask({ page: url.href, env }, { signal });
      if (opened) return opened;
      return { opened: false, reason: "Windows could close the browser with this chat. Open the link manually." };
    }
    const options = { env, platform, spawnImpl, signal };
    let result;
    if (platform === "win32") {
      const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR ?? "C:\\Windows";
      const powershell = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      options.env = { ...env, ADCRAFT_OPEN_URL: url.href };
      result = await launch(powershell, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_OPEN], options);
    } else if (platform === "darwin") {
      result = await launch("/usr/bin/open", [url.href], options);
    } else if (platform === "linux") {
      options.env = { ...env, PATH: env.PATH ? env.PATH + ":/usr/bin:/bin" : "/usr/bin:/bin" };
      result = await launch("xdg-open", [url.href], options);
      if (result === "missing" && !signal?.aborted) result = await launch("gio", ["open", url.href], options);
    }
    if (result === "opened") return { opened: true };
    if (result === "headless") return { opened: false, reason: NO_DESKTOP };
    if (result === "cancelled") return { opened: false, reason: CANCELLED };
    if (result === "unconfirmed") return { opened: false, reason: "The desktop did not confirm browser launch in time." };
  } catch {
    // Spawn can also fail synchronously. Do not include command lines or environment values in the result.
  }
  return { opened: false, reason: FAILED };
}
