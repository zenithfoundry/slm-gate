#!/usr/bin/env bash
# Publishes fresh dashboard numbers to GitHub Pages.
#
# HOW OFTEN IT RUNS
#   Once a day at 21:00 local time, when scheduled by the macOS launchd agent that
#   scripts/dashboard-schedule.sh installs (docs/reference/analytics.md, "Automatic daily
#   refresh"). The schedule itself lives in that agent's plist (StartCalendarInterval), not
#   here; change it there. If the Mac is asleep at 21:00, launchd runs the job once on wake;
#   several missed days still produce one run, not a backlog.
#   Run it by hand any time:  scripts/dashboard-publish.sh [--dry-run]
#
# WHEN IT FAILS
#   It stops, writes "FAILED: <what went wrong>" and what to do next to the log, shows a
#   macOS notification and exits 1 (`launchctl list` then shows the exit code). It never
#   retries by itself and nothing fails quietly: an unattended job that stopped without a
#   word would leave the public page stale for days. DASHBOARD_PUBLISH_NOTIFY=off skips the
#   notification only.
#
# WHAT IT DOES
#   1. Exports the dashboard numbers from the local ledger into a private temp folder.
#   2. Builds one commit on top of GitHub's main that changes only site/data.json.
#   3. Pushes that commit. The Pages workflow (.github/workflows/pages.yml) redeploys.
#
# SAFETY GUARDS
#   - Never touches your working copy. No checkout, pull, merge, stash or staging: the
#     commit is built with git plumbing in a throwaway index, so your current branch,
#     staged files and uncommitted work stay exactly as they are, and nothing can
#     conflict with them. The only local effect is a fetch of origin/main.
#   - Changes exactly one file, site/data.json, and verifies that before pushing.
#     site/index.html is never republished from here: an unfinished edit to the
#     dashboard page cannot reach the public site by timer.
#   - Never force-pushes. If main moved on GitHub since the fetch (or a second run won
#     the race), the push is rejected, nothing changes, and the run reports it as a failure.
#   - Skips the commit when the numbers are unchanged (the export's generatedAt stamp
#     is ignored), so idle days add no commits.
#   - Stops before committing if the export fails, finds no ledger (it would publish zeros) or
#     is not valid JSON.
#   - Publishes aggregates only: the export holds counts, token sums, minutes and dates,
#     never prompts, tool names or skill names. No secrets are read or written here.
#   - Temp files are owner-only (umask 077) and deleted on exit, success or failure.
#
# After a publish your local main is one commit behind GitHub; `git pull` as usual.

set -Eeuo pipefail
umask 077

readonly REMOTE=origin
readonly BRANCH=main
readonly DATA_PATH=site/data.json
readonly COMMIT_MESSAGE='chore(dashboard): refresh data'

log() { printf '%s dashboard-publish: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

dry_run=false

# The one way this script fails: say what went wrong and what to do, notify, exit 1.
# The notification passes the text as an argument, so no quoting in it can reach AppleScript.
die() {
  trap - ERR
  log "FAILED: $1"
  log "Nothing was published; the page keeps its last numbers until a run succeeds. After fixing the cause, run: $0"
  if ! $dry_run && [ "${DASHBOARD_PUBLISH_NOTIFY:-on}" != off ] && command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' \
      -e 'display notification (item 1 of argv) with title "slm-gate dashboard not published"' \
      -e 'end run' -- "$1" >/dev/null 2>&1 || true
  fi
  exit 1
}
# Anything not handled below (a failed git or node call) still ends in die, never in a quiet exit.
trap 'die "unexpected error on line $LINENO (exit code $?); the lines above in this log say what failed"' ERR

last_line() { tail -n 1 "$1" | cut -c1-300; }
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=true ;;
    *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")/.."

# launchd starts jobs with a bare PATH; the agent's plist must supply one with pnpm on it.
command -v pnpm >/dev/null \
  || die "pnpm not found on PATH ($PATH). Run scripts/dashboard-schedule.sh install again from a shell where pnpm works; it writes the right PATH into the agent"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git fetch --quiet "$REMOTE" "$BRANCH" 2>"$tmp/git.err" || {
  cat "$tmp/git.err" >&2
  die "could not fetch $REMOTE/$BRANCH from GitHub ($(last_line "$tmp/git.err")). Check the network, and that 'git ls-remote $REMOTE' works without asking for anything. With SSH, store the key in the keychain: ssh-add --apple-use-keychain ~/.ssh/<your-key>"
}
base="$(git rev-parse --verify "refs/remotes/$REMOTE/$BRANCH^{commit}")"

# The page must already be published by hand (see the docs); this job only refreshes data.
git cat-file -e "$base:site/index.html" 2>/dev/null \
  || die "$REMOTE/$BRANCH has no site/index.html. Publish the dashboard once by hand first (docs/reference/analytics.md, \"Publishing the dashboard\")"

log "exporting from the local ledger"
pnpm run --silent dashboard:export -- --out "$tmp/site" >/dev/null 2>"$tmp/export.err" || {
  cat "$tmp/export.err" >&2
  die "the dashboard export failed: $(last_line "$tmp/export.err"). If it mentions NODE_MODULE_VERSION, the job runs on a Node the database module was not built for: run scripts/dashboard-schedule.sh install again"
}
cat "$tmp/export.err" >&2
# A missing ledger exports as all zeros. Published, that would replace real numbers with an empty page.
if grep -q '^No ledger at ' "$tmp/export.err"; then
  die "$(grep -m1 '^No ledger at ' "$tmp/export.err") Refusing to publish zeros. Set LEDGER_PATH to the ledger your gate writes to (docs/reference/analytics.md)"
fi

git show "$base:$DATA_PATH" > "$tmp/published.json" 2>/dev/null || : > "$tmp/published.json"

# Exit 0: numbers changed. Exit 3: unchanged apart from generatedAt. Anything else: bad export.
compare_exports='
const fs = require("node:fs");
const [fresh, published] = process.argv.slice(1).map(f => fs.readFileSync(f, "utf8"));
const withoutStamp = text => { const { generatedAt, ...rest } = JSON.parse(text); return JSON.stringify(rest); };
const next = withoutStamp(fresh);
let previous = null;
try { previous = withoutStamp(published); } catch { /* nothing published yet, or unreadable */ }
process.exit(next === previous ? 3 : 0);
'
if node -e "$compare_exports" "$tmp/site/data.json" "$tmp/published.json"; then
  :
else
  status=$?
  if [ "$status" -eq 3 ]; then
    log "numbers unchanged since the last publish; nothing to do"
    exit 0
  fi
  die "the export is not valid JSON, so nothing was published. Run 'pnpm run dashboard:export' by hand and look at site/data.json"
fi

blob="$(git hash-object -w "$tmp/site/data.json")"
tree="$(
  export GIT_INDEX_FILE="$tmp/index"
  git read-tree "$base"
  git update-index --add --cacheinfo "100644,$blob,$DATA_PATH"
  git write-tree
)"
commit="$(git commit-tree "$tree" -p "$base" -m "$COMMIT_MESSAGE")"

changed="$(git diff-tree --no-commit-id --name-only -r "$base" "$commit")"
[ "$changed" = "$DATA_PATH" ] \
  || die "refusing to push: the commit would change more than $DATA_PATH: $changed"

if $dry_run; then
  log "dry run: would push $commit onto $REMOTE/$BRANCH ($base)"
  git --no-pager show --stat --format='%h %s' "$commit"
  exit 0
fi

git push --quiet "$REMOTE" "$commit:refs/heads/$BRANCH" 2>"$tmp/git.err" || {
  cat "$tmp/git.err" >&2
  die "the push to $REMOTE/$BRANCH failed ($(last_line "$tmp/git.err")). If main moved since the fetch, run the script again by hand; otherwise check that 'git ls-remote $REMOTE' works and that you can push to this repository"
}
log "published $commit; GitHub Pages will redeploy in about a minute"
