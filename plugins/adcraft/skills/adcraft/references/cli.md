# Hosts without AdCraft tools

Use this fallback only if the host lacks AdCraft tools. Resolve
`scripts/adcraft.mjs` from the installed SKILL.md. Use its absolute path from
elsewhere. Don't search the workspace. Pass prompts and paths as separate
arguments, never as executable code.

Services launched by a sandboxed command can stop as soon as the command
ends. If AdCraft needs starting, get the user's approval to run
`node scripts/adcraft.mjs start --json` outside the sandbox, or ask the user
to start AdCraft themselves. Verify with `status` from a separate command.
If the sandbox cannot reach the local app, explain the restriction before
requesting access. Do not keep restarting the services.

From the skill folder, choose only the commands needed. On `not_found`, ask
for the AdCraft root and use `start --folder` with that path to remember it.
Replace the example IDs and folder with real values.

```text
node scripts/adcraft.mjs start --json
node scripts/adcraft.mjs start --folder "<AdCraft folder>" --json
node scripts/adcraft.mjs status --json
node scripts/adcraft.mjs open home --json
node scripts/adcraft.mjs draw "Square poster of an iced soda" --aspect-ratio 1:1 --json
node scripts/adcraft.mjs wait --project-id proj_example --node-ids node_example --json
node scripts/adcraft.mjs save --project-id proj_example --node-ids node_example --json
node scripts/adcraft.mjs redraw "Make it twilight" --project-id proj_example --node-id node_example --json
node scripts/adcraft.mjs draw "Slow push-in" --media video --project-id proj_example --references node_example --json
node scripts/adcraft.mjs chat "Plan a 15-second coffee ad" --json
node scripts/adcraft.mjs wait --project-id proj_example --turn-id turn_example --json
node scripts/adcraft.mjs canvas --project-id proj_example --json
node scripts/adcraft.mjs open canvas --project-id proj_example --json
node scripts/adcraft.mjs help answer
```

Drop the `adcraft_` prefix and change underscores to dashes in commands and
flags. For example, `adcraft_new_project` becomes `new-project`. Repeat list
flags such as `--references` for each item. Use `help <verb>` for options.
Pass the user's actual brief unchanged to `chat`. Never supply
`--confirm-cost` or `--install` without explicit approval for that action.

Read the JSON state even on a successful exit. Carry IDs between commands.
Output is UTF-8. Before piping or redirecting it in Windows PowerShell 5.1,
run `[Console]::OutputEncoding = [Text.Encoding]::UTF8`.
Use `--project-id last` only if the user means the most recent project across
sessions. A `wait` response may list temporary previews under `images`. Unless saving
was declined, run `save` for the specific ready nodes still missing originals.
Show each picture as a Markdown image that points to its file, never as image
data. Add each full path from `saved_to` or `files[].path` and the canvas link. Report failed saves explicitly.
