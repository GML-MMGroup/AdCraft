#!/bin/sh
# Link one local skill. The host will use its CLI, without a plugin or MCP server.
set -eu

usage() {
    cat <<'USAGE'
Usage: sh scripts/install-skill.sh [--host NAME] [--home DIR] [--dry-run] [--uninstall]
  agents (default), codex, gemini, opencode, pi and devin share ~/.agents/skills.
  Other hosts: claude, openclaw, vibe, vscode, copilot, hermes, cline, kimi, trae,
  nanobot, kiro. Use the same host and checkout to uninstall.
USAGE
}

fail() {
    printf 'AdCraft: %s\n' "$*" >&2
    exit 1
}

host=agents
home=${HOME:-}
dry_run=false
uninstall=false
while [ "$#" -gt 0 ]; do
    case $1 in
        --host|--home)
            [ "$#" -ge 2 ] || fail "$1 needs a value. See --help."
            if [ "$1" = --host ]; then host=$2; else home=$2; fi
            shift ;;
        --dry-run) dry_run=true ;;
        --uninstall) uninstall=true ;;
        --help|-h) usage; exit 0 ;;
        *) fail "Unknown argument '$1'. See --help." ;;
    esac
    shift
done

case $host in
    agents|codex|gemini|opencode|pi|devin) folder=.agents ;;
    claude|openclaw|vibe|hermes|cline|trae|kiro) folder=.$host ;;
    vscode|copilot) folder=.copilot ;;
    kimi) folder=.kimi-code ;;
    nanobot) folder=.nanobot/workspace ;;
    *) fail "Unknown host '$host'. See --help." ;;
esac
# Git Bash may silently copy the directory when asked for a symbolic link.
case $(uname -s) in
    MINGW*|MSYS*) fail 'On Windows use scripts/install-skill.ps1 in PowerShell.' ;;
esac
case $home in
    /*) ;;
    *) fail 'Set HOME or pass an absolute directory with --home.' ;;
esac

CDPATH=
root=$(cd -P "$(dirname "$0")/.." && pwd -P) || fail 'Cannot find the checkout.'
skill=$root/plugins/adcraft/skills/adcraft
parent=${home%/}/$folder/skills
link=$parent/adcraft
receipt=$parent/.adcraft-install

# Record which link was created. A matching target alone could be a user's own link.
identity() {
    inode=$(LC_ALL=C ls -di "$link") || return 1
    # ls may pad an inode with leading spaces.
    inode=${inode#"${inode%%[! ]*}"}
    printf 'adcraft-link-v1\n%s\n%s\n%s\n' "$link" "$skill" "${inode%% *}"
}

is_owned() {
    [ -L "$link" ] && [ "$(readlink "$link")" = "$skill" ] || return 1
    [ ! -L "$receipt" ] && [ -f "$receipt" ] || return 1
    expected=$(identity) || return 1
    printf '%s\n' "$expected" | cmp -s - "$receipt"
}

if [ -e "$link" ] || [ -L "$link" ] || [ -e "$receipt" ] || [ -L "$receipt" ]; then
    is_owned || fail "Cannot verify ownership of $link or $receipt. Left both alone. Check them before retrying."
    if ! "$uninstall"; then
        printf 'Already linked: %s\n' "$link"
    elif "$dry_run"; then
        printf 'Would remove: %s and %s\n' "$link" "$receipt"
    else
        unlink "$link"
        unlink "$receipt"
        printf 'Removed: %s\n' "$link"
    fi
    exit 0
fi

if "$uninstall"; then
    printf 'Already absent: %s\n' "$link"
    exit 0
fi
[ -f "$skill/SKILL.md" ] || fail "Missing $skill/SKILL.md. Check your AdCraft download."
if "$dry_run"; then
    printf 'Would link: %s -> %s\nWould record: %s\n' "$link" "$skill" "$receipt"
    exit 0
fi

mkdir -p "$parent"
# Pass the parent so ln refuses even a concurrently created directory named adcraft.
ln -s "$skill" "$parent/"
if ! (set -C; identity > "$receipt"); then
    if [ -L "$link" ] && [ "$(readlink "$link")" = "$skill" ]; then unlink "$link"; fi
    fail "Could not record the installation in $receipt. Check directory permissions."
fi
printf 'Linked: %s -> %s\n' "$link" "$skill"
