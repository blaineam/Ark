#!/usr/bin/env bash
# Used by next/action.yml. The push uses the run's own GitHub token, and GitHub starts no workflow for such a push,
# so the version commit can never start another run or release.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tree=$(mktemp -d)/main
for try in 1 2 3 4 5; do
  git fetch -q --no-tags --depth=1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
  git worktree remove -f "$tree" 2>/dev/null || true
  git worktree add -q --detach "$tree" "origin/$BRANCH"
  next=$(node "$here/version.mjs" after "$VERSION" --dir "$tree" --prefix "$PREFIX" --released-from "$PWD")
  if git -C "$tree" diff --quiet; then echo "$BRANCH is already past $VERSION."; exit 0; fi
  git -C "$tree" -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit -qam "Version ${next:-after $VERSION}${NOTE:+ $NOTE}"
  if git -C "$tree" push -q origin "HEAD:$BRANCH"; then echo "$BRANCH moved on to ${next:-the next version}."; exit 0; fi
  sleep "$try"
done
echo "::error title=Next version::could not push to $BRANCH"; exit 1
