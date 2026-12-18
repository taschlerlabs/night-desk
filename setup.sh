#!/bin/sh
# One-time setup for a teammate's laptop. Run it once inside the cloned repository:  sh setup.sh
# Works on macOS, Linux and Git Bash on Windows. Changes only this repository's git settings and its .env.
set -e

ok()   { printf '  ok    %s\n' "$1"; }
fail() { printf '  FIX   %s\n' "$1"; problems=1; }
problems=0

echo "Checking this laptop:"
command -v git >/dev/null 2>&1 && ok "git $(git --version | awk '{print $3}')" || fail "git is missing: install it (git-scm.com)"
if command -v node >/dev/null 2>&1; then
  major=$(node -v | sed 's/^v//' | cut -d. -f1)
  [ "$major" -ge 22 ] && ok "node $(node -v)" || fail "node $(node -v) is too old: install Node 22 or newer (nodejs.org)"
else
  fail "node is missing: install Node 22 or newer (nodejs.org)"
fi
git ls-remote origin >/dev/null 2>&1 && ok "GitHub access to this repository" \
  || fail "no GitHub access: accept the invite on github.com, then sign in (gh auth login, or GitHub Desktop)"

# Two people push to main all day: rebase instead of merge commits, stash local edits automatically.
git config pull.rebase true
git config rebase.autoStash true
git config push.autoSetupRemote true
ok "git set to pull with rebase"
# Team tools (work loop, review, commit hook) come from the private team repository and stay local.
TEAM="${TEAM_REPO:-taschlerlabs/night-desk-team}"
if command -v gh >/dev/null 2>&1; then
  inv=$(gh api user/repository_invitations --jq ".[] | select(.repository.full_name == \"$TEAM\") | .id" 2>/dev/null || true)
  [ -n "$inv" ] && gh api -X PATCH "user/repository_invitations/$inv" >/dev/null 2>&1 || true
  if gh api -H "Accept: application/vnd.github.raw" "repos/$TEAM/contents/team-install.sh" > .git/team-install.sh 2>/dev/null; then
    sh .git/team-install.sh "$TEAM" || fail "team tools could not be installed, run sh setup.sh again"
  else
    fail "no access to $TEAM yet: accept its invite on github.com, then run sh setup.sh again"
  fi
else
  fail "gh is missing: install the GitHub CLI and run gh auth login"
fi

if [ ! -f .env ]; then
  printf 'XAI_API_KEY=\nXAI_TEXT_MODEL=grok-4.7\nPORT=3000\n' > .env
  echo "  note  .env created: put your own xAI API key after XAI_API_KEY= (console.x.ai, from your hackathon credit)"
else
  ok ".env exists"
fi
if [ -f package.json ] && command -v npm >/dev/null 2>&1; then
  npm install --silent && ok "npm packages installed"
fi

echo
if [ "$problems" -ne 0 ]; then
  echo "Fix the lines marked FIX, then run: sh setup.sh"
  exit 1
fi
echo "Ready. Open this folder in Grok Build, Agent mode, and send:"
echo
echo "  Read AGENTS.md and TASKS.md. Pull, claim the next open step whose owner is Matthias, do it, test it,"
echo "  mark it done in TASKS.md and push. Then take the next one."
