#!/bin/sh
# Writes the plans-offer rule as one Swift file, for apps that sell something of their own and do not use this package.
# The rule and its tests live here; the copies are never edited.
# Usage: MillerSuite/scripts/export-offer.sh <destination, e.g. App/SuiteOffer.swift>
set -eu
DST="${1:?usage: export-offer.sh <destination.swift>}"
S="$(cd "$(dirname "$0")/../Sources/MillerSuite" && pwd)"
{
  echo "// Copy of the plans-offer rule from github.com/blaineam/ark (MillerSuite/Sources/MillerSuite/SuiteOffer.swift); its tests run there."
  echo "// Refresh with MillerSuite/scripts/export-offer.sh in that repository; do not edit here."
  echo
  cat "$S/SuiteOffer.swift"
  echo
  sed '/^import Foundation$/d' "$S/SuiteReviewAsk.swift"
  echo
  sed -n '/^\/\/\/ Where a nudge/,/^public final class SuiteMemoryNudgeStore/p' "$S/SuiteDiscovery.swift" | sed '$d' \
    | sed "s/ Defaults to the app's own \`UserDefaults\`; tests use \`SuiteMemoryNudgeStore\`\.//"
} > "$DST"
