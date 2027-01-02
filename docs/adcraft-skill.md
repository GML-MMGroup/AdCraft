# Use AdCraft in a local AI chat

[简体中文](adcraft-skill_zh.md)

Use a local AdCraft canvas to plan an ad, review each shot and keep earlier
versions. Choose who makes the material.

- **Use Codex** (`codex`) lets the main agent in your current conversation
  plan the work, delegate tasks and review files before returning them to
  AdCraft. The tools available in that session determine what it can make.
- **Use configured providers** (`provider`) lets AdCraft's director guide you
  in chat. AdCraft calls the models you configured. Providers
  may charge you.

Existing projects keep their setting. A node can have a different setting
from its project. For a new project, the assistant asks once if you haven't
specified a choice. Opening the plugin alone never switches a project.

**One node in a provider project.** After you agree, the assistant calls
`adcraft_takeover` with the `node_id`, the session's abilities, its worker
model report and `use_codex: true`. Only that node changes to Codex, and it
runs only that node. The project stays on `provider`.

## Before you install

1. Keep the full AdCraft folder on this computer, in a path without `%`. Follow [Getting started](getting-started.md)
   to set up the app and check that its local web page opens.
2. Open a terminal in the folder containing `apps`, `plugins` and `scripts`.
   Run `node --version`. Your chat app needs Node.js 20.3 or newer on this
   computer even if AdCraft runs in Docker. Use Node.js 22.12 or a later
   22 release for native setup.
3. **Only for provider work**, choose providers and defaults in **API Space**.
   Enter keys there only. Providers may receive your prompts and reference
   files. **Pictures and director messages can cost money** even without a
   separate approval prompt. Codex tasks need no AdCraft provider key.
   Your Codex plan, tool permissions and usage limits still apply.

## Install once per chat app

Choose one method. Plugins include the skill and a local tool connection
(MCP). A skill link uses the command line. Installing both can show duplicate
entries. Run the commands below from the AdCraft folder.

### ChatGPT desktop and Codex desktop

Open the full folder as a local project and restart the desktop app. In
**Plugins**, choose **AdCraft Local** (`adcraft-local`), find **AdCraft** and
press **+**. In a new local chat, type `@` and select AdCraft. A cloud chat
cannot reach the local app on your computer.

### Codex CLI

```text
codex plugin marketplace add .
codex plugin add adcraft@adcraft-local
codex plugin list --marketplace adcraft-local
```

Start a new `codex` session. Use `$adcraft` or type plain `@adcraft` before
your request. The `$` picker can show `$adcraft:adcraft`. Use `/plugins`
to check installation.

### Claude Code

```text
claude plugin marketplace add ./
claude plugin install adcraft@adcraft-local
claude plugin list
```

Keep the slash in `./`. Start a new session. Claude Code lists the skill
`/adcraft:adcraft` and the agent `@agent-adcraft:adcraft`. With the agent,
answer director questions and approve costs in the main conversation.

### Apps that read a skills folder

The first command previews the link. The second creates it under
`~/.agents/skills/adcraft` by default.

**Windows PowerShell**

```powershell
.\scripts\install-skill.ps1 -DryRun
.\scripts\install-skill.ps1
```

**macOS or Linux**

```sh
sh scripts/install-skill.sh --dry-run
sh scripts/install-skill.sh
```

For a different host, append the same option to both commands, such as
`-HostName claude` or `--host claude`. A standalone Claude skill uses
`/adcraft`. For a Codex project link, add `-HomeDir "<project>"` or
`--home "<project>"` with the full project path. Restart the chat app.

| Host choice | Folder under your home |
| --- | --- |
| `agents`, `codex`, `gemini`, `opencode`, `pi`, `devin` | `.agents/skills` |
| `claude`, `openclaw`, `vibe`, `hermes`, `cline`, `trae`, `kiro` | `.<host>/skills` |
| `vscode`, `copilot` | `.copilot/skills` |
| `kimi` | `.kimi-code/skills` |
| `nanobot` | `.nanobot/workspace/skills` |

Check which folder your app reads. Keep the `.adcraft-install` receipt beside
the link. The installer leaves existing entries alone if it cannot verify them.

## Open AdCraft

Try `@adcraft open AdCraft`. Use the entry for your app in place of
`@adcraft` in these examples. You can ask from an unrelated workspace.
The assistant has no reason to search that folder. If AdCraft isn't found,
give the full path of its folder.
The assistant passes it to `adcraft_start` as `folder` to remember it.
You decide whether to download missing dependencies.

Codex may ask before AdCraft starts or generates something. You can allow it
once, for the session or for good. Paid video still needs your approval in
the chat when using a configured provider.

## Let Codex direct an existing ad

> $adcraft Use my uploaded photos to make a 30-second Yibin noodle ad. You direct it in Codex. Give the product image, storyboard and video to GPT 6.3 Astra subagents.

Include the project name or ID if you have several. The main agent opens the
canvas and calls `adcraft_takeover` to read your decisions, creative direction,
open question, uploaded versions and unfinished tasks. It checks the tools
and model list without generating a test image. Refreshing the list keeps
your chosen worker model. Even if it is unavailable, only your approval
can change it. Each conversation
reports its own capabilities and model choice. Only the main agent can invoke
a tool marked `runs_in: "main"`.

### What depends on this Codex session?

AdCraft keeps the plan, accepted versions and task history on this computer.
Those records survive a conversation ending. The ability to generate or
mix a particular file depends on the tools, permissions and quota in that
conversation. A company gateway may have no media tools. Check the reported
abilities with `adcraft_status`. The examples below come from one profile.

| Work | What the session needs | Example or limit |
| --- | --- | --- |
| Script and shot list (`text`) | A model that writes text | The main agent can put timed shots on the canvas. |
| Uploaded references (`reference_input`) | A tool that accepts the assigned media files | A tool may accept pictures but lack video input. |
| Product pictures and keyframes (`image`) | An image generator | One 16:9 result was 1672 × 941. Exact dimensions vary. |
| Moving shots (`video`) | A video generator | None was available in the example session. Video analysis cannot make a clip. A video plugin with its own account or credits is an outside service, used only if you ask for it. |
| Music and voices (`audio`) | Sound generation and access to its result | In this profile, Sound returns WAV, up to 180 seconds per request. |
| Returning files (`file_return`) | The main agent can read local files and use `adcraft_submit` | AdCraft validates the actual file before storing a version. |
| Delegation | Subagent support, free slots and the requested model | With four slots, the main agent can direct up to three workers at once. |
| Editing and export | Finished source files and local AdCraft editing tools | Rendering locally cannot fill in a missing shot. |

### Follow the canvas

1. The main agent puts a storyboard on the canvas with `adcraft_plan`.
   A script supplied as text counts as finished, so `writer` has to name who
   wrote it, the main agent or a worker. A script still to be written gets a
   `prompt` instead, with its own task and maker.
   A 30-second cut could use six shots of 4, 4, 5, 6, 6 and 5 seconds.
   Once you authorise the full job, it makes routine choices like lighting
   and framing without asking again about settled details.
2. In a Codex project, `all_drafts` skips the provider overrides named in
   `provider_node_ids`. Each needs a separate run by ID and your explicit
   approval of the cost each time. After consent the assistant can instead
   use `adcraft_executor` to set a node to `inherit`, so that it uses Codex.
   A change during admission stops that request. Check the current settings
   before retrying.
3. Workers receive a brief and verified inputs. Only the main agent talks
   to AdCraft. It checks the actual file in the assignment's `out` folder,
   then submits its `file_sha256`, actual maker, tool and review note.
   `adcraft_tasks` shows what is ready, in progress or waiting for inputs.
4. A missing ability blocks the relevant work. If there's no video generator,
   you keep the script, pictures and other finished material. Codex never
   silently switches to a provider. You can resume in a session with the
   right tool or say “Use my uploaded clip for shot 3”. The assistant claims
   with `own_file: true` and submits only the file you named using
   `method: "user_file"` and its reviewed digest. If the shot is already
   blocked, it first runs that node again with `retry_failed: true`. The file
   can be outside `out`. No video generator is needed. Existing jobs keep
   their assignments if you later change executors.
5. Say “Redo only shot 3. Make the noodles thinner.” The earlier version
   stays available and the other shots stay put. Ask to compare or restore
   a result with `adcraft_versions`. Replacing accepted work needs your
   permission.
6. The timeline has one sound track. Finish voice and music. For each mix,
   use `adcraft_redraw` with the music `node_id`, `mode: "replace"` and
   `instruction: "Mix voice and music"`. Claim the new task, mix the two
   tracks and listen to the result. Submit the mix to `music` with
   `method: "local_composition"` and both current version IDs in
   `contains_version_ids`. Remix after either source changes. Audio mixing
   needs no special preview consent. A video composed from stills needs
   your explicit request and is always a **preview**. Pictures cannot use
   this method.
7. The assistant uses `adcraft_film` to check shots, sound and duration,
   assemble the timeline and check the result. While exporting, it waits
   with `adcraft_export`. Before calling a film **final**, check the actual
   playback, current clips, audible mix and length within one frame of the
   target. A recorded list of track versions cannot prove what you hear.

The automatic timeline uses the planned clips and one soundtrack. After
you edit it in the browser, Codex saves the editor’s current export as
**Hand-made cut, not checked**. If it is missing or out of date, export
again in the editor or ask for the automatic version (`automatic: true`).
Automatic exports omit your edits and leave them in place. This applies as
soon as one node of the project uses Codex. Projects without such a node
and older servers deliver the automatic version with a warning.
To replace your edits, confirm **Use the automatic timeline** in the Codex project’s editor.

For details, see the [Codex workflow](../plugins/adcraft/skills/adcraft/references/codex.md).

## Make a picture or clip with configured providers

> @adcraft Draw a square poster of an iced soda with condensation on the glass against a pale blue background.

In provider mode only AdCraft creates the media. The assistant can add details like
lighting to short prompts. It should leave out unrequested text, brands and
people. Export HEIC photos as JPEG or PNG before using them as references.

Look for the actual preview where supported, the full saved file path
(`saved_to`) and the canvas link. Files default to one project folder under
`~/.adcraft/outputs/`. For slow jobs the assistant checks progress with
`adcraft_wait`, then calls `adcraft_save` for ready files still unsaved unless
you declined saving. Each project's canvas opens automatically at most once
an hour and updates in place. Say “Reopen this canvas” to use `adcraft_open`.

Try “Keep the original and make the background sunset orange.” An image
variant uses the original as a reference if the model accepts another image.
A video or audio variant is a new take from the original prompt. It leaves
the existing footage or sound untouched. Ask explicitly to replace an existing
node.

## Make an ad with AdCraft's director

> @adcraft Start a new project for a 15-second vertical coffee ad. Show cold brew for commuters, from the first pour to the train arriving.

1. The assistant sends your brief unchanged to the director. Answer the
   questions in chat. Choose from the options or use your own words when
   offered. Share only files you want to use.
2. Review the script and storyboard on the canvas. Ask for revisions or
   specify which drafts to generate. The assistant leaves decisions to you.
3. Video and batches of more than four paid items require your approval.
   Review the model, quantity, duration, resolution and sound before agreeing
   to that run. Check prices with the provider. Cancellation may still incur costs.
4. Once the clips are ready and arranged in the editing node, say “Export
   the finished film and show me the file path.” Rendering runs locally.

## Close the chat or stop AdCraft

AdCraft normally keeps running when you close the chat. Provider jobs may
continue. **AdCraft cannot wake up Codex.** If the canvas says it is waiting
for Codex, paste the resume message into a new local conversation with the
same project ID. For example, `$adcraft Continue AdCraft project “Yibin noodles” (proj_example)`.
The plugin remembers local task folders and pending submissions. The main
agent checks an unsent file against its assignment before reusing it.
Submitting the same accepted result again adds no duplicate version.

To stop the services the plugin started, let running jobs finish and ask the
assistant “How do I stop AdCraft?” It gives you a command that works from any
folder. You can also run this command from the AdCraft folder.

```text
node plugins/adcraft/skills/adcraft/scripts/adcraft.mjs stop
```

Stopping interrupts running generations, and the provider may still charge for
them. The command leaves an AdCraft that you started yourself alone. Stop that
one the way you started it, for example with `scripts/stop-native-windows.ps1`
or `scripts/stop-native-linux.sh`. If the assistant said that AdCraft stops with
the app, keep the app open until AdCraft is ready and your jobs have finished.

## Update or remove

Follow [backup and maintenance](local-maintenance.md) when updating AdCraft.
Keep the source folder in place, refresh your installation and start a new chat.
Chats that are already open keep the version they started with. If AdCraft's packages
are older than its files, the assistant asks before it downloads the new ones.

| Installation | Refresh | Remove |
| --- | --- | --- |
| Desktop | Restart and check **Plugins** | **Plugins → Installed → AdCraft → Uninstall plugin** |
| Codex CLI | Rerun `codex plugin add adcraft@adcraft-local` | `codex plugin remove adcraft@adcraft-local` |
| Claude Code | Run `claude plugin marketplace update adcraft-local`, then `/reload-plugins` or start a new session | `claude plugin uninstall adcraft@adcraft-local` |
| Skill link | Restart the host | Run `.\scripts\install-skill.ps1 -Uninstall` or `sh scripts/install-skill.sh --uninstall` with the same host and home options |

Remove the link before moving the checkout. To forget a command-line marketplace
after uninstalling, run `codex plugin marketplace remove adcraft-local` or
`claude plugin marketplace remove adcraft-local`. Projects and saved files remain.

## Troubleshooting

- **No AdCraft entry** — Check the plugin is enabled and open a new local
  session. On desktop, open the repository containing `.agents/plugins/marketplace.json`.
  Check that the chat app can run `node`.
- **No tools** — See the [command-line guide](../plugins/adcraft/skills/adcraft/references/cli.md).
  A sandbox can stop services when `adcraft.mjs start` exits. Start AdCraft
  yourself or give approval to run the startup command outside the sandbox.
- **Cannot connect** — Check the local page. For a custom port set
  `ADCRAFT_URL` to the full web address in the environment that starts the
  chat app. Restart it. A configured URL or `ADCRAFT_REPO` can override the
  remembered folder. Never put a key in the address.
- **The project database could not open** — An upgrade may already have changed
  the data. Leave `runtime-data` and the backups in it as they are. Check the log
  named in the message and follow [backup and maintenance](local-maintenance.md).
  At the `lock` stage another process was using the database and nothing was
  changed. Stop AdCraft before starting it again.
- **Provider needs a proxy** — Codex forwards `HTTP_PROXY`, `HTTPS_PROXY`,
  `ALL_PROXY` and `NO_PROXY`, including lowercase spellings, to services it
  starts. Set them before launching Codex. Include `localhost,127.0.0.1` in
  `NO_PROXY`. Already running services keep their own settings.
- **AdCraft needs updating** — The local app lacks the Codex task interface.
  Update AdCraft and refresh the plugin before retrying takeover. Existing
  provider features still work.
- **A film exported before the update says "Preview, unfinished"** — Projects
  that use Codex check which clip versions went into an export. Exports made
  before the update have no such record. The old file still plays. Export the
  film again to mark it as finished. Rendering is local and free.
- **A film exported before the update shows another take than the canvas** — If
  you copied a clip and its original then got a new version, the old export used
  that newer take. Export the film again to use the take on the canvas.
- **Missing provider model, poor result or placeholder** — The assistant should
  report the actual result. Ask to open **API Space** to check the model
  or request another AdCraft attempt. A retry may cost money.
- **Lost connection during an edit** — The edit may already have taken
  effect. Ask to check the canvas before retrying. A missing file can often
  be saved from a ready result without generating it again.

## Verification

**Codex mode.** The user's own Codex account worked on copies of a real project
on Windows, through Codex CLI 0.179.0 and the desktop app's backend,
0.180.0-alpha.5.1. Subagents wrote storyboards and drew product pictures from
an uploaded screenshot. With the CLI they also drew two keyframes and redid
shot 3, which added exactly one version, and the main agent made a 30-second
music track. AdCraft made no outside generation request. Six-shot films,
exports, cancelled and repeated work, disconnections and restarts were tested
in the real page with FFmpeg test clips.

None of these sessions had a video generator. **No clip and no complete film
has been generated with Codex yet.**

**Provider mode.** Real Codex conversations used `$adcraft` and plain
`@adcraft` with mock media on Windows, with the same two Codex versions, each
loading one server from an isolated installation. Drawing returned a preview
and canvas link, saving returned a full file path, and the canvas opened in
Chrome. AdCraft kept running after Codex ended, the next conversation used it,
and the stop command ended it. Tests verified proxy variable forwarding and
timeout handling. Installer checks ran in Windows PowerShell 5.1,
PowerShell 7 and Ubuntu `sh` under WSL.

**Not verified.** Claude Code was checked only as static configuration. A real
Claude Code conversation, the desktop app's `@` picker, macOS, starting
AdCraft on Linux, a live provider behind a proxy and paid generation were not
tested.
