# Link one local skill. The host will use its CLI, without a plugin or MCP server.
[CmdletBinding()]
param(
    [Alias('Host')]
    [string]$HostName = 'agents',
    [string]$HomeDir = $(if ($env:HOME) { $env:HOME } else { $HOME }),
    [switch]$DryRun,
    [switch]$Uninstall,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
if ($Help) {
    @'
Usage: ./scripts/install-skill.ps1 [-HostName NAME] [-HomeDir DIR] [-DryRun] [-Uninstall]
  agents (default), codex, gemini, opencode, pi and devin share ~/.agents/skills.
  Other hosts: claude, openclaw, vibe, vscode, copilot, hermes, cline, kimi, trae,
  nanobot, kiro. Use the same host and checkout to uninstall.
'@
    return
}

$folder = switch ($HostName.ToLowerInvariant()) {
    { $_ -in 'agents','codex','gemini','opencode','pi','devin' } { '.agents' }
    { $_ -in 'claude','openclaw','vibe','hermes','cline','trae','kiro' } { ".$_" }
    { $_ -in 'vscode','copilot' } { '.copilot' }
    'kimi' { '.kimi-code' }
    'nanobot' { '.nanobot/workspace' }
    default { throw "Unknown host '$HostName'. See -Help." }
}
if (-not [IO.Path]::IsPathRooted($HomeDir)) {
    throw 'Pass an absolute directory with -HomeDir.'
}
$skill = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins/adcraft/skills/adcraft'
$parent = [IO.Path]::GetFullPath((Join-Path $HomeDir "$folder/skills"))
$link = Join-Path $parent 'adcraft'
$receipt = Join-Path $parent '.adcraft-install'

# Junctions don't require Windows developer mode or administrator privileges.
$kind = if ($env:OS -eq 'Windows_NT') { 'Junction' } else { 'SymbolicLink' }
function Test-AdCraftLink($Item) {
    $Item -and $Item.LinkType -eq $kind -and @($Item.Target)[0] -ceq $skill
}

function Get-AdCraftLinkIdentity($Item) {
    # A matching target alone could be a user's own link.
    "adcraft-link-v1`n$link`n$skill`n$($Item.CreationTimeUtc.Ticks)`n"
}

$item = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
$record = Get-Item -LiteralPath $receipt -Force -ErrorAction SilentlyContinue
if ($item -or $record) {
    if (-not (Test-AdCraftLink $item) -or -not $record -or $record.PSIsContainer -or
        ($record.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.File]::ReadAllText($receipt) -cne (Get-AdCraftLinkIdentity $item)) {
        throw "Cannot verify ownership of $link or $receipt. Left both alone. Check them before retrying."
    }
    if (-not $Uninstall) {
        "Already linked: $link"
    } elseif ($DryRun) {
        "Would remove: $link and $receipt"
    } else {
        # Never recurse through a junction in Windows PowerShell.
        [IO.Directory]::Delete($link, $false)
        [IO.File]::Delete($receipt)
        "Removed: $link"
    }
    return
}

if ($Uninstall) {
    "Already absent: $link"
    return
}
if (-not [IO.File]::Exists((Join-Path $skill 'SKILL.md'))) {
    throw "Missing SKILL.md in $skill. Check your AdCraft download."
}
if ($DryRun) {
    "Would link: $link -> $skill"
    "Would record: $receipt"
    return
}

[void][IO.Directory]::CreateDirectory($parent)
# Windows PowerShell treats -Target as a wildcard pattern.
$target = if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Management.Automation.WildcardPattern]::Escape($skill)
} else { $skill }
$null = New-Item -ItemType $kind -Path $link -Target $target
$item = Get-Item -LiteralPath $link -Force
if (-not (Test-AdCraftLink $item)) { throw "Cannot verify the new link at $link." }
try {
    $stream = [IO.File]::Open($receipt, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    try {
        $data = [Text.Encoding]::UTF8.GetBytes((Get-AdCraftLinkIdentity $item))
        $stream.Write($data, 0, $data.Length)
    } finally { $stream.Dispose() }
} catch {
    $current = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
    if ((Test-AdCraftLink $current) -and $current.CreationTimeUtc -eq $item.CreationTimeUtc) {
        [IO.Directory]::Delete($link, $false)
    }
    throw
}
"Linked: $link -> $skill"
