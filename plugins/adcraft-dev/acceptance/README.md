# AdCraft acceptance A1–A6

Run from the repository root with Node 22.15 or newer, FFmpeg, ffprobe, the API virtual environment and the Agent dependencies installed.

```powershell
node plugins/adcraft-dev/acceptance/acceptance.mjs
```

The command launches one disposable installation per case in parallel. It prints one line per check and the path to a fresh temporary results directory's `results.json`. Each case has its own network log beside the JSON. Exit code 0 requires all selected checks to pass. A missing route fails the CLI. Failed startups and failed assertions also trigger cleanup.

The harness tests **AdCraft's handling of scripted submissions**. It does not establish Codex's ability to generate images or video, or test the plugin. No model request or interactive login is needed. The API and Agent use real mode. If a built web page exists, the stack serves it on another loopback port.

After each case a headless browser opens that page. It must show the Codex status bar, and the state and version of every node and the film label must match the API. The results directory keeps a picture of each canvas. This needs `npm run build` and `npx playwright install chromium` in `apps/web`. Otherwise the command prints `SKIP`, and `page_checked` is false in `results.json`.

## Options

```powershell
node plugins/adcraft-dev/acceptance/acceptance.mjs --only A5
node plugins/adcraft-dev/acceptance/acceptance.mjs --root . --data "C:\fixtures\data" --project proj_example --only A1
```

- `--root` selects the installation to test. The harness defaults to the checkout containing this file.
- `--data` names a test data directory containing `v2/adcraft.sqlite3` and local media. The API uses a read-only SQLite source connection for backup and works on a private copy. Use a quiescent fixture so copied media matches the database snapshot. Without this option each installation starts empty.
- `--project` opens that project in each copy. Without an ID the runner creates a project and reopens it. A1 seeds an upload first. Existing provider sends are allowed only before the switch. A1 still requires zero sends under Codex and an empty network log.
- `--only` selects one case. A1 is suitable for a populated fixture. A2–A6 add their own plans, so use projects without conflicting shot numbers, existing film plans or active runs. Random item keys avoid overwriting prior requests.

## Independent checks

```powershell
node --test "plugins/adcraft-dev/test/acceptance*.test.mjs"
Push-Location apps/api
.\.venv\Scripts\python.exe -m ruff check tests/test_codex_acceptance.py
.\.venv\Scripts\python.exe -m ruff format --check tests/test_codex_acceptance.py
.\.venv\Scripts\python.exe -m pytest tests/test_codex_acceptance.py -n 8 -rs
Pop-Location
```

The loopback stand-in exercises the HTTP client and verdicts. It checks outgoing Codex payloads against Pydantic, scripts the file rejection responses and uses FFmpeg on the submitted clips for its export. Separate tests cover malformed media, swapped shots, shifted cuts, rejected connections, data copying and real service lifetimes. Only Python integration cases awaiting missing OpenAPI operations skip. The ordinary API upload and fixture checks run independently.

## Interpretation of the contract

- A2 uses a three-panel image with numbered bottles and a separate single-panel result. The harness verifies the returned bytes and input provenance. Artistic quality requires a separate evaluation.
- The session simulates a native tool and names FFmpeg as the fixture maker. This exercises the `native_tool` branch of the wire protocol. Marking the fixtures `local_composition` would prohibit A6's `final` state under §4.5.
- The blocked status in A4 belongs to a Codex task. The ordinary canvas schema only permits `draft`, `working`, `ready` and `failed`. The tests require the canvas to end in `draft` or `failed`, with no output, and the task to explain the missing video ability.
- For A5, shot 2 belongs to another session. Deleting the supervisor's session releases all its open claims under §3. A separate claim lets the test distinguish expected disconnection from collateral changes to a concurrent shot. Shot 3 is redone as a clip.
- The editing manifest identifies sources by binding or asset. The check follows each reference to the canvas node and current library version and compares the video ID to `FilmShotV1.clip_version_id`. `FilmSoundV1` has no music version ID. Music is checked through the resolved binding, preview, current asset, and audible decoded samples. A6 source clips have no audio.
- Assembly and export are separate. The test posts the current manifest revision to the existing editing node export route. It expects constant-rate output with exactly `round(30 × fps)` decoded frames and container and video duration within one frame. It samples the first, middle and last frame of every shot and checks motion. Inputs have mixed rates and deliberate overrun.
- The harness assumes media assignments include a version-pinned URL and SHA-256 even though the schema makes them optional. Library rows can have an unversioned `media_url`. The client requests content with an explicit `?v=` and checks the entire version list including the editing node. Replaying a plan may return a cached receipt or unchanged items, with identical stored state.
- Examples are individual wire samples. In `claim.json` the keyframe has no `brief.shot` and uses the product prompt. In `film.final.json` the export names a different node from the editor. For a fresh assembly with no import, the existing export route attaches its output to the editor. The harness uses task shot numbers and checks the editor's asset and version.
- The recorder covers the tested Python and Node transport APIs inside the launched processes. It is an application-level test guard. It cannot enforce an OS firewall policy on arbitrary native programs.
