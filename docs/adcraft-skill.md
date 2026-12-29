# Use AdCraft in a local AI chat

[简体中文](adcraft-skill_zh.md)

Ask for a picture, a video or a sound clip to get a local file and an editable
canvas. For a complete ad, the AdCraft director guides you through the project
in chat.

## Before you install

1. Keep the full AdCraft folder on this computer, in a path without `%`. Follow [Getting started](getting-started.md)
   to set up the app and check that its local web page opens.
2. Open a terminal in the folder containing `apps`, `plugins` and `scripts`.
   Run `node --version`. Your chat app needs Node.js 20.3 or newer on this
   computer even if AdCraft runs in Docker. Use Node.js 22.12 or a later
   22 release for native setup.
3. In AdCraft's **API Space**, choose your providers and default models.
   Enter keys there only. Providers may receive your prompts and reference
   files. **Pictures and director messages can cost money** even without a
   separate approval prompt.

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

## First picture or clip

Try `@adcraft open AdCraft`. Use the entry for your app in place of
`@adcraft` in these examples. You can ask from an unrelated workspace.
With the tools available, the assistant shouldn't inspect that folder or run
shell commands. If AdCraft isn't found, give the full path of its folder.
The assistant passes it to `adcraft_start` as `folder` to remember it.
You decide whether to download missing dependencies.

Codex may ask before AdCraft starts or generates something. You can allow it
once, for the session or for good. Paid video still needs your approval in
the chat.

> @adcraft Draw a square poster of an iced soda with condensation on the glass against a pale blue background.

Only AdCraft creates the media. The assistant can add visual details like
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

## First advertisement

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

AdCraft keeps running when you close the chat. Open pages and running jobs
continue, and the next chat uses the same AdCraft. To stop the services the
plugin started, let running jobs finish and ask the assistant “How do I stop
AdCraft?” It gives you a command that works from any folder. Or run this from
the AdCraft folder:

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
- **Missing model, poor result or placeholder** — The assistant should
  report the actual result. Ask to open **API Space** to check the model
  or request another AdCraft attempt. A retry may cost money.
- **Lost connection during an edit** — The edit may already have taken
  effect. Ask to check the canvas before retrying. A missing file can often
  be saved from a ready result without generating it again.

## Verification

The team tested `$adcraft` and plain `@adcraft` in real Codex conversations
with mock media on Windows. Codex CLI 0.179.0 and the backend inside the
Codex desktop app, 0.180.0-alpha.5.1, each loaded one server with 17 tools
from an isolated installation. Drawing returned a preview and canvas link,
saving returned a full file path, and the canvas opened in Chrome. AdCraft
kept running after Codex ended, the next conversation used it, and the stop
command ended it. Tests verified proxy variable forwarding and timeout
handling. Installer checks ran in Windows PowerShell 5.1, PowerShell 7 and
Ubuntu `sh` under WSL.

This revision used static checks for Claude Code. No real Claude Code conversation
was tested. The desktop app's own window with its `@` picker, macOS, starting
AdCraft on Linux, a live provider behind a proxy and paid generation remain
unverified.
