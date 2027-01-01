/**
 * The single definition of everything the skill can do. The MCP server and the command line are both generated from
 * this list, so a capability added here appears in both.
 *
 * Schemas use only: type, properties, enum, default, minimum, maximum, minLength, maxLength, items, minItems, maxItems,
 * required, additionalProperties. Hosts differ in how much more of JSON Schema they accept.
 */

/** Hosts cut tool calls off at 60 seconds by default. Previews and saving files come on top of this wait. */
export const MAX_WAIT_SECONDS = 45;
export const DEFAULT_WAIT_SECONDS = 40;

export const ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4"];
export const PAGES = ["canvas", "home", "projects", "assets", "models", "trash", "logs"];

const PROJECT_ID = {
  type: "string",
  description: 'Project id (proj_...). Omit for the project this conversation is using; "last" means the most recent one.',
};
const WAIT_SECONDS = {
  type: "integer",
  minimum: 0,
  maximum: MAX_WAIT_SECONDS,
  default: DEFAULT_WAIT_SECONDS,
  description: "How long to wait for a result before returning the current progress.",
};
const CONFIRM_COST = {
  type: "boolean",
  default: false,
  description: "Only after explicit agreement to the named provider charge, or to a clearly labeled free mock run.",
};
const COST_ID = {
  type: "string",
  description: "Names the plan the user agreed to. Copy it from the confirmation.",
};
const OPEN = {
  type: "boolean",
  default: true,
  description:
    "Show the project canvas in the user's browser. A canvas that was opened within the past hour is not opened again, because it updates itself. Use adcraft_open to bring it back.",
};
const TITLE = { type: "string", maxLength: 120 };
const SAVE = { type: "boolean", default: true, description: "Also save finished files on this computer." };
const OUTPUT_DIR = { type: "string", description: "Folder for saved files. Omit for the default output folder." };
const REFERENCES = {
  type: "array",
  maxItems: 14,
  items: { type: "string", minLength: 1 },
  description:
    "Pictures the result should be based on: local file paths, asset ids (asset_...) or node ids (node_...). AdCraft cannot send video or sound as a reference.",
};
const ASPECT_RATIO = { type: "string", enum: ASPECT_RATIOS, description: "Width to height. Omit for the model default." };
const DURATION = { type: "number", minimum: 1, maximum: 600, description: "Length in seconds, for video and audio." };
const RESOLUTION = { type: "string", enum: ["480p", "720p", "1080p"], description: "Video resolution." };

const string = (maxLength = 160) => ({ type: "string", minLength: 1, maxLength });
const oneOf = (...values) => ({ type: "string", enum: values });
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const list = (items, maxItems, minItems = 0) => ({ type: "array", items, minItems, maxItems });
const ID = string();
const SHOT_NUMBER = { type: "integer", minimum: 1, maximum: 200 };
const AGENT = object({
  role: oneOf("main", "planning", "storyboard", "image", "video", "audio", "review", "other"),
  label: { ...string(80), minLength: 0 }, model: { ...string(), minLength: 0 },
}, ["role", "label"]);
const ABILITY = object({
  state: oneOf("available", "unavailable", "unknown"), tool: string(), model: string(),
  runs_in: oneOf("main", "subagent", "both", "none"), reason: string(400),
}, ["state"]);
const KINDS = ["text", "reference_input", "image", "video", "audio", "file_return"];
const SECONDS = { type: "number", minimum: 0, maximum: 600 };
const PLAN_ITEM = object({
  item_key: string(60),
  purpose: oneOf("script", "note", "product_main", "product_view", "keyframe", "picture", "clip", "music", "voice", "film"),
  title: string(200), prompt: { ...string(20000), minLength: 0 }, text: { ...string(60000), minLength: 0 },
  shot: object({ number: { ...SHOT_NUMBER, maximum: 60 }, seconds: { ...SECONDS, maximum: 60 } }, ["number", "seconds"]),
  aspect_ratio: string(9), seconds: SECONDS, needs_audio: { type: "boolean" }, use_node_id: ID,
  inputs: list(object({ item_key: string(60), node_id: ID, asset_id: ID, version_id: ID, instruction: string(400) }), 20),
}, ["item_key", "purpose", "title"]);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const LOCAL_CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Runs programs from the AdCraft folder, outside a host's sandbox, and can download packages. Hosts should ask first. */
const LAUNCHES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
/** These can send the user's prompt and references to the configured model provider. */
const GENERATES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const modules = new Set();
const load = module => import(`./ops/${module}.mjs`);
const operation = (module, name) => {
  modules.add(module);
  return async (ctx, input) => (await load(module))[name](ctx, input);
};
export const loadOperations = () => Promise.all([...modules].map(load));

// A single request timeout is insufficient for a batch of downloads or polling and preview.
// Leave time for the reply and stop outstanding HTTP work when the call expires.
export async function invokeTool(tool, args, context, options, budgetMs = MAX_WAIT_SECONDS * 1000 - 500) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([options.signal, deadline.signal]);
  const ctx = context({ ...options, signal });
  const input = args.wait_seconds > DEFAULT_WAIT_SECONDS ? { ...args, wait_seconds: DEFAULT_WAIT_SECONDS } : args;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new DOMException("AdCraft did not answer in time.", "TimeoutError");
      reject(error);
      deadline.abort(error);
    }, budgetMs);
  });
  try {
    signal.throwIfAborted();
    return await Promise.race([tool.run(ctx, input), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// CLI help text is separate from the portable schema sent to MCP hosts.
const help = new WeakMap();
export const fieldHelp = field => help.get(field);

function tool({ name, title, description, properties = {}, required = [], annotations, positional = null, run }) {
  const fields = {};
  for (const [key, { description: hint, ...field }] of Object.entries(properties)) {
    if (hint) help.set(field, hint);
    fields[key] = field;
  }
  return {
    name,
    title,
    description,
    inputSchema: object(fields, required),
    annotations: { title, ...annotations },
    /** Field filled by the bare argument on the command line: `adcraft draw "a red kite"`. */
    positional,
    run,
  };
}

export const TOOLS = [
  tool({
    name: "adcraft_status",
    title: "Check AdCraft",
    description:
      "Check local AdCraft, usable models and the selected project's executor, connection and reported abilities. Check this session's actual tools before adcraft_takeover.",
    properties: { project_id: PROJECT_ID },
    annotations: READ_ONLY,
    run: operation("system", "status"),
  }),
  tool({
    name: "adcraft_start",
    title: "Start AdCraft",
    description:
      "Start AdCraft on this computer. Call it when another tool reports that AdCraft is not running, then repeat that call. Starts only what is missing and never restarts a running service.",
    properties: {
      install: {
        type: "boolean",
        default: false,
        description:
          "Run the project's own installer first when dependencies are missing. Takes minutes and downloads packages, so ask the user before setting it.",
      },
      folder: {
        type: "string",
        minLength: 1,
        description: "Folder that contains AdCraft, as given by the user. Needed only when AdCraft was not found; it is remembered.",
      },
      wait_seconds: WAIT_SECONDS,
    },
    annotations: LAUNCHES,
    run: operation("system", "start"),
  }),
  tool({
    name: "adcraft_open",
    title: "Open AdCraft in the browser",
    description:
      "Open an AdCraft page in the user's default browser and return its address. The canvas page is where the user edits nodes, rearranges the board and reviews results by hand.",
    properties: {
      page: { type: "string", enum: PAGES, default: "canvas", description: '"models" is where the user enters API keys and picks models.' },
      project_id: PROJECT_ID,
      launch: { type: "boolean", default: true, description: "False returns the address without opening a browser." },
    },
    annotations: { ...LOCAL_CHANGE, idempotentHint: true },
    positional: "page",
    run: operation("system", "open"),
  }),
  tool({
    name: "adcraft_projects",
    title: "List projects",
    description: "List AdCraft projects, most recently changed first. Use it to continue earlier work.",
    properties: {
      query: { type: "string", description: "Only projects whose name contains this text, or the one with this ID." },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
    },
    annotations: READ_ONLY,
    positional: "query",
    run: operation("projects", "listProjects"),
  }),
  tool({
    name: "adcraft_new_project",
    title: "Create a project",
    description:
      "Create an empty canvas. Ask once who should do a new project if unspecified. For Codex, call adcraft_takeover before planning or generating.",
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      description: { type: "string", maxLength: 2000, default: "" },
      style_id: { type: "string", description: "Style from adcraft_styles. Omit for the platform default." },
      open: OPEN,
    },
    required: ["name"],
    annotations: LOCAL_CHANGE,
    positional: "name",
    run: operation("projects", "newProject"),
  }),
  tool({
    name: "adcraft_draw",
    title: "Generate an image, video or audio clip",
    description:
      "Put an image, clip or audio request on the canvas. Codex creates waiting tasks for adcraft_claim. With provider, AdCraft generates the media. Ask before paying, use adcraft_wait for progress and never substitute for a failed or placeholder result.",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 8000, description: "What to generate, in any language. Visual detail may be added to a short request, but no text, slogans, brands or people the user did not mention." },
      media: { type: "string", enum: ["image", "video", "audio"], default: "image" },
      project_id: PROJECT_ID,
      title: { ...TITLE, description: "Short name for the canvas and the saved file. Omit to use the first phrase of the prompt." },
      count: { type: "integer", minimum: 1, maximum: 4, default: 1, description: "Number of independent results." },
      aspect_ratio: ASPECT_RATIO,
      duration_seconds: DURATION,
      resolution: RESOLUTION,
      with_sound: { type: "boolean", description: "Generate a native soundtrack, for video models that support it." },
      references: REFERENCES,
      model: { type: "string", description: "Exact model reference from adcraft_status. Omit for the user's default model." },
      confirm_cost: CONFIRM_COST,
      cost_id: COST_ID,
      open: OPEN,
      save: SAVE,
      output_dir: OUTPUT_DIR,
      wait_seconds: WAIT_SECONDS,
    },
    required: ["prompt"],
    annotations: GENERATES,
    positional: "prompt",
    run: operation("draw", "draw"),
  }),
  tool({
    name: "adcraft_redraw",
    title: "Change an existing result",
    description:
      "Redo one node. For Codex, use shot_number and media to target a keyframe or clip, then adcraft_claim. Earlier versions remain viewable. With provider, variant adds a node and replace reruns the original. Same payment rules as adcraft_draw.",
    properties: {
      instruction: { type: "string", minLength: 1, maxLength: 8000, description: "The change to make, or for replace the full new prompt." },
      node_id: { type: "string", description: "Node to change. Omit for the latest result of this conversation." },
      shot_number: SHOT_NUMBER,
      media: oneOf("image", "video"),
      project_id: PROJECT_ID,
      mode: { type: "string", enum: ["variant", "replace"], default: "variant" },
      title: { ...TITLE, description: "New name. When omitted, a variant numbers the original's name and a replacement keeps it." },
      aspect_ratio: ASPECT_RATIO,
      duration_seconds: DURATION,
      resolution: RESOLUTION,
      references: REFERENCES,
      confirm_cost: CONFIRM_COST,
      cost_id: COST_ID,
      open: OPEN,
      save: SAVE,
      output_dir: OUTPUT_DIR,
      wait_seconds: WAIT_SECONDS,
    },
    required: ["instruction"],
    annotations: GENERATES,
    positional: "instruction",
    run: operation("draw", "redraw"),
  }),
  tool({
    name: "adcraft_run",
    title: "Generate nodes that are waiting on the canvas",
    description:
      "Run nodes for one executor. In a Codex project all_drafts skips provider overrides. Run each such node separately by ID only after the user approves the cost. Claim ready Codex work with adcraft_claim.",
    properties: {
      project_id: PROJECT_ID,
      node_ids: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 }, description: "Nodes to run. Omit together with all_drafts." },
      all_drafts: { type: "boolean", default: false, description: "Run every draft that can run." },
      retry_failed: { type: "boolean", default: false, description: "Also run nodes that failed before and redo cancelled Codex work. Ask the user first, as a provider may charge again." },
      confirm_cost: CONFIRM_COST,
      cost_id: COST_ID,
      wait_seconds: WAIT_SECONDS,
    },
    annotations: GENERATES,
    run: operation("draw", "run"),
  }),
  tool({
    name: "adcraft_canvas",
    title: "Read the canvas",
    description: "Read a project's nodes, connections, progress and results. This tool never edits or generates anything itself.",
    properties: {
      project_id: PROJECT_ID,
      node_ids: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 }, description: "Only these nodes." },
      include_prompts: { type: "boolean", default: false, description: "Include the full generation prompts." },
      previews: { type: "boolean", default: false, description: "Attach small preview pictures of finished nodes." },
    },
    annotations: READ_ONLY,
    run: operation("canvas", "canvas"),
  }),
  tool({
    name: "adcraft_wait",
    title: "Wait for progress",
    description:
      "Wait for AdCraft's provider or director. Returns immediately when this conversation needs to work. Use adcraft_tasks and adcraft_claim then.",
    properties: {
      project_id: PROJECT_ID,
      node_ids: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 }, description: "Omit to wait for everything that is running." },
      turn_id: { type: "string", description: "Director turn from adcraft_chat or adcraft_answer." },
      wait_seconds: WAIT_SECONDS,
    },
    annotations: READ_ONLY,
    run: operation("canvas", "wait"),
  }),
  tool({
    name: "adcraft_chat",
    title: "Talk to the AdCraft director",
    description:
      "For provider projects, send the user's message to AdCraft's director to plan a complete ad. Relay questions with adcraft_answer. For Codex, direct the work in this conversation with adcraft_takeover and adcraft_plan.",
    properties: {
      message: {
        type: "string",
        minLength: 1,
        maxLength: 16000,
        description: "The user's own words, unchanged and in their language. Do not add wishes, names or slogans they did not mention.",
      },
      project_id: PROJECT_ID,
      mention_node_ids: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 }, description: "Canvas nodes the message is about." },
      references: { ...REFERENCES, description: "Pictures the message is about: local file paths or asset ids (asset_...)." },
      open: OPEN,
      wait_seconds: WAIT_SECONDS,
    },
    required: ["message"],
    annotations: GENERATES,
    positional: "message",
    run: operation("director", "chat"),
  }),
  tool({
    name: "adcraft_answer",
    title: "Answer the director",
    description:
      "Send the user's choice to AdCraft's provider director using the pending option keys. For Codex, the main agent decides here within the user's brief.",
    properties: {
      pending_id: { type: "string", minLength: 1, description: "Id of the pending question." },
      project_id: PROJECT_ID,
      action: { type: "string", description: "One of the actions the question lists, for example select, custom, skip, delegate, accept or retry." },
      choices: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 }, description: "Option keys the user picked. For several questions at once use question_key=option_key." },
      text: { type: "string", maxLength: 8000, description: "The user's own answer or revision request." },
      files: { type: "array", maxItems: 10, items: { type: "string", minLength: 1 }, description: "Local files or asset ids, when the question asks for product or reference media." },
      confirm_cost: CONFIRM_COST,
      cost_id: COST_ID,
      wait_seconds: WAIT_SECONDS,
    },
    required: ["pending_id"],
    annotations: GENERATES,
    run: operation("director", "answer"),
  }),
  tool({
    name: "adcraft_upload",
    title: "Upload media to a project",
    description: "Copy local pictures, videos or sound files into a project. Pictures can then be used as references.",
    properties: {
      paths: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1 } },
      project_id: PROJECT_ID,
      place_on_canvas: { type: "boolean", default: true, description: "Also show each file as a node on the canvas." },
    },
    required: ["paths"],
    annotations: LOCAL_CHANGE,
    positional: "paths",
    run: operation("assets", "upload"),
  }),
  tool({
    name: "adcraft_save",
    title: "Save results to this computer",
    description: "Save finished results as files and return their paths. Existing files are kept unless overwrite is true.",
    properties: {
      project_id: PROJECT_ID,
      node_ids: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 }, description: "Omit to save every finished result of the project." },
      asset_ids: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 } },
      output_dir: OUTPUT_DIR,
      overwrite: { type: "boolean", default: false },
    },
    annotations: { ...LOCAL_CHANGE, destructiveHint: true },
    run: operation("assets", "save"),
  }),
  tool({
    name: "adcraft_styles",
    title: "Browse styles",
    description: "List the video styles that can guide a new project. Changes nothing.",
    properties: {
      query: { type: "string", description: "Only styles whose title or summary contains this text." },
      category: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
    },
    annotations: READ_ONLY,
    positional: "query",
    run: operation("projects", "styles"),
  }),
  tool({
    name: "adcraft_export",
    title: "Export the finished film",
    description:
      "Save the current hand-made cut or render locally. Set automatic only on explicit request to omit editor changes. Check adcraft_film before calling a film final.",
    properties: {
      project_id: PROJECT_ID,
      automatic: { type: "boolean", default: false },
      node_id: { type: "string", description: "Editing node. Omit when the project has only one." },
      output_dir: OUTPUT_DIR,
      wait_seconds: WAIT_SECONDS,
    },
    annotations: LOCAL_CHANGE,
    run: operation("film", "exportFilm"),
  }),
  tool({
    name: "adcraft_cancel",
    title: "Stop running generations",
    description: "Cancel one Codex task by task_id, or the current run when omitted. Previously dispatched provider work may still be billed.",
    properties: { project_id: PROJECT_ID, task_id: ID },
    annotations: { ...LOCAL_CHANGE, destructiveHint: true, idempotentHint: true },
    run: operation("canvas", "cancel"),
  }),
  tool({
    name: "adcraft_takeover",
    title: "Check in as the Codex supervisor",
    description: "Main agent only. Inspect tools and workers without samples. Report six abilities and explain gaps. Set confirm_model_change only after approval, use_codex only if requested here. Give node_id for one node only. Read facts, tasks and unsent files.",
    properties: {
      project_id: PROJECT_ID, node_id: ID, use_codex: { type: "boolean", default: false }, open: OPEN,
      confirm_model_change: { type: "boolean", default: false },
      label: string(120), client_version: string(80),
      abilities: object(Object.fromEntries(KINDS.map(kind => [kind, ABILITY])), KINDS),
      agent_model: object({ requested: string(), used: string(), available: list(string(), 40), reason: string(400) }),
    },
    required: ["abilities", "agent_model"],
    annotations: LOCAL_CHANGE,
    run: operation("codex", "takeover"),
  }),
  tool({
    name: "adcraft_plan",
    title: "Write the storyboard to the canvas",
    description: "Plan without running. Reuse item_key. Scripts and notes take a worker prompt, or finished text with its author in writer. Media need prompts. Keyframes and clips need shot number and seconds. Inputs name item_key, node_id or asset_id with version_id. Ask before replace_finished.",
    properties: {
      project_id: PROJECT_ID, target_seconds: SECONDS, aspect_ratio: string(9),
      items: list(PLAN_ITEM, 80, 1), writer: AGENT, replace_finished: { type: "boolean", default: false },
    },
    required: ["items"], annotations: LOCAL_CHANGE,
    run: operation("codex", "plan"),
  }),
  tool({
    name: "adcraft_tasks",
    title: "Inspect Codex work by shot",
    description: "List waiting and working tasks, queued dependencies, blocked and failed attempts, plus local files to review or resubmit. Filter by shot or node.",
    properties: { project_id: PROJECT_ID, shot_number: SHOT_NUMBER, node_id: ID, status: { ...oneOf("open", "all"), default: "all" } },
    annotations: READ_ONLY,
    run: operation("codex", "tasks"),
  }),
  tool({
    name: "adcraft_claim",
    title: "Prepare a Codex assignment",
    description: "Main agent only. Name the reported worker model or claim as main for main-only tools. Use own_file for the exact file the user named. Check recovered outputs first. Pass each subagent_prompt in full. Only take_over to intentionally replace a live claim.",
    properties: { project_id: PROJECT_ID, task_ids: list(ID, 20, 1), ...AGENT.properties,
      take_over: { type: "boolean", default: false }, own_file: { type: "boolean", default: false } },
    required: ["task_ids", "role", "label"], annotations: LOCAL_CHANGE,
    run: operation("codex", "claim"),
  }),
  tool({
    name: "adcraft_report",
    title: "Report progress or stop one attempt",
    description: "Give a real stage and short note, release the assignment or report blocked or failed with problem, message and retryable. Missing tools block only their own tasks.",
    properties: {
      project_id: PROJECT_ID, task_id: ID,
      stage: oneOf("preparing", "designing", "generating", "checking", "submitting", "release", "blocked", "failed"),
      note: string(300), message: string(1024), retryable: { type: "boolean", default: false },
      problem: oneOf("ability_missing", "permission_denied", "quota_exhausted", "model_unavailable", "content_refused", "input_unusable", "tool_error", "other"),
    },
    required: ["task_id", "stage"], annotations: LOCAL_CHANGE,
    run: operation("codex", "report"),
  }),
  tool({
    name: "adcraft_submit",
    title: "Return a reviewed result",
    description: "Main agent only. For scripts, text or file is the complete readable script. Optional structured_content adds fields like shots. No duplicate content needed. For files send absolute path and reviewed file_sha256. Keep generated files in out. Name maker, method, tool and checks. Use local_composition only for audio mixes with contains_version_ids or explicitly requested video previews.",
    properties: {
      project_id: PROJECT_ID, task_id: ID, file: string(4096), file_sha256: { type: "string", minLength: 64, maxLength: 64 },
      text: { ...string(60000), minLength: 0 }, structured_content: { type: "object", additionalProperties: true },
      method: oneOf("native_tool", "model_text", "local_composition", "user_file"),
      agent: AGENT, tool: { ...string(), minLength: 0 }, model: { ...string(), minLength: 0 }, review_note: string(600),
      contains_version_ids: list(ID, 8),
      allow_local_composition: { type: "boolean", default: false },
    },
    required: ["task_id", "method", "agent", "review_note"], annotations: LOCAL_CHANGE,
    run: operation("codex", "submit"),
  }),
  tool({
    name: "adcraft_versions",
    title: "Review or restore a node version",
    description: "List versions or show one by version_id. Restore with the user's consent and the expected_current_version_id you saw. Earlier versions stay available.",
    properties: {
      project_id: PROJECT_ID, node_id: ID, action: { ...oneOf("list", "show", "restore"), default: "list" },
      version_id: ID, expected_current_version_id: ID,
    },
    required: ["node_id"], annotations: LOCAL_CHANGE,
    run: operation("executor", "versions"),
  }),
  tool({
    name: "adcraft_film",
    title: "Check or assemble the film",
    description: "Check numbered shots, sound, duration and export freshness. Assemble places clips and music on the timeline. Use allow_incomplete only for a preview.",
    properties: {
      project_id: PROJECT_ID, editing_node_id: ID, action: { ...oneOf("check", "assemble"), default: "check" },
      allow_incomplete: { type: "boolean", default: false },
    },
    annotations: LOCAL_CHANGE,
    run: operation("executor", "film"),
  }),
  tool({
    name: "adcraft_executor",
    title: "Change who does the work",
    description: "Only with the user's agreement, switch one node or return the project to provider. Set confirm_cost only after explicit acceptance of provider billing. To switch a project to Codex use adcraft_takeover.",
    properties: { project_id: PROJECT_ID, node_id: ID, executor: oneOf("provider", "codex", "inherit"), confirm_cost: CONFIRM_COST },
    required: ["executor"], annotations: { ...GENERATES, destructiveHint: true },
    run: operation("executor", "executor"),
  }),
];

export function findTool(name) {
  return TOOLS.find((item) => item.name === name) ?? null;
}
