#!/bin/bash
# Xcode Cloud: end a run early when the app's version is already on sale, because App Store Connect
# would refuse the upload after the whole build. Called from each app's ci_post_clone.sh:
#   xcc-version-guard.sh <repository root>
# Exit 1 only when it is sure. Anything it cannot tell (no network, not an archive, not iOS/iPadOS,
# version not found) lets the build go on. Uses Apple's public lookup, so it needs no key; that lookup
# only knows the iOS/iPadOS version and may lag a release by a few hours.
ROOT="${1:-.}"
BUNDLE="${CI_BUNDLE_ID:-}"
[ -n "$BUNDLE" ] || exit 0
[ "${CI_XCODEBUILD_ACTION:-archive}" = "archive" ] || exit 0
[ "${CI_PRODUCT_PLATFORM:-iOS}" = "iOS" ] || exit 0

# The app's version: the highest one declared by the project (XcodeGen spec, project file or app Info.plist).
version=$(cd "$ROOT" 2>/dev/null && find . \( -name .git -o -name Vendor -o -name Packages -o -name Pods -o -name Legacy -o -name Tools -o -name node_modules -o -name build -o -name target \) -prune -o \
    \( -name project.yml -o -name project.pbxproj -o -name Info.plist \) -type f -print0 2>/dev/null |
  xargs -0 awk '
    /MARKETING_VERSION[ \t]*[:=]/ || /CFBundleShortVersionString[ \t]*:/ { if (match($0, /[0-9]+\.[0-9]+(\.[0-9]+)?/)) print substr($0, RSTART, RLENGTH) }
    /<key>CFBundleShortVersionString<\/key>/ { if ((getline l) > 0 && match(l, /[0-9]+\.[0-9]+(\.[0-9]+)?/)) print substr(l, RSTART, RLENGTH) }
  ' 2>/dev/null | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)
[ -n "$version" ] && [ "$version" != "1.0" ] || exit 0

live=$(curl -fsS --max-time 20 "https://itunes.apple.com/lookup?bundleId=$BUNDLE" 2>/dev/null |
  sed -n 's/.*"version":[ ]*"\([0-9][0-9.]*\)".*/\1/p' | head -1)
[ -n "$live" ] || exit 0

newest=$(printf '%s\n%s\n' "$version" "$live" | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)
if [ "$version" = "$live" ] || [ "$newest" = "$live" ]; then
  echo "error: STOPPED EARLY: version $version of $BUNDLE can't be uploaded, $live is already on sale." >&2
  echo "error: Raise MARKETING_VERSION above $live, then push again." >&2
  exit 1
fi
echo "Version guard: $version is newer than $live on sale."
