#!/usr/bin/env bash
# Installs, checks and removes the daily dashboard publish job on macOS. ("install" here means
# the scheduled job, not the npm package.)
#
# The job is a launchd agent: macOS's own scheduler, run by your login, no cost, no cloud, no
# model. It starts scripts/dashboard-publish.sh every day at 21:00 local time (a start slept
# through happens at the next wake). A cloud scheduler cannot do this job: the numbers live in
# a SQLite file on your computer.
#
# Node: the job runs on the Node major in .nvmrc (the repo's own pin). `install` finds it itself (the
# current node if it matches, else the newest matching nvm install), checks that the SQLite module loads
# under it, and writes its folder into the agent. Nothing to set by hand.
#
# Usage:
#   scripts/dashboard-schedule.sh print     [--ledger <full path>]   show the agent's plist, change nothing
#   scripts/dashboard-schedule.sh install   [--ledger <full path>]   write the plist and load it
#   scripts/dashboard-schedule.sh status                             is it loaded, its last exit code, the log's end
#   scripts/dashboard-schedule.sh uninstall                          unload it and delete the plist
#
# --ledger: the ledger your gate writes to, when it is not this checkout's output/ledger.sqlite. Coding
# tools on the npm install write to $HOME/.slm-gate/output/ledger.sqlite. Without --ledger the job
# reads the LEDGER_PATH of this checkout's .env, like `pnpm run dashboard:export` does by hand.
#
# `install` never runs a publish. To run one now (it pushes, if the numbers changed):
#   launchctl kickstart gui/$(id -u)/com.zenithfoundry.slm-gate-dashboard

set -euo pipefail

readonly LABEL=com.zenithfoundry.slm-gate-dashboard
readonly PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
readonly LOG="$HOME/Library/Logs/slm-gate-dashboard-publish.log"

die() { echo "dashboard-schedule: $*" >&2; exit 1; }

usage="usage: $0 print|install [--ledger <full path>] | status | uninstall"
command="${1:?$usage}"
shift
ledger=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ledger) ledger="${2:?--ledger needs a full path}"; shift 2 ;;
    *) die "$usage" ;;
  esac
done

repo="$(cd "$(dirname "$0")/.." && pwd -P)"

# launchd starts a job with a bare PATH, so the plist names the folders of pnpm and node.
tool_dir() {
  local path
  path="$(command -v "$1")" || die "$1 not found on PATH; install it first (docs/source/setup.md)"
  dirname "$path"
}

# The folder of the Node the job runs on: the major in .nvmrc. The current node when it matches, else the
# newest nvm install of that major. The SQLite module is compiled per Node, so the one that runs the job must
# be the one that ran `pnpm install`; the check in `install` says so when it is not.
want_major="$(tr -d 'v \n' < "$repo/.nvmrc" | cut -d. -f1)"
pinned_node_dir() {
  local current best
  if current="$(command -v node)" \
    && [ "$("$current" -p 'process.versions.node.split(".")[0]')" = "$want_major" ]; then
    dirname "$current"
    return
  fi
  best="$(ls -d "${NVM_DIR:-$HOME/.nvm}"/versions/node/v"$want_major".* 2>/dev/null | sort -V | tail -n 1)"
  [ -n "$best" ] || die "Node $want_major is needed (the repo's .nvmrc) and was not found. Install it (nvm install $want_major, or https://nodejs.org), then run this again"
  echo "$best/bin"
}

# Loads the database module under that Node, from the repo: it fails when the module was built for another one.
check_sqlite() {
  (cd "$repo" && PATH="$1:$PATH" node -e "new (require('better-sqlite3'))(':memory:').close()") >/dev/null 2>&1 \
    || die "the database module does not load under Node $want_major ($1). Run: cd $repo && PATH=$1:\$PATH pnpm install   then this again"
}

# A plist is XML: refuse the few characters that would break it rather than escape them.
check_text() {
  case "$1" in
    *'<'* | *'>'* | *'&'*) die "refusing a path with < > or & in it: $1" ;;
  esac
}

print_plist() {
  local pnpm_dir node_dir path_value
  pnpm_dir="$(tool_dir pnpm)"
  node_dir="$(pinned_node_dir)"
  # Node's folder first, so `node` is the pinned one even when pnpm lives elsewhere.
  path_value="$node_dir"
  [ "$pnpm_dir" = "$node_dir" ] || path_value="$node_dir:$pnpm_dir"
  path_value="$path_value:/usr/bin:/bin:/usr/sbin:/sbin"
  check_text "$repo"
  check_text "$path_value"

  local ledger_entry=""
  if [ -n "$ledger" ]; then
    case "$ledger" in /*) ;; *) die "--ledger must be a full path, not $ledger" ;; esac
    check_text "$ledger"
    ledger_entry="    <key>LEDGER_PATH</key><string>$ledger</string>"
  fi

  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Publishes the slm-gate dashboard once a day. Written by scripts/dashboard-schedule.sh; see
     docs/reference/analytics.md ("Automatic daily refresh"). -->
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$repo/scripts/dashboard-publish.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path_value</string>
$ledger_entry
  </dict>
  <!-- Every day at 21:00, by the clock of this computer. A start that was slept through happens at the next wake. -->
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>21</integer>
    <key>Minute</key><integer>0</integer>
  </dict>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST
}

require_macos() { [ "$(uname -s)" = Darwin ] || die "launchd is macOS only; on Linux use the cron line in docs/reference/analytics.md"; }

case "$command" in
  print)
    print_plist
    ;;
  install)
    require_macos
    [ -f "$repo/scripts/dashboard-publish.sh" ] || die "scripts/dashboard-publish.sh is missing; run this from a git checkout, not the npm install"
    # The agent keeps pointing at this folder, so refuse a linked worktree: it is meant to be deleted.
    [ "$(git -C "$repo" rev-parse --path-format=absolute --git-dir)" = "$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)" ] \
      || die "$repo is a git worktree, which gets deleted. Run this from your main checkout"
    pinned="$(pinned_node_dir)"   # its own line: a failure inside "$(...)" in an argument would not stop the script
    check_sqlite "$pinned"
    mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
    tmp="$(mktemp)"
    trap 'rm -f "$tmp"' EXIT
    print_plist > "$tmp"
    plutil -lint "$tmp" >/dev/null || die "the plist it wrote is not valid; nothing was installed"
    if [ -f "$PLIST" ]; then
      cp -p "$PLIST" "$PLIST.backup-$(date +%Y%m%d)"
      echo "dashboard-schedule: kept the old agent as $PLIST.backup-$(date +%Y%m%d)"
    fi
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    cp "$tmp" "$PLIST"
    launchctl bootstrap "gui/$(id -u)" "$PLIST" || die "launchctl could not load $PLIST"
    echo "dashboard-schedule: installed. It runs every day at 21:00; the log is $LOG"
    echo "Check it:    scripts/dashboard-schedule.sh status"
    echo "Run it now:  launchctl kickstart gui/$(id -u)/$LABEL   (publishes for real if the numbers changed)"
    ;;
  status)
    require_macos
    [ -f "$PLIST" ] || die "not installed: $PLIST does not exist. Run: scripts/dashboard-schedule.sh install"
    # Only the job's own top-level lines (one tab deep), not the state of its inner events.
    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | awk '/^\t(state|runs|last exit code) =/' | grep . \
      || echo "dashboard-schedule: the plist exists but is not loaded. Run: scripts/dashboard-schedule.sh install"
    echo "--- end of $LOG"
    tail -n 5 "$LOG" 2>/dev/null || echo "(no log yet: it has not run)"
    ;;
  uninstall)
    require_macos
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "dashboard-schedule: removed $LABEL"
    ;;
  *)
    die "$usage"
    ;;
esac
