#!/bin/bash
# Pull-the-plug demo, fully automatic. Record your screen, then run:
#
#   bash scripts/demo-pull-the-plug.sh
#
# It starts a one-issue NightWatch run under the supervisor, waits until Tirion is mid-fix,
# kills the runner and its Tirion with SIGKILL (no chance to save or clean up), and shows the
# supervisor restarting it and resuming from the saved step until a draft PR opens.
# Then it stops the run, which writes the Morning Report PDF to the Desktop and opens it.
#
# Do not run it while another NightWatch run is going (they share the SonarCloud check).
#
# Needs (macOS or Linux): Node 22.18+, `npm ci` done in this repo, jq, gh (signed in), Docker running
# (Docker Desktop or Colima), Tirion installed and signed in, and a filled-in .env (see .env.example)
# with SONAR_TOKEN, SONAR_ORGANIZATION, SONAR_PROJECT_KEY, SONAR_VERIFY_PROJECT_KEY and a GITHUB_TOKEN
# that can push branches and open PRs on the target repo.
set -u
cd "$(dirname "$0")/.."

FINDING_FILE=demo/finding-s3649.json   # SQL injection, src/routes/users.js
REPO="${DEMO_TARGET_REPO:-ujj14kal/nightwatch-target}"
ID="demo-plug-$(date +%H%M%S)"
STATE=".nightwatch/$ID"
LOG="runs/$ID.jsonl"
if [[ -z "${DOCKER_HOST:-}" && -S "$HOME/.colima/default/docker.sock" ]]; then
  export DOCKER_HOST="unix://$HOME/.colima/default/docker.sock"
fi
export GITHUB_REPO="$REPO"

bold() { printf '\n\033[1;%sm==== %s ====\033[0m\n\n' "$1" "$2"; }
fail() { printf '\033[1;31m%s\033[0m\n' "$1"; exit 1; }
seen() { [[ -f "$LOG" ]] && jq -e "select($1)" "$LOG" >/dev/null 2>&1; }
wait_for() { # $1 jq filter, $2 seconds
  local i=0
  while ! seen "$1"; do
    sleep 1; i=$((i + 1))
    [[ "$i" -ge "$2" ]] && return 1
  done
  return 0
}

pgrep -f 'run-id final-six-hour' >/dev/null && fail "The final six-hour run is still going. Run this after it ends."
docker info >/dev/null 2>&1 || fail "Docker is not running. Start Docker Desktop, or: colima start"
for tool in node npm jq gh git tirion; do
  command -v "$tool" >/dev/null || fail "Missing: $tool"
done
[[ -f .env ]] || fail "No .env here. Copy .env.example to .env and fill in the SonarCloud and GitHub values."
[[ -d node_modules ]] || fail "Run 'npm ci --ignore-scripts' in this folder first."
gh auth status >/dev/null 2>&1 || fail "Sign in to GitHub first: gh auth login"

mkdir -p .e2e runs
cp "$FINDING_FILE" .e2e/demo-finding.json || fail "Finding file not found: $FINDING_FILE"
KEY=$(jq -r '.[0].key' .e2e/demo-finding.json)

# GitHub refuses a second branch for the same issue, so free it first (closed, never merged).
if gh api "repos/$REPO/branches/fix/$KEY" >/dev/null 2>&1; then
  for n in $(gh pr list --repo "$REPO" --head "fix/$KEY" --state open --json number --jq '.[].number'); do
    gh pr close "$n" --repo "$REPO" --comment "Closed without merging to re-run this issue for the pull-the-plug demo." >/dev/null
  done
  gh api -X DELETE "repos/$REPO/git/refs/heads/fix/$KEY" >/dev/null || fail "Could not delete branch fix/$KEY"
fi
git clone -q "https://github.com/$REPO.git" ".e2e/target-$ID" || fail "Could not clone $REPO"
# The sandbox runs tests offline, so it needs an image with the target's dependencies installed.
if ! docker image inspect nightwatch-target-deps >/dev/null 2>&1; then
  echo "Building the test image nightwatch-target-deps (first time only)..."
  docker build -q -t nightwatch-target-deps ".e2e/target-$ID" >/dev/null || fail "Could not build the test image"
fi

bold 36 "NightWatch: one SonarCloud issue, fixed by Tirion, under the supervisor ($ID)"
node scripts/supervisor.ts --run-id "$ID" -- --loop --max-hours 1 --poll-interval-ms 600000 \
  --findings .e2e/demo-finding.json --state "$STATE" --worktrees ".e2e/worktrees-$ID" \
  --target ".e2e/target-$ID" --heartbeat ".night-shift/$ID-heartbeat.json" \
  --image nightwatch-target-deps --entry-point src/server.js \
  --prepare-command 'ln -s /app/node_modules node_modules' --junit-path junit.xml \
  > ".e2e/$ID-supervisor.out" 2>&1 &
SUP=$!

# Live view of what each agent does.
until [[ -f "$LOG" ]]; do sleep 1; kill -0 "$SUP" 2>/dev/null || { cat ".e2e/$ID-supervisor.out"; fail "The supervisor stopped."; }; done
tail -n +1 -F "$LOG" 2>/dev/null | jq --unbuffered -r '
  select(.action != "heartbeat" and (.action | test("checkpoint") | not))
  | "\(.ts[11:19])  \(.agent | .[0:18] | . + (" " * (18 - length)))  \(.action): \(.result[0:110])"' &
VIEW=$!
trap 'kill "$VIEW" 2>/dev/null' EXIT

wait_for '.action == "start fix"' 300 || fail "Tirion never started fixing."
sleep 8
PID=$(jq -r '.child_pid' "$STATE/supervisor.json")
bold 31 "PULLING THE PLUG: kill -9 on the runner and Tirion (pid $PID) while it is mid-fix"
kill -9 -- "-$PID" 2>/dev/null || kill -9 "$PID"

wait_for '.action == "restart"' 120 || fail "The supervisor did not restart the runner."
bold 33 "Supervisor restarted the runner: it resumes from the saved step, the half-done fix is discarded and redone"

wait_for '.action == "pr opened" or .action == "pr blocked" or (.action == "pass done")' 900 \
  || fail "No result within 15 minutes."
sleep 2
if seen '.action == "pr opened"'; then
  URL=$(jq -r 'select(.action == "pr opened") | .result' "$LOG" | grep -oE 'https://github.com/[^ ]+' | tail -1)
  bold 32 "Survived the crash and opened a draft PR: $URL"
else
  bold 33 "Survived the crash; this issue went to a human (see the report for why)"
fi

kill -TERM "$SUP"; wait "$SUP" 2>/dev/null
kill "$VIEW" 2>/dev/null
echo; grep -E 'Morning Report|Desktop PDF' ".e2e/$ID-supervisor.out"
PDF="$HOME/Desktop/NightWatch Report $ID.pdf"
[[ -f "$PDF" ]] && open "$PDF"
[[ -n "${URL:-}" ]] && open "$URL"
