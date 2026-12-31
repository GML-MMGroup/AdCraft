# A guided advertisement with configured providers

Use this guide only for a `provider` project. For a `codex` project, follow
the [Codex workflow](codex.md). Check node overrides before starting work.

1. For a new, separate campaign, use `adcraft_new_project` with its name. If the
   user wants a particular style, find its `style_id` via `adcraft_styles` first.
   Otherwise `adcraft_chat` can create the initial project. Pass the user's
   brief verbatim as `message`, in its original language. Never rewrite it or
   add goals, brand names or slogans. Pass user-identified references as
   `references` and existing nodes as `mention_node_ids`.
2. Keep the returned `project.id` for all later calls. While a turn is working,
   call `adcraft_wait` with `project_id` and `turn_id`. Share the director's
   reply. A draft plan or a finished turn does not mean a film is ready.
3. For a `pending` decision, read `how_to_answer` and show the prompt, question
   labels, option keys, recommendations, selection limits and available actions.
   Explain any choice that requires a file or a visit to the canvas. Never
   add a recommendation yourself. Ask once and pause. A recommendation is
   never consent.
4. On the user's response call `adcraft_answer` with `project_id`,
   `pending_id: pending.id` and the listed `action` matching their intent.

   - For one question, send only chosen keys, for example `choices: ["B"]`.
     Use multiple keys only when allowed. For several questions, qualify each
     choice, for example `["Q1=B", "Q2=A"]`, using the actual keys.
   - Preserve free text exactly. For a single answer use `text`. For several
     answers follow `how_to_answer` for custom values in `choices`. For file
     requests, use `files` with user-selected absolute paths or asset IDs in
     the requested order. Ask for a JPEG or PNG export of HEIC photos.
     Check the action's `needs`.
   - For `open_canvas`, use `adcraft_open` on the project, explain the remaining
     manual step and wait for the user. Read the canvas again to resume.
   - Never skip, accept, delegate, retry or exclude an option on the user's
     behalf. If their answer is ambiguous, ask them to clarify.
   - When the browser has changed the question, present the new question.
     To resume after a break, call `adcraft_wait` with only the project ID. It
     returns the director's last message and the open question. Do not send a
     second brief to answer a pending question.

5. When the user requests generation of specific drafts, use `adcraft_run` with
   their `node_ids`. Scope retries to the failed IDs they want retried. Check
   costs on answers, runs and revisions alike. On `needs_confirmation`, relay
   `cost.items` (counts, models, durations and resolutions when supplied) and
   `cost.billed_by`. Paid video and batches of more than four paid items need
   explicit approval. Never guess prices, split batches to avoid consent or
   enable automatic generation. A suggested call never grants consent.
   Only after approval in this conversation, add `confirm_cost: true` to
   the suggested arguments and keep the quoted `cost_id`.
   If the scope changes, get a fresh cost check. Use `adcraft_wait` on the
   selected nodes. Unless the user declined saving, use `adcraft_save` for
   any unsaved ready results and report their full paths.
6. For the final cut, confirm the editing node and its clips are ready on the
   canvas, then use `adcraft_export` with `project_id` and the editing node's
   `node_id`. This renders locally. Return the actual file path and canvas link.
   If editing is incomplete, say what still needs work and link the canvas.

## One picture or clip

Use `adcraft_draw` with the user's references. Keep the defaults for model,
opening and saving unless asked otherwise. A short prompt can use lighting
or framing details. Never invent people, brands, slogans or lettering.
To animate an image, request video with that picture in `references`.
Use `adcraft_redraw` in `variant` mode to keep the original node. A video or
audio variant is a new take from its prompt. Use `replace` only on explicit
request, with the full revised prompt. Apply the same cost rules as above.
