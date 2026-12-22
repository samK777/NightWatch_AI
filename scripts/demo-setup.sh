#!/bin/bash
# One-command setup and run of the pull-the-plug demo on a fresh Mac or Linux machine.
#
#   bash <(curl --proto '=https' --tlsv1.2 -fsSL https://raw.githubusercontent.com/samK777/NightWatch_AI/ujjwal/demo-pull-the-plug/scripts/demo-setup.sh)
#
# Installs whatever is missing (Homebrew, Node, jq, gh, git and Docker via Colima on macOS; apt, NodeSource
# and get.docker.com on Debian/Ubuntu), signs in to GitHub, downloads NightWatch to ~/NightWatch_AI,
# asks once for a SonarCloud token, writes .env (GitHub token taken from `gh auth token`), then runs
# scripts/demo-pull-the-plug.sh. Only Tirion must already be installed and signed in.
set -u
fail() { printf '\033[1;31m%s\033[0m\n' "$1"; exit 1; }
say() { printf '\033[1;36m%s\033[0m\n' "$1"; }

DIR="${NIGHTWATCH_DIR:-$HOME/NightWatch_AI}"
BRANCH=ujjwal/demo-pull-the-plug

say "1/5 Tools (installs anything missing; may ask for your computer password)"
command -v tirion >/dev/null || fail "Tirion is not on PATH. Install it and sign in first."
node_ok() { command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'; }
docker_up() { docker info >/dev/null 2>&1; }
wait_docker() { for _ in $(seq 1 90); do docker_up && return 0; sleep 2; done; return 1; }

if [[ "$(uname)" = Darwin ]]; then
  if ! command -v brew >/dev/null; then
    say "Installing Homebrew (press Enter and type your Mac password when asked)..."
    /bin/bash -c "$(curl --proto '=https' --tlsv1.2 -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || fail "Homebrew install failed"
  fi
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [[ -x "$b" ]] && eval "$("$b" shellenv)"; done
  need=()
  for t in jq gh git; do command -v "$t" >/dev/null || need+=("$t"); done
  node_ok || need+=(node)
  if [[ "${#need[@]}" -gt 0 ]]; then brew install "${need[@]}" || fail "brew install ${need[*]} failed"; fi
  node_ok || brew upgrade node || fail "Could not get Node 22.18 or newer"
  if ! docker_up; then
    if [[ -d /Applications/Docker.app ]]; then
      say "Starting Docker Desktop..."
      open -a Docker
      wait_docker || fail "Docker Desktop did not start. Open it once, accept its terms, then run this again."
    else
      say "Installing Docker (Colima, no Docker Desktop needed)..."
      for t in colima docker; do command -v "$t" >/dev/null || brew install "$t" || fail "brew install $t failed"; done
      colima status >/dev/null 2>&1 || colima start --cpu 2 --memory 4 || fail "colima start failed"
      wait_docker || fail "Docker did not start"
    fi
  fi
elif command -v apt-get >/dev/null; then
  SUDO=""
  [[ "$(id -u)" -ne 0 ]] && SUDO=sudo
  $SUDO apt-get update -qq || fail "apt-get update failed"
  $SUDO apt-get install -y -qq curl ca-certificates git jq gh || fail "apt-get install failed"
  if ! node_ok; then
    curl --proto '=https' --tlsv1.2 -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash - && $SUDO apt-get install -y -qq nodejs || fail "Node install failed"
  fi
  if ! command -v docker >/dev/null; then
    curl --proto '=https' --tlsv1.2 -fsSL https://get.docker.com | $SUDO sh || fail "Docker install failed"
  fi
  $SUDO systemctl start docker 2>/dev/null
  if ! docker_up; then
    if $SUDO docker info >/dev/null 2>&1; then
      $SUDO usermod -aG docker "$USER"
      fail "Docker is installed. Log out and back in once (so you can use Docker without sudo), then run this again."
    fi
    fail "Docker is not running"
  fi
else
  fail "Unsupported system: install Node 22.18+, jq, gh, git and Docker, then run this again."
fi
node_ok || fail "Node 22.18 or newer is needed (have $(node -v 2>/dev/null))"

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
