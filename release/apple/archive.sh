#!/usr/bin/env bash
# Archive one platform of an app for the App Store. Used by archive/action.yml, and by hand from the app's folder:
#   PLATFORM=IOS SCHEME=App release/apple/archive.sh OUTDIR
# What to build is "apple" in .release.json. With the App Store Connect key (ASC_KEY_P8_BASE64, ASC_KEY_ID, ASC_ISSUER_ID) and
# APPLE_TEAM_ID it signs with Xcode's cloud-managed signing and exports OUTDIR/store/*.ipa or *.pkg. Without them it archives
# unsigned, which proves that the app builds. It never uploads.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1/store"; out=$(cd "$1" && pwd)
: "${PLATFORM:?}" "${SCHEME:?}"
cfg() { node --input-type=module -e 'const { readConfig } = await import(process.argv[1]); const v = readConfig(".", process.env.PREFIX).apple?.[process.argv[2]]; if (v) console.log(String(v))' "file://$here/../config.mjs" "$1"; }
case "$PLATFORM" in
  IOS) dest='generic/platform=iOS'; ext=ipa ;;
  MAC_OS) dest='generic/platform=macOS'; ext=pkg ;;
  TV_OS) dest='generic/platform=tvOS'; ext=ipa ;;
  VISION_OS) dest='generic/platform=visionOS'; ext=ipa ;;
  *) echo "unknown platform $PLATFORM" >&2; exit 2 ;;
esac
secrets=$(mktemp -d); trap 'rm -rf "$secrets"' EXIT; chmod 700 "$secrets"

signed=''
[ -z "${ASC_KEY_P8_BASE64:-}" ] || [ -z "${ASC_KEY_ID:-}" ] || [ -z "${ASC_ISSUER_ID:-}" ] || [ -z "${APPLE_TEAM_ID:-}" ] || signed=1
export DEVELOPMENT_TEAM="${APPLE_TEAM_ID:-}"

if [ "$(cfg suite)" = true ]; then
  export MILLER_SUITE_PATH="$(cd "$here/../../MillerSuite" && pwd)" MILLER_SUITE_REGISTRY="$secrets/miller-suite-registry.json" MILLER_SUITE_ROOT_CERT="$secrets/AppleRootCA-G3.cer"
  if [ -n "${MILLER_SUITE_REGISTRY_B64:-}" ]; then
    (umask 077; printf '%s' "$MILLER_SUITE_REGISTRY_B64" | base64 --decode > "$MILLER_SUITE_REGISTRY")
    node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$MILLER_SUITE_REGISTRY" 2>/dev/null || { echo '::error title=Suite registry::MILLER_SUITE_REGISTRY_B64 is not the registry in base64'; exit 1; }
  elif [ -n "$signed" ]; then echo '::error title=Suite registry::this repository has no secret called MILLER_SUITE_REGISTRY_B64'; exit 1
  else echo '{}' > "$MILLER_SUITE_REGISTRY"; fi
  bash "$here/../../MillerSuite/Scripts/fetch-apple-root.sh" >/dev/null
  cp "$MILLER_SUITE_PATH/Sources/MillerSuite/Resources/AppleRootCA-G3.cer" "$MILLER_SUITE_ROOT_CERT"
fi
prepare=$(cfg prepare)
case "$prepare" in *xcodegen*|*gen-suite-project*) command -v xcodegen >/dev/null || brew install --quiet xcodegen ;; esac
[ -z "$prepare" ] || bash -euo pipefail -c "$prepare"

project=$(cfg project); workspace=$(cfg workspace)
args=(); if [ -n "$workspace" ]; then args+=(-workspace "$workspace"); else args+=(-project "$project"); fi
args+=(-scheme "$SCHEME" -configuration Release -destination "$dest" -archivePath "$out/app.xcarchive" -skipPackagePluginValidation -skipMacroValidation)
[ -z "${VERSION:-}" ] || args+=(MARKETING_VERSION="$VERSION")
[ -z "${BUILD:-}" ] || args+=(CURRENT_PROJECT_VERSION="$BUILD")
if [ -z "$signed" ]; then
  echo '::notice title=Dry run::archived unsigned, because there is no App Store Connect key'
  xcodebuild archive "${args[@]}" CODE_SIGNING_ALLOWED=NO
  exit 0
fi
: "${VERSION:?}" "${BUILD:?}"
export KEY_FILE="$secrets/AuthKey_$ASC_KEY_ID.p8"
(umask 077; printf '%s' "$ASC_KEY_P8_BASE64" | base64 --decode > "$KEY_FILE")
auth=(-allowProvisioningUpdates -authenticationKeyPath "$KEY_FILE" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
xcodebuild archive "${args[@]}" DEVELOPMENT_TEAM="$APPLE_TEAM_ID" CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY='Apple Development' "${auth[@]}"
app=$(ls -d "$out"/app.xcarchive/Products/Applications/*.app)
# Resource bundles of Swift packages come out signed with the development identity and the export leaves them alone, which App Store
# Connect refuses (ITMS-90284). They hold no code, so the app's own seal covers them without a signature.
while IFS= read -r b; do
  if find "$b" -type f -exec file {} + | grep -q Mach-O; then continue; fi
  codesign --remove-signature "$b" 2>/dev/null || true
done < <(find "$app" -name '*.bundle' -type d)
cat > "$out/export.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>teamID</key><string>$APPLE_TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
  <key>destination</key><string>export</string>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath "$out/app.xcarchive" -exportPath "$out/export" -exportOptionsPlist "$out/export.plist" "${auth[@]}"
src=$(ls "$out"/export/*."$ext")

# Before anything is uploaded: every piece of code inside carries the app's own distribution signature and team, and every app and
# extension the same version and build number.
check="$secrets/check"; mkdir "$check"
if [ "$ext" = ipa ]; then unzip -q "$src" -d "$check"; root=$(ls -d "$check"/Payload/*.app)
else pkgutil --expand-full "$src" "$check/pkg"; root=$(find "$check/pkg" -name '*.app' -maxdepth 4 | head -1); fi
sig() { codesign -dvv "$1" 2>&1 | awk -F= -v k="$2" '$1 == k && !d { print $2; d = 1 }' || true; }
want=$(sig "$root" Authority); bad=0
case "$want" in 'Apple Distribution:'*) ;; *) echo "::error title=Signing::the app is signed by '$want', not for distribution"; exit 1 ;; esac
while IFS= read -r part; do
  got=$(sig "$part" Authority); case "$part" in *.bundle) [ -n "$got" ] || continue ;; esac
  if [ "$got" != "$want" ] || [ "$(sig "$part" TeamIdentifier)" != "$APPLE_TEAM_ID" ]; then echo "::error title=Signing::${part#"$root"/} is signed by '$got'"; bad=1; fi
  case "$part" in *.appex|*.app)
    plist="$part/Info.plist"; [ -f "$plist" ] || plist="$part/Contents/Info.plist"
    v=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist") b=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$plist")
    [ "$v ($b)" = "$VERSION ($BUILD)" ] || { echo "::error title=Version::${part#"$root"/} says $v ($b), not $VERSION ($BUILD)"; bad=1; } ;;
  esac
done < <(find "$root" \( -name '*.bundle' -o -name '*.framework' -o -name '*.appex' -o -name '*.systemextension' -o -name '*.xpc' -o -name '*.app' -o -name '*.dylib' \))
[ "$bad" = 0 ]
after=$(cfg check); [ -z "$after" ] || APP="$root" FILE="$src" bash -euo pipefail -c "$after"
cp "$src" "$out/store/$(basename "${root%.app}" | tr ' ' '-')-$VERSION.$ext"
echo "Signed: $SCHEME $VERSION ($BUILD) for $PLATFORM"
