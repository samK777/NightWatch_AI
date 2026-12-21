#!/bin/bash
# Removes the NightWatch crew launchd agent installed by scripts/install-launchd.sh.
# The supervisor gets SIGTERM from launchd, stops the runner cleanly and exits without a restart.
set -euo pipefail

LABEL="com.nightwatch.crew"
uid="$(/usr/bin/id -u)"
target="$HOME/Library/LaunchAgents/$LABEL.plist"
/bin/launchctl bootout "gui/$uid/$LABEL" 2>/dev/null || true
if [[ -f "$target" ]]; then
  /bin/rm -f "$target"
  echo "removed $target"
else
  echo "$target was not installed"
fi
