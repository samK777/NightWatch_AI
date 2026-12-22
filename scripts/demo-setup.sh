#!/bin/bash
# One-command setup and run of the pull-the-plug demo on a fresh Mac or Linux machine.
#
#   bash <(curl -fsSL https://raw.githubusercontent.com/samK777/NightWatch_AI/ujjwal/demo-pull-the-plug/scripts/demo-setup.sh)
#
# Installs missing tools (Homebrew on macOS), signs in to GitHub, downloads NightWatch to ~/NightWatch_AI,
# asks once for a SonarCloud token, writes .env (GitHub token taken from `gh auth token`), then runs
# scripts/demo-pull-the-plug.sh. Needs Tirion installed and signed in, and Docker installed.
set -u
fail() { printf '\033[1;31m%s\033[0m\n' "$1"; exit 1; }
say() { printf '\033[1;36m%s\033[0m\n' "$1"; }

DIR="${NIGHTWATCH_DIR:-$HOME/NightWatch_AI}"
BRANCH=ujjwal/demo-pull-the-plug

say "1/5 Tools"
need=()
for t in node jq gh git; do command -v "$t" >/dev/null || need+=("$t"); done
if [[ "${#need[@]}" -gt 0 ]]; then
  if command -v brew >/dev/null; then
    brew install "${need[@]}" || fail "brew install failed"
  else
    fail "Install these first: ${need[*]}"
  fi
fi
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)' \
  || fail "Node 22.18 or newer is needed (have $(node -v)). On a Mac: brew upgrade node"
command -v tirion >/dev/null || fail "Tirion is not on PATH. Install it and sign in first."
if ! docker info >/dev/null 2>&1; then
  [[ "$(uname)" = Darwin ]] && open -a Docker 2>/dev/null
  say "Waiting for Docker to start..."
  for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 2; done
  docker info >/dev/null 2>&1 || fail "Docker is not running. Start Docker Desktop and run this again."
fi

say "2/5 GitHub sign-in"
gh auth status >/dev/null 2>&1 || gh auth login -h github.com -p https -w || fail "GitHub sign-in failed"
gh api repos/ujj14kal/nightwatch-target --jq '.permissions.push' 2>/dev/null | grep -q true \
  || fail "Your GitHub account can't push to ujj14kal/nightwatch-target yet. Accept the collaborator invite first."

say "3/5 Download NightWatch to $DIR"
if [[ -d "$DIR/.git" ]]; then
  git -C "$DIR" fetch -q origin "$BRANCH" && git -C "$DIR" checkout -q "$BRANCH" && git -C "$DIR" pull -q --ff-only origin "$BRANCH" \
    || fail "Could not update $DIR"
else
  git clone -q -b "$BRANCH" https://github.com/samK777/NightWatch_AI.git "$DIR" || fail "Could not download NightWatch"
fi
cd "$DIR" || exit 1
npm ci --ignore-scripts --no-audit --no-fund >/dev/null || fail "npm ci failed"

say "4/5 Settings (.env)"
if [[ ! -f .env ]]; then
  printf 'Paste your SonarCloud token (sonarcloud.io > My Account > Security), then Enter: '
  read -rs SONAR; echo
  [[ -n "$SONAR" ]] || fail "No token entered"
  umask 077
  {
    echo "SONAR_HOST_URL=https://sonarcloud.io"
    echo "SONAR_TOKEN=$SONAR"
    echo "SONAR_ORGANIZATION=ujj14kal"
    echo "SONAR_PROJECT_KEY=ujj14kal_nightwatch-target"
    echo "SONAR_VERIFY_PROJECT_KEY=ujj14kal_nightwatch-target-verify"
    echo "SONAR_SCANNER=sonar-scanner-npm"
    echo "SONAR_TASK_TIMEOUT_MS=300000"
    echo "GITHUB_TOKEN=$(gh auth token)"
    echo "GITHUB_REPO=ujj14kal/nightwatch-target"
    echo "GITHUB_BASE_BRANCH=main"
    echo "GITHUB_API_URL=https://api.github.com"
  } > .env
  unset SONAR
  echo ".env written (only readable by you; git ignores it)."
else
  echo ".env already exists; keeping it."
fi

say "5/5 Pull-the-plug demo (start your screen recording now)"
sleep 3
exec bash scripts/demo-pull-the-plug.sh
