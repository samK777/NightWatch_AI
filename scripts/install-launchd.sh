#!/bin/bash
# Installs the NightWatch crew supervisor as a launchd agent (starts at login/boot, restarted if it dies).
#
#   scripts/install-launchd.sh [--print] [--repo /abs/repo] [--node /abs/node] [-- <supervise args>]
#   scripts/install-launchd.sh -- -- --loop --from-sonar my_project_key
#
# The arguments after the first "--" are what `npm run supervise --` would get: supervisor options, then
# "--" and the night-shift arguments. --print writes the generated plist to stdout and changes nothing.
# Without --print it copies the plist to ~/Library/LaunchAgents and runs launchctl bootstrap gui/<uid>.
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

LABEL="com.nightwatch.crew"
LAUNCHCTL="/bin/launchctl"

usage() {
  echo "usage: $0 [--print] [--repo /abs/repo] [--node /abs/node] [-- <supervise args>]" >&2
  exit 2
}

script_dir="$(cd "$(/usr/bin/dirname "$0")" && pwd -P)"
repo="$(cd "$script_dir/.." && pwd -P)"
node=""
print=0
args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --print) print=1 ;;
    --repo) [[ $# -ge 2 ]] || usage; repo="$2"; shift ;;
    --node) [[ $# -ge 2 ]] || usage; node="$2"; shift ;;
    --) shift; args=("$@"); break ;;
    *) usage ;;
  esac
  shift
done

if [[ -z "$node" ]]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -x "$candidate" ]]; then node="$candidate"; break; fi
  done
fi
case "$repo" in /*) ;; *) echo "--repo must be an absolute path" >&2; exit 2 ;; esac
case "$node" in /*) ;; *) echo "node not found: pass --node /absolute/path/to/node" >&2; exit 2 ;; esac
[[ -f "$repo/scripts/supervisor.ts" ]] || { echo "$repo is not a NightWatch checkout" >&2; exit 2; }
[[ -x "$node" ]] || { echo "$node is not executable" >&2; exit 2; }

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  printf '%s' "$s"
}

template="$repo/deploy/$LABEL.plist"
[[ -f "$template" ]] || { echo "missing $template" >&2; exit 2; }
repo_x="$(xml_escape "$repo")"
node_x="$(xml_escape "$node")"

render() {
  local line arg
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" = "@PROGRAM_ARGS@" ]]; then
      if [[ ${#args[@]} -gt 0 ]]; then
        for arg in "${args[@]}"; do
          printf '    <string>%s</string>\n' "$(xml_escape "$arg")"
        done
      fi
      continue
    fi
    line="${line//@REPO_DIR@/$repo_x}"
    line="${line//@NODE_BIN@/$node_x}"
    printf '%s\n' "$line"
  done < "$template"
}

if [[ "$print" -eq 1 ]]; then
  render
  exit 0
fi

[[ "$(/usr/bin/uname -s)" = "Darwin" ]] || { echo "launchd is macOS only" >&2; exit 2; }
agents="$HOME/Library/LaunchAgents"
target="$agents/$LABEL.plist"
uid="$(/usr/bin/id -u)"
/bin/mkdir -p "$agents" "$repo/runs"
render > "$target.tmp"
/usr/bin/plutil -lint "$target.tmp" >/dev/null
/bin/mv "$target.tmp" "$target"
"$LAUNCHCTL" bootout "gui/$uid/$LABEL" 2>/dev/null || true
"$LAUNCHCTL" bootstrap "gui/$uid" "$target"
echo "installed $target (launchctl print gui/$uid/$LABEL to inspect)"
