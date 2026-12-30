#!/usr/bin/env bash
# fetch.sh <owner/repo> <version> <folder>: the finished store pictures of a version, as CI made them. Needs gh with read access
# to that repository's actions. Exits 3 when there is no set (or it has expired), so a release can keep the store's pictures.
set -euo pipefail
repo="$1" version="$2" out="$3"
id="$(gh api "repos/$repo/actions/artifacts?name=store-pictures-$version&per_page=50" \
  --jq '[.artifacts[] | select(.expired | not) | select(.workflow_run.head_repository_id == .workflow_run.repository_id)] | sort_by(.created_at) | last | .id // empty')"
[ -n "$id" ] || { echo "no store pictures for $repo $version" >&2; exit 3; }
mkdir -p "$out"; zip="$(mktemp)"; trap 'rm -f "$zip"' EXIT
gh api "repos/$repo/actions/artifacts/$id/zip" > "$zip"
unzip -q -o "$zip" -d "$out"
python3 -I - "$out" "$version" <<'P'
import json, os, sys
m = json.load(open(os.path.join(sys.argv[1], "pictures.json")))
missing = [f["file"] for f in m["files"] if not os.path.isfile(os.path.join(sys.argv[1], f["file"]))]
if m["version"] != sys.argv[2] or missing:
    sys.exit(f"the set is for {m['version']}, missing {missing}")
print(f"{len(m['files'])} store pictures for {m['version']}, made from {m['source'][:9]}")
P
