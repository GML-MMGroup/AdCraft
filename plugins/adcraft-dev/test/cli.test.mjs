import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { TOOLS } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { verifyFake } from "../harness.mjs";

const script = new URL("../../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url);
const guard = new URL("../isolate.mjs", import.meta.url);
const image = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const stub = `
  import { TOOLS } from "${new URL("./lib/tools.mjs", script).href}";
  import { AdcraftError } from "${new URL("./lib/errors.mjs", script).href}";
  process.kill = () => { throw new Error("Tests must never signal services"); };
  for (const tool of TOOLS) {
    tool.run = async (ctx, args) => {
      if (args.prompt === "interrupt" || tool.name === "adcraft_status") {
        setTimeout(() => process.emit("SIGINT"), 10);
        await new Promise(() => setInterval(() => {}, 1000));
      }
      if (args.prompt === "fail") throw new AdcraftError("unavailable", "Cannot reach AdCraft.", { hint: "Check status." });
      if (args.prompt === "pending") {
        const args = { project_id: "proj_a", node_ids: ["node_1", "node_2"] };
        return { summary: "Still working.", data: {
          state: "working", nodes: [{ id: "node_1", status: "failed", error: "No reference image" }],
          next: [{ tool: "adcraft_wait", arguments: args, why: "Check the remaining results." }],
        } };
      }
      const state = args.media === "video" ? "needs_confirmation" : "ready";
      const data = { name: tool.name, args, cwd: ctx.cwd, state };
      const images = args.prompt === "picture" ? [{ mimeType: "image/gif", data: Buffer.from("${image}", "base64") }] : [];
      return { summary: "操作完成", data, images };
    };
  }
`;

async function cli(t, { mock = true, timeout = 5000 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const flags = ["--import", guard.href];
  if (mock) flags.push("--import", "data:text/javascript," + encodeURIComponent(stub));
  const env = {
    ...process.env, ADCRAFT_URL: process.env.ADCRAFT_TEST_URL || "http://127.0.0.1:1",
    ADCRAFT_CONFIG_DIR: join(dir, "settings"), ADCRAFT_REPO: join(dir, "absent"),
    ADCRAFT_NO_BROWSER: "1", ADCRAFT_OUTPUT_DIR: "", ADCRAFT_TEST_PROXY: "", TEMP: dir, TMP: dir, TMPDIR: dir,
  };
  const command = [...flags, fileURLToPath(script)];
  const options = { cwd: dir, env, encoding: "utf8", windowsHide: true, timeout };
  function run(...args) {
    const result = spawnSync(process.execPath, [...command, ...args], options);
    assert.ifError(result.error);
    return result;
  }
  function json(...args) {
    const result = run("--json", ...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout.trimEnd().split("\n").length, 1);
    const data = JSON.parse(result.stdout);
    assert.equal(data.ok, true);
    return data;
  }
  return { dir, run, json, start: (...args) => spawn(process.execPath, [...command, ...args], options) };
}

test("help covers the tool inventory, flags, version and exit codes", async (t) => {
  const { run, json } = await cli(t);
  const help = run("help").stdout;
  for (const tool of TOOLS) assert.ok(help.includes(tool.name.slice(8).replaceAll("_", "-")));
  assert.match(help, /0 .*1 .*2 .*130/s);
  assert.match(help, /stop/);
  assert.match(help, /-- before a positional value/);
  assert.match(help, /--references=--one\.png/);
  assert.deepEqual(json("draw", "cup", "--references=--one.png").args.references, ["--one.png"]);
  assert.match(run("help", "stop").stdout, /Stop only.*--folder <string>/s);
  const draw = run("help", "draw").stdout;
  assert.match(draw, /--no-open/);
  assert.match(draw, /--references.*repeatable/);
  assert.match(draw, /--wait-seconds.*45.*40/);
  const manifest = new URL("../../adcraft/.codex-plugin/plugin.json", import.meta.url);
  assert.equal(json("--version").summary, JSON.parse(await readFile(manifest, "utf8")).version);
});

test("plan accepts repeated JSON items or an array and rejects malformed input without echoing it", async t => {
  const { run, json } = await cli(t);
  const items = ["一", "二"].map((title, i) => ({ title, item_key: "shot-" + i, purpose: "note", text: title }));
  assert.deepEqual(json("plan", "--items", JSON.stringify(items)).args.items, items);
  assert.deepEqual(json("plan", ...items.flatMap(item => ["--items", JSON.stringify(item)])).args.items, items);
  const bad = run("plan", "--items", "{private-text", "--json");
  assert.equal(bad.status, 2);
  assert.doesNotMatch(bad.stdout, /private-text/);
});

test("mcp --help exits with stdin still open", async (t) => {
  const { start } = await cli(t, { mock: false });
  const child = start("mcp", "--help");
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (text) => { output += text; });
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.match(output, /Run the MCP server over standard input and output/);
});

test("help works anywhere before -- and stays literal after it", async (t) => {
  const { run, json } = await cli(t);
  const draw = run("help", "draw").stdout;
  const result = run("draw", "cup", "--help");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, draw);
  const drawHelp = json("help", "draw").summary;
  assert.equal(json("draw", "cup", "--count", "2", "-h").summary, drawHelp);
  assert.equal(run("config", "get", "--help").stdout, run("help", "config").stdout);
  assert.equal(json("--help", "--", "draw").summary, json("help").summary);
  assert.equal(json("help", "draw", "--help").summary, drawHelp);
  for (const flag of ["--help", "-h"]) assert.equal(json("draw", "--", flag).args.prompt, flag);
});

test("kebab flags, booleans, repeated lists, bare arguments and Chinese output through pipes", async (t) => {
  const { run, json, dir } = await cli(t);
  const prompt = "汽水海报 你好，世界";
  const result = json("draw", prompt, "--aspect-ratio", "3:4", "--wait-seconds=0", "--no-open", "--count", "2",
    "--references", "中文 图.jpg", "--references=另一张.png", "--confirm-cost=false");
  assert.equal(result.cwd, dir);
  assert.deepEqual(result.args, {
    prompt, count: 2, aspect_ratio: "3:4", references: ["中文 图.jpg", "另一张.png"], wait_seconds: 0,
    open: false, confirm_cost: false, media: "image", save: true,
  });
  assert.equal(json("draw", "film", "--media", "video", "--confirm-cost", "false").state, "needs_confirmation");
  assert.equal(json("new-project", "测试项目").name, "adcraft_new_project");
  assert.equal(json("draw", "--", "--json").args.prompt, "--json");
  assert.deepEqual(json("upload", "a.png", "b.jpg", "--paths", "c.png").args.paths, ["a.png", "b.jpg", "c.png"]);
  assert.deepEqual(json("answer", "--pending-id", "p", "--choices", "A", "--choices", "B").args.choices, ["A", "B"]);
  const pretty = run("draw", prompt);
  assert.equal(pretty.status, 0);
  assert.match(pretty.stdout, /操作完成/);
  assert.ok(pretty.stdout.includes(prompt));
  assert.equal(pretty.stderr, "");
});

test("text from a project cannot control the terminal or reverse a file name", async (t) => {
  const { run } = await cli(t);
  const hostile = "Lemon\x1b]0;owned\x07\x1b[2J\r\u202egnp.exe";
  const unsafe = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
  const shown = run("draw", hostile).stdout.replaceAll("\r\n", "\n");
  assert.match(shown, /Lemon.*gnp\.exe/);
  assert.doesNotMatch(shown, unsafe);
  const refused = run(hostile).stderr.replaceAll("\r\n", "\n");
  assert.match(refused, /Unknown command "Lemon/);
  assert.doesNotMatch(refused, unsafe);
});

test("wrong verbs suggest a fix, invalid options exit 2 and operational errors exit 1", async (t) => {
  const { run } = await cli(t);
  const typo = run("drwa");
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /Did you mean "draw"/);
  for (const argv of [
    ["draw"], ["draw", "test", "--count", "9"], ["draw", "test", "--no-media"], ["status", "--unknown"],
    ["draw", "test", "--count", "--save"], ["draw", "test", "--confirm-cost=maybe"], ["draw", "test", "--no-save=true"],
    ["draw", "test", "--prompt", "again"], ["draw", "test", "--open", "--no-open"], ["config", "set", "__proto__", "bad"],
  ]) {
    const result = run(...argv, "--json");
    assert.equal(result.status, 2, argv.join(" "));
    assert.equal(JSON.parse(result.stdout).error.code, "invalid_arguments");
  }
  const failed = run("draw", "fail", "--json");
  assert.equal(failed.status, 1);
  assert.deepEqual(JSON.parse(failed.stdout), {
    ok: false, error: { code: "unavailable", message: "Cannot reach AdCraft.", hint: "Check status.", retryable: false },
  });
  assert.match(run("draw", "fail").stderr, /Cannot reach AdCraft.*Check status/s);
});

test("CLI-only stop with a fresh home and absent checkout finds no owned services", async (t) => {
  const { json } = await cli(t);
  const result = json("stop");
  assert.deepEqual(result.stopped, []);
  assert.deepEqual(result.skipped, []);
});

test("config set, get and unset persist only the named settings", async (t) => {
  const { json, dir } = await cli(t);
  const output = join(dir, "我的图片");
  json("config", "set", "output-dir", "我的图片");
  json("config", "set", "tools.ffmpeg", "ffmpeg");
  json("config", "set", "start_command", '["node","my server.mjs"]');
  assert.equal(json("config", "get", "output_dir").config.output_dir, output);
  assert.deepEqual(json("config", "get").config.start_command, ["node", "my server.mjs"]);
  json("config", "unset", "start_command");
  json("config", "unset", "output-dir");
  const config = json("config", "get").config;
  assert.equal(config.start_command, null);
  assert.equal(config.output_dir, join(dir, "settings", "outputs"));
  assert.equal(config.tools.ffmpeg, join(dir, "ffmpeg"));
  const persisted = JSON.parse(await readFile(join(dir, "settings", "config.json"), "utf8"));
  assert.ok(!("url" in persisted));
  assert.ok(!("repo" in persisted));
});

test("previews become temporary files outside the output folder, --no-save writes none", async (t) => {
  const { json, dir } = await cli(t);
  const args = ["draw", "picture", "--output-dir", "海报"];
  assert.equal(json(...args, "--no-save").images, undefined);
  assert.deepEqual(await readdir(dir), []);
  const data = json(...args);
  assert.deepEqual((await readdir(dir)).map((name) => name.replace(/-[^-]+$/, "")), ["adcraft-previews"]);
  assert.ok(!JSON.stringify(data).includes(image));
  assert.notEqual(json(...args).images[0], data.images[0]);
  assert.equal((await readFile(data.images[0])).toString("base64"), image);
});

test("Ctrl+C exits 130 promptly without assuming a generation started", async (t) => {
  const { run } = await cli(t);
  const status = run("status");
  assert.equal(status.status, 130);
  assert.match(status.stderr, /Interrupted/);
  assert.doesNotMatch(status.stderr, /generation continues/i);
  const before = performance.now();
  const result = run("draw", "interrupt");
  assert.equal(result.status, 130);
  assert.match(result.stderr, /may continue in AdCraft/i);
  assert.ok(performance.now() - before < 2000);
  const json = run("draw", "interrupt", "--json");
  assert.equal(json.status, 130);
  const { error } = JSON.parse(json.stdout);
  assert.equal(error.code, "cancelled");
  assert.equal(error.message, result.stderr.trim());
});

test("terminal errors use real flags and commands while JSON keeps MCP diagnostics", async (t) => {
  const { run } = await cli(t, { mock: false });
  const args = ["draw", "poster", "--aspect-ratio", "21:9"];
  const failed = run(...args);
  assert.equal(failed.status, 2);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /--aspect-ratio.*1:1.*16:9/);
  assert.doesNotMatch(failed.stderr, /arguments\./);
  const json = JSON.parse(run(...args, "--json").stdout);
  assert.match(json.error.message, /arguments\.aspect_ratio/);
});

test("terminal follow-ups show a usable wait command and keep node errors visible", async (t) => {
  const { run, json } = await cli(t);
  const result = run("draw", "pending");
  const next = result.stdout.match(/^Next +(.+)$/m)[1];
  assert.equal(next, `node ${fileURLToPath(script)} wait --project-id proj_a --node-ids node_1 --node-ids node_2`);
  assert.match(result.stdout, /No reference image/);
  assert.doesNotMatch(result.stdout, /adcraft_|next:|arguments:|why:/);
  assert.deepEqual(json("draw", "pending").next[0].arguments, { project_id: "proj_a", node_ids: ["node_1", "node_2"] });
});

test("terminal status names the usable models and the providers that need a key",
  { skip: !process.env.ADCRAFT_TEST_URL }, async (t) => {
    const { run, json } = await cli(t, { mock: false });
    const status = run("status");
    assert.equal(status.status, 0, status.stderr);
    const { models, next, providers_needing_keys: providers } = json("status");
    assert.ok(next.length && models.length && providers.length);
    for (const name of [...models.map((model) => model.model_ref), ...providers]) assert.ok(status.stdout.includes(name), name);
    assert.ok(status.stdout.includes(process.env.ADCRAFT_TEST_URL));
    assert.match(status.stdout, /default/i);
    assert.doesNotMatch(status.stdout, /available:|adcraft_|arguments:|repo: —|state: ready/);
    assert.ok(status.stdout.trim().split("\n").length < 15);
  });

test("terminal draw shows a real file, project and canvas, and projects makes the same project easy to find",
  { skip: !process.env.ADCRAFT_TEST_URL }, async (t) => {
    await verifyFake();
    const { run, json } = await cli(t, { mock: false, timeout: 18000 });
    const title = "柠檬汽水 " + Date.now();
    const result = run("draw", title, "--no-open", "--model", "fake:deterministic-image", "--wait-seconds", "12");
    assert.equal(result.status, 0, result.stderr);
    const path = result.stdout.match(/^Saved\s+(.+)$/m)?.[1];
    assert.ok(path, result.stdout);
    assert.ok((await readFile(path)).length > 0);
    assert.doesNotMatch(result.stdout, /asset id|asset version|media url|role:|state: ready/);
    const [project] = json("projects", title).projects;
    const listing = run("projects", title);
    for (const text of [result.stdout, listing.stdout]) {
      for (const value of [title, project.id, project.canvas_url]) assert.ok(text.includes(value));
      assert.ok(!text.includes(project.workflow_id));
    }
    assert.ok(listing.stdout.trim().split("\n").length <= 3);
  });

test("terminal model failures and cost decisions offer CLI actions without replaying a prompt",
  { skip: !process.env.ADCRAFT_TEST_URL }, async (t) => {
    await verifyFake();
    const { run, json } = await cli(t, { mock: false });
    const bad = run("draw", "poster", "--model", "no_such_model");
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /adcraft open models/);
    assert.doesNotMatch(bad.stderr, /adcraft_/);
    const args = ["draw", "private prompt", "--media", "video", "--model", "fake:deterministic-video",
      "--duration-seconds", "5", "--resolution", "720p"];
    const decision = run(...args);
    assert.match(decision.stdout, /1 video.*fake:deterministic-video.*5s.*720p/);
    assert.match(decision.stdout, /--confirm-cost/);
    assert.doesNotMatch(decision.stdout, /private prompt|adcraft_|arguments:|why:/);
    const { next } = json(...args);
    assert.equal(next[0].arguments.prompt, "private prompt");
    assert.notEqual(next[0].arguments.confirm_cost, true);
  });

test("CLI reads the live mock without launching a browser", { skip: !process.env.ADCRAFT_TEST_URL }, async (t) => {
  const { json } = await cli(t, { mock: false });
  const data = json("open", "home", "--no-launch");
  assert.equal(data.opened, false);
  assert.equal(new URL(data.url).origin, new URL(process.env.ADCRAFT_TEST_URL).origin);
});
