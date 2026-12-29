# AdCraft for AI assistants

Ask for one picture or plan an entire ad on a local AdCraft canvas. The plugin bundles the skill, a Claude Code agent and a Node.js tool server. The AdCraft app runs separately. You need Node.js 20.3 or later on the host's PATH.

The AdCraft repository includes step-by-step guides in English (`docs/adcraft-skill.md`) and Chinese (`docs/adcraft-skill_zh.md`).

## Install from a local checkout

Choose one installation method for your host. Run any commands below in a terminal at the AdCraft repository root.

For **ChatGPT desktop or Codex desktop**, open the repository as a local project. Restart the app, then install **AdCraft** from **AdCraft Local** in **Plugins**.

**Codex CLI**

```sh
codex plugin marketplace add .
codex plugin add adcraft@adcraft-local
codex plugin list --marketplace adcraft-local
```

**Claude Code**

```sh
claude plugin marketplace add ./
claude plugin install adcraft@adcraft-local
claude plugin list
```

## Try it

Start a new local conversation. In Codex, type `$adcraft` or plain `@adcraft` before your request. In ChatGPT desktop, type `@` and select AdCraft. Claude Code lists the skill `/adcraft:adcraft` and agent `@agent-adcraft:adcraft`. Answer the agent's questions in the main chat.

If AdCraft isn't found, supply the full path to its folder. The skill remembers it. You can work from any folder with the plugin tools.

AdCraft keeps running when you close the chat. To stop the services the plugin started, ask the assistant for the command or run `node plugins/adcraft/skills/adcraft/scripts/adcraft.mjs stop` in the AdCraft folder. Let running generations finish first. Stopping interrupts them, and they may still be billed.

- **First picture** — “Draw a square poster of an iced soda with orange slices.” Look for the actual preview, full file path and canvas link. Each canvas opens automatically at most once an hour. Ask to reopen it at any time.
- **Another version** — “Keep the first one and make a sunset version.” Both results stay on the canvas. A video or audio variant generates a new take from the original prompt.
- **Full ad** — “Make a 15-second ad for my coffee brand.” Answer the director's questions in chat. Review the model and quantity before approving paid video.

Export HEIC photos as JPEG or PNG before using them as references. Real providers may charge for generation and receive prompts and reference media. Configure models and keys in AdCraft's browser settings. Never paste a key into chat.

## Inside the bundle

[SKILL.md](skills/adcraft/SKILL.md) describes the workflow. The [command-line guide](skills/adcraft/references/cli.md) covers hosts without plugin tools. Both interfaces use [the same tool definitions](skills/adcraft/scripts/lib/tools.mjs).

Claude Code discovers `.mcp.json` and expands `${CLAUDE_PLUGIN_ROOT}`. The Codex manifest points to `mcp.json`, which sets the working directory to the installed plugin root and forwards AdCraft, proxy and desktop session settings. Each host starts one server.

If tools are missing, restart the host after installation and check that it can find `node`. Avoid registering a second copy of the plugin's MCP server.
