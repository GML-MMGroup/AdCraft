# 在本机 AI 对话中使用 AdCraft

[English](adcraft-skill.md)

让 AdCraft 生成图片、视频或音频，就能拿到本机文件和可继续编辑的画布。要做一条完整广告，可以在对话中跟着 AdCraft 导演一步步完成。

## 安装前的准备

1. 在本机保留完整的 AdCraft 文件夹，路径中不要有 `%`。按[启动指南](getting-started_zh.md)设置应用，确认能打开本机网页。
2. 在包含 `apps`、`plugins` 和 `scripts` 的目录打开终端，运行 `node --version`。即使 AdCraft 部署在 Docker 中，运行聊天应用的电脑也需要 Node.js 20.3 或更高版本。本机原生部署请用 Node.js 22.12 或更高的 22.x 版本。
3. 在 AdCraft 网页的 **API 空间**中选择服务商和默认模型。密钥只填在这里。提示词和参考文件可能会发送给服务商。**生成图片、与导演对话也可能收费**，即使没有单独的确认提示。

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

## 画第一张图或生成第一个片段

先试试 `@adcraft 打开 AdCraft`。下文的 `@adcraft` 均可换成你使用的应用中对应的入口。在其他工作目录里也能提出请求。有插件工具时，助手无需查看工作目录，也不会为了生成图片执行命令。如果找不到 AdCraft，请告诉助手安装文件夹的完整路径。助手会把路径作为 `folder` 传给 `adcraft_start`，让 AdCraft 记住它。下载缺少的依赖项前会先征得你的同意。

启动 AdCraft 或开始生成前，Codex 可能会先问你是否允许。你可以只允许这一次、在本次会话中允许，或以后一直允许。付费视频仍需你在对话中另行同意。

> @adcraft 画一张方形冰镇汽水海报，杯壁挂满水珠，背景是淡蓝色。

图片和片段只由 AdCraft 生成。需求简短时，助手可以补充光线等视觉细节，不应擅自添加文字、品牌或人物。如果要用 HEIC 照片作参考，请先将其导出为 JPEG 或 PNG。

回复会给出完整的保存路径（`saved_to`）和画布链接。聊天应用支持图片时，还会显示实际预览。默认保存位置是 `~/.adcraft/outputs/`，每个项目一个子目录。任务较慢时，助手会用 `adcraft_wait` 等待。除非你要求不保存，否则助手会用 `adcraft_save` 保存已经生成但尚未保存的文件。同一项目的画布每小时最多自动打开一次，打开后会自动更新。对助手说“重新打开这张画布”，它就会调用 `adcraft_open`。

试试“保留原图，另做一版，把背景换成落日橙”。如果模型支持且还有参考图名额，改图时会用原图作参考。视频或音频的新版本是根据原提示词重新生成的片段，原画面和声音都保持不变。需要替换原节点时请明确说明。

## 做第一条广告

> @adcraft 新建一个项目，做一条 15 秒的竖屏咖啡广告。给通勤的人推荐冷萃咖啡，从倒出第一杯拍到列车进站。

1. 助手把你的原话交给导演。按显示的选项回答问题，或在允许时用自己的话描述。只提供你想分享的素材。
2. 打开画布查看脚本和分镜，提出修改意见，或指定要生成哪些草稿。需要做决定时，助手会等你回答。
3. 生成视频或一次生成超过四项付费素材，需要你明确同意本次任务。请先核对模型、数量、时长、分辨率和是否带声音。价格以服务商为准，中途取消仍可能产生费用。
4. 片段就绪且已排入剪辑节点后，说“导出成片，告诉我保存路径”。最终渲染在本机完成。

## 关闭对话或停止 AdCraft

关闭对话后，AdCraft 会继续运行：打开的网页照常可用，正在生成的任务不会中断，新的对话也会接着用同一个 AdCraft。要停止由插件启动的服务，请先等任务完成，再问助手“怎么关掉 AdCraft”，它会给出可在任意目录运行的命令。也可以在 AdCraft 根目录运行：

```text
node plugins/adcraft/skills/adcraft/scripts/adcraft.mjs stop
```

停止会中断正在生成的任务，服务商仍可能收费。你自己启动的 AdCraft 不受影响，请用当初的方式停止，例如运行 `scripts/stop-native-windows.ps1` 或 `scripts/stop-native-linux.sh`。如果助手提示 AdCraft 会随应用一起停止，请等 AdCraft 启动完毕、任务全部完成后再关闭应用。

## 更新与卸载

更新 AdCraft 本身时，请参考[备份与维护指南](local-maintenance_zh.md)。保留源文件夹的位置，刷新插件后新开对话。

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
- **缺少模型、效果差或只得到占位图** — 助手应如实说明结果。可以请它打开 **API 空间**检查模型，或让 AdCraft 再试一次。重试可能收费。
- **修改时连接中断** — 之前的修改可能已生效。重试前先请助手检查画布。若只是本机缺少文件，通常可以直接保存已有结果，无需重新生成。

## 验证范围

以下均在 Windows 的隔离配置中，用连接模拟服务的真实 Codex 对话测试。`$adcraft` 和直接输入 `@adcraft` 都能使用。Codex CLI 0.179.0 与桌面应用自带的后端 0.180.0-alpha.5.1 各自加载了一个提供 17 个工具的服务。生成后收到了图片预览和画布链接，保存后返回了完整文件路径，画布网页也在 Chrome 中自动打开。Codex 结束后 AdCraft 仍在运行，新的对话可以接着用，停止命令能将其关闭。测试还验证了代理变量传递和超时设置。安装器在 Windows PowerShell 5.1、PowerShell 7 和 WSL 的 Ubuntu `sh` 中做了检查。

本次只对 Claude Code 配置做了静态检查，未测试真实 Claude Code 对话。桌面应用的窗口操作（包括 `@` 选择菜单）、macOS、在 Linux 上启动 AdCraft、通过代理访问真实服务商及付费生成均未实测。
