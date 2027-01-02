# 在本机 AI 对话中使用 AdCraft

[English](adcraft-skill.md)

在本机 AdCraft 画布上可以安排分镜、逐镜查看结果、保留历史版本。制作素材有两种方式。

- **使用 Codex**（`codex`）。当前对话的主代理负责统筹、分派任务，逐项检查文件后交回 AdCraft。能做哪些素材取决于本次会话的工具。
- **使用已配置的模型服务**（`provider`）。跟着 AdCraft 导演在对话里一步步完成广告。AdCraft 调用你配置的模型，服务商可能收费。

已有项目沿用原设置。单个节点也可以单独选择执行方式。新项目如果没有指定，助手会先问一次。仅仅调用插件不会更改项目的执行方式。

**只接手模型服务项目中的一个节点。** 你同意后，助手调用 `adcraft_takeover`，传入 `node_id`、本次会话的能力和子代理模型报告，以及 `use_codex: true`。只有这个节点改用 Codex，也只运行它，项目仍使用模型服务。

## 安装前的准备

1. 在本机保留完整的 AdCraft 文件夹，路径中不要有 `%`。按[启动指南](getting-started_zh.md)设置应用，确认能打开本机网页。
2. 在包含 `apps`、`plugins` 和 `scripts` 的目录打开终端，运行 `node --version`。即使 AdCraft 部署在 Docker 中，运行聊天应用的电脑也需要 Node.js 20.3 或更高版本。本机原生部署请用 Node.js 22.12 或更高的 22.x 版本。
3. **使用已配置的模型服务时**，在 AdCraft 网页的 **API 空间**中选择服务商和默认模型。密钥只填在这里。提示词和参考文件可能会发送给服务商。**生成图片、与导演对话也可能收费**，即使没有单独的确认提示。Codex 任务无需配置 AdCraft 服务商密钥，仍受 Codex 套餐、工具权限和用量限制。

## 为聊天应用安装插件或技能

每个应用选一种方式即可。插件包含技能说明和本地工具连接（MCP）。只链接技能目录时，助手会调用命令行。同时安装两种可能会出现重复入口。以下命令均在 AdCraft 根目录运行。

### ChatGPT 桌面端和 Codex 桌面端

将完整的 AdCraft 文件夹作为本地项目打开，重启桌面应用。在 **Plugins（插件）** 中选择 **AdCraft Local**（`adcraft-local`），找到 **AdCraft**，点击 **+**。新开一个本地对话，输入 `@` 并选择 AdCraft。云端对话无法访问你电脑上的本机应用。

### Codex 命令行

```text
codex plugin marketplace add .
codex plugin add adcraft@adcraft-local
codex plugin list --marketplace adcraft-local
```

新开一个 `codex` 会话，在需求前加上 `$adcraft`，或直接输入 `@adcraft`。在 `$` 菜单中，技能可能显示为 `$adcraft:adcraft`。可用 `/plugins` 检查安装情况。

### Claude Code

```text
claude plugin marketplace add ./
claude plugin install adcraft@adcraft-local
claude plugin list
```

第一行要保留 `./` 的斜杠。新开会话后，Claude Code 列出的技能是 `/adcraft:adcraft`，子代理是 `@agent-adcraft:adcraft`。使用子代理时，请回到主对话回答导演的问题、确认是否同意付费。

### 只读取技能目录的应用

第一行预览，第二行创建链接。默认位置是用户主目录下的 `~/.agents/skills/adcraft`。

**Windows PowerShell**

```powershell
.\scripts\install-skill.ps1 -DryRun
.\scripts\install-skill.ps1
```

**macOS 或 Linux**

```sh
sh scripts/install-skill.sh --dry-run
sh scripts/install-skill.sh
```

要换用其他应用的目录，在两条命令后添加相同参数，例如 `-HostName claude` 或 `--host claude`。仅为 Claude Code 链接技能时，可用 `/adcraft`。若要为某个 Codex 项目创建链接，追加 `-HomeDir "<项目目录>"` 或 `--home "<项目目录>"`，把占位符换成项目的绝对路径。安装后重启聊天应用。

| 应用参数 | 用户主目录下的技能目录 |
| --- | --- |
| `agents`、`codex`、`gemini`、`opencode`、`pi`、`devin` | `.agents/skills` |
| `claude`、`openclaw`、`vibe`、`hermes`、`cline`、`trae`、`kiro` | `.<应用参数>/skills` |
| `vscode`、`copilot` | `.copilot/skills` |
| `kimi` | `.kimi-code/skills` |
| `nanobot` | `.nanobot/workspace/skills` |

请核对应用实际读取的目录。保留链接旁的 `.adcraft-install`，卸载时要用它核对来源。安装器会保留无法核实的原有内容。

## 打开 AdCraft

先试试 `@adcraft 打开 AdCraft`。下文的 `@adcraft` 均可换成你使用的应用中对应的入口。在其他工作目录里也能提出请求，助手无需搜索该目录。如果找不到 AdCraft，请告诉助手安装文件夹的完整路径。助手会把路径作为 `folder` 传给 `adcraft_start`，让 AdCraft 记住它。下载缺少的依赖项前会先征得你的同意。

启动 AdCraft 或开始生成前，Codex 可能会先问你是否允许。你可以只允许这一次、在本次会话中允许，或以后一直允许。使用已配置的模型服务生成付费视频，仍需你在对话中另行同意。

## 让 Codex 接手已有广告项目

> $adcraft 用我上传的参考图做一支 30 秒宜宾燃面广告。你负责统筹，把产品图、分镜和视频分给 GPT 6.3 Astra 子代理完成。

如果有多个项目，可以带上项目名或 ID。主代理打开画布，用 `adcraft_takeover` 读取已确认的要求、创意方向、待回答的问题、上传素材的具体版本和未完成任务。它会检查当前工具和模型列表，无需先生成测试图片。刷新列表会保留你选定的子代理模型。即使该模型不可用，也只有你同意后才能更换。

### 哪些工作取决于本次 Codex 会话？

AdCraft 在本机保存计划、已验收的版本和任务记录。对话结束后，这些内容仍会保留。每次对话单独报告能力和模型选择，生成与混音取决于当次会话的工具、权限和额度。标为 `runs_in: "main"` 的工具只能由主代理调用。下表以一种实际配置为例，换成公司网关后可能没有任何媒体生成工具。可用 `adcraft_status` 查看连接和已报告的能力。

| 工作 | 本次会话需要具备的条件 | 示例或限制 |
| --- | --- | --- |
| 脚本和分镜（`text`） | 能撰写文字的模型 | 主代理可以把带时长的分镜写到画布上。 |
| 使用上传的参考素材（`reference_input`） | 目标工具支持读取指定的素材文件 | 支持参考图的工具也可能无法使用参考视频。 |
| 产品图和关键帧（`image`） | 图片生成工具 | 一张 16:9 图片实测为 1672 × 941 像素，具体尺寸会变化。 |
| 动态镜头（`video`） | 视频生成工具 | 示例会话没有视频生成工具。视频理解工具只能分析已有视频。自带账号或积分的视频插件属于外部服务，你明确要求后助手才会使用。 |
| 配乐和配音（`audio`） | 能生成声音并取回文件 | 示例中的 Sound 工具返回 WAV，每次最长 180 秒。 |
| 交回文件（`file_return`） | 主代理能读取本机文件并调用 `adcraft_submit` | AdCraft 检查实际文件，验收后保存为新版本。 |
| 分派任务 | 支持子代理，有空闲名额且指定模型可用 | 共四个名额时，主代理最多可同时安排三个子代理。 |
| 剪辑与导出 | 素材已完成，本机 AdCraft 剪辑功能可用 | 本机渲染无法补出缺少的镜头。 |

### 在画布上跟进

1. 主代理用 `adcraft_plan` 写入分镜。30 秒可以分成六镜，分别为 4、4、5、6、6、5 秒。直接写入的脚本视为成稿，必须在 `writer` 写明是主代理还是哪个子代理写的。还没写的脚本只填 `prompt`，另派任务撰写，它有自己的任务和作者记录。你委托全程制作后，主代理可以自行决定光线、构图等常规细节。
2. 在 Codex 项目里，`all_drafts` 会跳过 `provider_node_ids` 中仍由模型服务处理的节点。每次运行这类节点都要单独指定节点 ID，事先征得你的费用许可。经你同意，助手也可以用 `adcraft_executor` 把节点改为 `inherit`，跟随项目使用 Codex。如果执行方式在提交时发生变化，本次请求会中止，请先查看最新设置。
3. 子代理只拿到本任务的说明和核对过的输入文件。只有主代理与 AdCraft 通信。它检查任务 `out` 目录里的实际文件，交回文件时提供核对过的 `file_sha256`、实际制作者、工具和检查说明。可用 `adcraft_tasks` 查看哪些任务可领取、正在执行或等待输入。
4. 缺少某项能力时，只影响依赖它的工作。没有视频生成工具时会保留脚本和图片，Codex 不会擅自切换到模型服务。可换到有视频工具的会话继续，或说“第 3 镜用我上传的视频”。主代理用 `own_file: true` 领取，只能提交你指定的文件，填写 `method: "user_file"` 及核对过的摘要。如果该镜头已经受阻，要先用 `retry_failed: true` 重新运行这个节点。该文件可在 `out` 以外，无需视频生成工具。切换执行方式不会改变已开始的任务。
5. 说“只重做第 3 镜，面条再细一点”。其他镜头保持不变，旧版仍可查看。还可以让主代理用 `adcraft_versions` 对比或恢复历史版本。替换已验收的成果需经你同意。
6. 时间线只有一条声音轨。先完成旁白和配乐。每次混音时，用 `adcraft_redraw` 指定配乐节点的 `node_id`、`mode: "replace"` 和 `instruction: "混合旁白与配乐"`，再领取新任务。混音并试听后，把结果提交给 `music`，填写 `method: "local_composition"`，在 `contains_version_ids` 中列出两者当前的版本 ID。任一来源更新后都要重新混音。混音无需单独申请预览许可。用图片合成视频需要你明确提出，结果始终是**预览**。图片不能用这种方法制作。
7. 主代理用 `adcraft_film` 检查镜号、声音和时长，编排时间线，导出后再次核对。正在导出时，用 `adcraft_export` 等待本次导出完成。交付**成片**前还要播放检查，确认镜头版本正确、混音可听、时长与目标相差不超过一帧。版本记录本身无法证明实际听到了哪些声音。

自动时间线使用计划中的镜头和一条声音轨。在网页编辑器里修改后，Codex 会保存编辑器导出的最新文件，标为**手动剪辑，未核对**。如果还没导出或文件已过期，请在编辑器里重新导出，或明确要求导出自动版（`automatic: true`）。自动版不含手动修改，也不会清除这些修改。只要项目里有一个节点使用 Codex，就按上述方式处理。完全由模型服务制作的项目和旧版服务器仍交付自动版，并提示文件不含手动修改。要替换手动修改，请在 Codex 项目的编辑器里选择**恢复自动时间线**并确认。

更多细节见 [Codex 工作流程（英文）](../plugins/adcraft/skills/adcraft/references/codex.md)。

## 用已配置的模型服务生成图片或片段

> @adcraft 画一张方形冰镇汽水海报，杯壁挂满水珠，背景是淡蓝色。

这种方式下，图片和片段只由 AdCraft 调用服务商生成。需求简短时，助手可以补充光线等视觉细节，不应擅自添加文字、品牌或人物。如果要用 HEIC 照片作参考，请先将其导出为 JPEG 或 PNG。

回复会给出完整的保存路径（`saved_to`）和画布链接。聊天应用支持图片时，还会显示实际预览。默认保存位置是 `~/.adcraft/outputs/`，每个项目一个子目录。任务较慢时，助手会用 `adcraft_wait` 等待。除非你要求不保存，否则助手会用 `adcraft_save` 保存已经生成但尚未保存的文件。同一项目的画布每小时最多自动打开一次，打开后会自动更新。对助手说“重新打开这张画布”，它就会调用 `adcraft_open`。

试试“保留原图，另做一版，把背景换成落日橙”。如果模型支持且还有参考图名额，改图时会用原图作参考。视频或音频的新版本是根据原提示词重新生成的片段，原画面和声音都保持不变。需要替换原节点时请明确说明。

## 跟着 AdCraft 导演制作广告

> @adcraft 新建一个项目，做一条 15 秒的竖屏咖啡广告。给通勤的人推荐冷萃咖啡，从倒出第一杯拍到列车进站。

1. 助手把你的原话交给导演。按显示的选项回答问题，或在允许时用自己的话描述。只提供你想分享的素材。
2. 打开画布查看脚本和分镜，提出修改意见，或指定要生成哪些草稿。需要做决定时，助手会等你回答。
3. 生成视频或一次生成超过四项付费素材，需要你明确同意本次任务。请先核对模型、数量、时长、分辨率和是否带声音。价格以服务商为准，中途取消仍可能产生费用。
4. 片段就绪且已排入剪辑节点后，说“导出成片，告诉我保存路径”。最终渲染在本机完成。

## 关闭对话或停止 AdCraft

关闭对话后，AdCraft 通常会继续运行，服务商任务也可能继续。**AdCraft 无法主动唤醒 Codex**。画布显示“等待 Codex 接手”时，把画布上的提示复制到新的本地对话里并保留项目 ID，例如 `$adcraft 继续完成 AdCraft 项目《宜宾燃面》（proj_example）`。插件会记住本机任务目录和待提交的结果。主代理先核对未送出的文件和任务要求，再继续提交。同一任务重复提交已验收的同一份结果，不会多出一个版本。

要停止由插件启动的服务，请先等任务完成，再问助手“怎么关掉 AdCraft”。它会给出可在任意目录运行的命令。也可以在 AdCraft 根目录运行以下命令。

```text
node plugins/adcraft/skills/adcraft/scripts/adcraft.mjs stop
```

停止会中断正在生成的任务，服务商仍可能收费。你自己启动的 AdCraft 不受影响，请用当初的方式停止，例如运行 `scripts/stop-native-windows.ps1` 或 `scripts/stop-native-linux.sh`。如果助手提示 AdCraft 会随应用一起停止，请等 AdCraft 启动完毕、任务全部完成后再关闭应用。

## 更新与卸载

更新 AdCraft 本身时，请参考[备份与维护指南](local-maintenance_zh.md)。保留源文件夹的位置，刷新插件后新开对话。已经打开的对话会继续使用原来的版本。如果 AdCraft 的依赖包比程序旧，助手会先征得你的同意，再下载新包。

| 安装方式 | 刷新 | 卸载 |
| --- | --- | --- |
| 桌面端 | 重启应用并检查 **Plugins** | 选择 **Plugins → Installed → AdCraft → Uninstall plugin** |
| Codex 命令行 | 再次运行 `codex plugin add adcraft@adcraft-local` | `codex plugin remove adcraft@adcraft-local` |
| Claude Code | 运行 `claude plugin marketplace update adcraft-local`，然后输入 `/reload-plugins` 或新开会话 | `claude plugin uninstall adcraft@adcraft-local` |
| 技能链接 | 重启应用 | 运行 `.\scripts\install-skill.ps1 -Uninstall` 或 `sh scripts/install-skill.sh --uninstall`，使用与安装时相同的应用和目录参数 |

移动源文件夹前请先卸载链接。若还要移除通过命令添加的市场，卸载插件后运行 `codex plugin marketplace remove adcraft-local` 或 `claude plugin marketplace remove adcraft-local`。项目和已保存的文件都会保留。

## 常见问题

- **看不到 AdCraft 入口** — 检查插件是否启用，新开本地对话。在桌面应用中打开包含 `.agents/plugins/marketplace.json` 的完整仓库。确认聊天应用能运行 `node`。
- **没有插件工具** — 参阅[命令行指南](../plugins/adcraft/skills/adcraft/references/cli.md)。在沙箱中执行 `adcraft.mjs start`，命令结束后服务可能随之停止。可以自己启动 AdCraft，也可明确同意助手在沙箱外执行启动命令。
- **无法连接** — 先检查本机网页。若使用自定义端口，请在启动聊天应用的环境中把 `ADCRAFT_URL` 设为完整的网页地址，再重启聊天应用。已配置的地址或 `ADCRAFT_REPO` 可能会优先于记住的文件夹。不要把密钥放进地址。
- **提示无法打开项目数据库** — 升级可能已经改动了数据。请原样保留 `runtime-data` 和其中的备份，按提示查看日志，再参照[备份与维护指南](local-maintenance_zh.md)恢复。如果提示停在 `lock` 阶段，只是有别的进程正在使用数据库，数据没有改动。重新启动前要先停止 AdCraft。
- **服务商需要代理** — Codex 会将 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及其小写形式传给由它启动的服务。请在启动 Codex 前设置，并在 `NO_PROXY` 中保留 `localhost,127.0.0.1`。已运行的服务会沿用原有设置。
- **需要更新 AdCraft** — 本机应用缺少 Codex 任务接口。更新 AdCraft 并刷新插件后再接手。原有服务商功能仍可使用。
- **更新前导出的视频显示“预览，未完成”** — 使用 Codex 的项目会核对每次导出用了哪些镜头版本，更新前的导出没有这项记录。原文件仍可播放，重新导出后即可标为成片。渲染在本机完成，不收费。
- **更新前导出的视频与画布上的镜头版本不一致** — 如果复制过镜头节点，而原节点后来又有了新版本，旧的导出用的是较新的版本。重新导出即可使用画布上的版本。
- **服务商缺少模型、效果差或只得到占位图** — 助手应如实说明结果。可以请它打开 **API 空间**检查模型，或让 AdCraft 再试一次。重试可能收费。
- **修改时连接中断** — 之前的修改可能已生效。重试前先请助手检查画布。若只是本机缺少文件，通常可以直接保存已有结果，无需重新生成。

## 验证范围

**Codex 模式。** 在 Windows 上，用户自己的 Codex 账号通过 Codex CLI 0.179.0 和桌面应用自带的后端 0.180.0-alpha.5.1，在真实项目的数据副本上工作。子代理编写了分镜脚本，并根据上传的截图画出产品图。在 CLI 中还画出了两张关键帧，重做第 3 镜后只新增了一个版本，主代理生成了 30 秒音乐。AdCraft 没有发出外部生成请求。六镜成片、导出、取消与重复提交、断线和重启在真实网页中用 FFmpeg 测试片段验证。

这些会话都没有视频生成工具，**因此还没有用 Codex 生成过视频片段或完整成片。**

**服务商模式。** 在 Windows 上用连接模拟服务的真实 Codex 对话测试，`$adcraft` 和直接输入 `@adcraft` 都能使用。上述两个 Codex 版本都从隔离安装中加载了一个服务。生成后收到了图片预览和画布链接，保存后返回了完整文件路径，画布网页也在 Chrome 中自动打开。Codex 结束后 AdCraft 仍在运行，新的对话可以接着用，停止命令能将其关闭。测试还验证了代理变量传递和超时设置。安装器在 Windows PowerShell 5.1、PowerShell 7 和 WSL 的 Ubuntu `sh` 中做了检查。

**未验证。** Claude Code 只做了静态配置检查。真实 Claude Code 对话、桌面应用的 `@` 选择菜单、macOS、在 Linux 上启动 AdCraft、通过代理访问真实服务商及付费生成均未测试。
