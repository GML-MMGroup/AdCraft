/**
 * The single definition of everything the skill can do. The MCP server and the command line are both generated from
 * this list, so a capability added here appears in both.
 *
 * Schemas use only: type, enum, default, minimum, maximum, minLength, maxLength, items, minItems, maxItems,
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
  description: "Set to true only after the user has agreed, in this conversation, to pay for this generation.",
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

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const LOCAL_CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Runs programs from the AdCraft folder, outside a host's sandbox, and can download packages. Hosts should ask first. */
const LAUNCHES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
/** These can send the user's prompt and references to the configured model provider. */
const GENERATES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const operation = (module, name) => async (ctx, input) => (await import(`./ops/${module}.mjs`))[name](ctx, input);

function tool({ name, title, description, properties = {}, required = [], annotations, positional = null, run }) {
  return {
    name,
    title,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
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
      "Report whether AdCraft is installed and running on this computer, its addresses, which models are ready, what needs fixing and the command that stops it. Changes nothing.",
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
      query: { type: "string", description: "Only projects whose name contains this text." },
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
      "Create an empty project and make it the one this conversation uses. Not needed before adcraft_draw or adcraft_chat: both create a project when there is none.",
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
      "Generate media from a prompt and put it on the AdCraft canvas. Best for one-off pictures, clips and music. To animate a picture, draw a video with the picture in references. Returns previews, saved file paths and the canvas address. Slow results come back as working: continue with adcraft_wait. Paid video needs the user's agreement first (confirm_cost). For a complete advertisement use adcraft_chat. If a result is a placeholder or fails, tell the user and never make a substitute yourself.",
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
      'Change something already on the canvas, such as "make it night". mode "variant" keeps the original and adds a new result: a picture is drawn again with the original as reference, while a video or sound clip is generated anew from its own prompt plus the change. mode "replace" rewrites the same node and generates it again. Same waiting and cost rules as adcraft_draw.',
    properties: {
      instruction: { type: "string", minLength: 1, maxLength: 8000, description: "The change to make, or for replace the full new prompt." },
      node_id: { type: "string", description: "Node to change. Omit for the latest result of this conversation." },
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
      "Start generation for nodes that already exist as drafts, for example storyboard or video nodes prepared by the AdCraft director or by the user in the browser. Same waiting and cost rules as adcraft_draw.",
    properties: {
      project_id: PROJECT_ID,
      node_ids: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 }, description: "Nodes to run. Omit together with all_drafts." },
      all_drafts: { type: "boolean", default: false, description: "Run every draft that can run." },
      retry_failed: { type: "boolean", default: false, description: "Also run nodes that failed before. The provider may charge again, so ask the user first." },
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
      "Wait until running generations or a director reply finish, or until wait_seconds pass, then report the state with previews. Call again while the state is working. This tool never edits or generates anything itself.",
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
      "Send a message to AdCraft's own director agent, which plans complete advertisements step by step: concept, product, characters, scenes, script, storyboard, video and music. Returns its reply and, when it needs a decision, a pending question. Put that question to the user and send their choice with adcraft_answer. Do not decide for them.",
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
      "Answer the pending question returned by adcraft_chat, adcraft_wait or adcraft_canvas. Use the option keys and actions listed in that question. Returns the next question or the updated progress.",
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
      "Render a project's editing node into one video file on this computer and save it. Runs locally and is free. Needs an editing node whose clips are ready.",
    properties: {
      project_id: PROJECT_ID,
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
    description: "Cancel the project's running generation. Work the provider has already started may still be billed.",
    properties: { project_id: PROJECT_ID },
    annotations: { ...LOCAL_CHANGE, destructiveHint: true, idempotentHint: true },
    run: operation("canvas", "cancel"),
  }),
];

export function findTool(name) {
  return TOOLS.find((item) => item.name === name) ?? null;
}
