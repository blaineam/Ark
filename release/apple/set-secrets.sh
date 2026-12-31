#!/usr/bin/env bash
# Gives repositories the secrets that the App Store release needs. The owner runs it on their own computer, with their own key files.
# Nothing is printed or stored: each value goes straight from the file to GitHub, which encrypts it.
#
#   ASC_KEY_ID=… ASC_ISSUER_ID=… APPLE_TEAM_ID=… release/apple/set-secrets.sh --key AuthKey.p8 [--registry suite.json] OWNER/REPO...
#
# A name that a repository has already is left alone. --replace writes it again. --dry-run only says what is missing.
set -euo pipefail
key='' registry='' replace='' dry='' repos=()
while [ $# -gt 0 ]; do case "$1" in
  --key) key=$2; shift 2 ;; --registry) registry=$2; shift 2 ;; --replace) replace=1; shift ;; --dry-run) dry=1; shift ;;
  -*) sed -n '2,8p' "$0"; exit 2 ;; *) repos+=("$1"); shift ;;
esac; done
[ "${#repos[@]}" -gt 0 ] || { sed -n '2,8p' "$0"; exit 2; }
if [ -z "$dry" ]; then
  : "${ASC_KEY_ID:?}" "${ASC_ISSUER_ID:?}" "${APPLE_TEAM_ID:?}"
  grep -q 'BEGIN PRIVATE KEY' "${key:?--key AuthKey.p8 is missing}" || { echo "$key is not an App Store Connect key" >&2; exit 1; }
  [ -z "$registry" ] || node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$registry" || { echo "$registry is not JSON" >&2; exit 1; }
fi
value() { case "$1" in
  ASC_KEY_P8_BASE64) base64 < "$key" | tr -d '\n' ;; MILLER_SUITE_REGISTRY_B64) base64 < "$registry" | tr -d '\n' ;; *) printf '%s' "${!1}" ;;
esac; }
for repo in "${repos[@]}"; do
  have=$(gh secret list --repo "$repo" | cut -f1)
  for name in ASC_KEY_P8_BASE64 ASC_KEY_ID ASC_ISSUER_ID APPLE_TEAM_ID MILLER_SUITE_REGISTRY_B64; do
    if [ -z "$replace" ] && grep -qx "$name" <<< "$have"; then continue; fi
    if [ -n "$dry" ]; then echo "$repo has no $name"; continue; fi
    if [ "$name" = MILLER_SUITE_REGISTRY_B64 ] && [ -z "$registry" ]; then continue; fi
    value "$name" | gh secret set "$name" --repo "$repo" >/dev/null && echo "$repo: $name"
  done
done
