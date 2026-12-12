#!/bin/bash
# Install a self-contained, read-only daily check for the current macOS user.
set -euo pipefail
test "$(uname -s)" = Darwin
cd "$(dirname "$0")/../.."
label=dev.rolebook.release-audit
domain="gui/$(id -u)"
state="$HOME/.local/state/rolebook-releases"
plist="$HOME/Library/LaunchAgents/$label.plist"
if [[ "${1:-}" == --remove ]]; then
  launchctl bootout "$domain/$label" 2>/dev/null || true
  rm -f "$plist" "$state/audit.js"
  exit 0
fi
umask 077
mkdir -p "$state" "$(dirname "$plist")"
test -x "$HOME/.local/bin/rolebook-public-check"
bun build scripts/release/daily.ts --target=bun --outfile="$state/audit.js"
python3 - "$plist" "$label" "$state" "$(command -v bun)" <<'PY'
import os, plistlib, sys
_,path,label,state,bun=sys.argv
with open(path,'wb') as out:
    plistlib.dump(dict(Label=label,ProgramArguments=['/usr/bin/env','-i','HOME='+os.path.expanduser('~'),'PATH=/usr/bin:/bin',bun,state+'/audit.js'],
        WorkingDirectory=state,StartCalendarInterval=dict(Hour=9,Minute=15),
        StandardOutPath=state+'/audit.log',StandardErrorPath=state+'/audit.log'),out)
PY
plutil -lint "$plist"
launchctl bootout "$domain/$label" 2>/dev/null || true
launchctl bootstrap "$domain" "$plist"
launchctl kickstart "$domain/$label"
