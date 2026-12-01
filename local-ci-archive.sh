#!/bin/zsh
# local-ci-archive.sh   (shared)
#
# Local Mac equivalent of an App Store Connect submission pipeline.
# Works for any Xcode project in this Apps tree — auto-discovers the
# .xcodeproj, the team ID, and the relevant schemes per platform, then
# archives, exports, and uploads to App Store Connect for whichever
# platforms the project actually supports (macOS / iOS / tvOS /
# visionOS / watchOS).
#
# Usage (run from inside the project directory):
#   /path/to/this-toolkit/local-ci-archive.sh
#
# Tweak per-project via an optional .local-ci.conf file at the project
# root (next to the .xcodeproj). See the bottom of this header for the
# full set of overrides.
#
# Requirements:
#   - A RELEASE Xcode, by default /Applications/Xcode.app (see "1a. Xcode
#     selection" below: the script exports DEVELOPER_DIR itself and REFUSES
#     beta toolchains — Apple accepts a beta-SDK upload and then rejects it at
#     review submission, after it has burned one of the day's upload slots).
#   - App Store Connect API key at
#       ~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8
#     plus env vars
#       ASC_API_KEY_ID     (the suffix on the filename)
#       ASC_API_ISSUER_ID  (UUID from appstoreconnect.apple.com →
#                           Users and Access → Integrations)
#   - For projects with custom pre-archive build steps (e.g. rebuilding a
#     native xcframework), set PREBUILD_CMD in .local-ci.conf.
#
# Env-var overrides (or place these in .local-ci.conf):
#   PLATFORMS="ios tvos"          # subset; default = all auto-detected
#   PROJECT_PATH=/abs/path.xcodeproj   # if multiple .xcodeproj in CWD
#   TEAM_ID=ABCDE12345            # override auto-detection
#   MACOS_SCHEME=MyApp            # per-platform scheme override
#   IOS_SCHEME=MyApp
#   TVOS_SCHEME=MyAppTV
#   VISIONOS_SCHEME=MyApp
#   WATCHOS_SCHEME=MyAppWatch
#   SKIP_UPLOAD=1                 # build only
#   PREBUILD_CMD="./scripts/build-native.sh"   # runs before archive
#   POSTBUILD_CMD="./scripts/notarize-dev-id.sh"  # runs after every platform
#                                                  # succeeds (skipped if any failed)
#   CONFIGURATION=Release         # Debug for smoke tests
#   XCODE_APP=/Applications/Xcode.app   # which Xcode archives (.app or its
#                                       # Contents/Developer). LOCAL_CI_XCODE and an
#                                       # inherited DEVELOPER_DIR are honored too.
#                                       # Default: /Applications/Xcode.app, then
#                                       # `xcode-select -p`. Never a beta (below).
#   XCODE_ACCEPTED_BUILDS="27A9275"  # Xcode build numbers known to be release
#                                 # candidates (accepted for submission) —
#                                 # see ACCEPTED_XCODE_BUILDS in 1a below
#   ALLOW_BETA_XCODE=1            # archive with a beta toolchain anyway —
#                                 # TestFlight only; App Review refuses beta SDKs
#

set -euo pipefail

# ---------------------------------------------------------------------------
# Pretty logging — all to stderr so command substitution captures clean values.
# ---------------------------------------------------------------------------
log()  { print -P "%F{cyan}▶%f $*" >&2; }
ok()   { print -P "%F{green}✓%f $*" >&2; }
warn() { print -P "%F{yellow}⚠%f $*" >&2; }
err()  { print -P "%F{red}✗%f $*" >&2; }
die()  { err "$@"; exit 1; }

# ---------------------------------------------------------------------------
# 1. Locate the project (CWD by default)
# ---------------------------------------------------------------------------
START_DIR="$PWD"

# Xcode's macro and package-plugin trust prompts protect the ASC key from code a
# dependency adds or changes. Skipping them is opt-in from YOUR environment, and
# read before .local-ci.conf so a repo can't turn it on.
SKIP_VALIDATION="${LOCAL_CI_SKIP_PACKAGE_VALIDATION:-0}"

# Load optional .local-ci.conf — sourcing rather than parsing keeps the
# syntax familiar (`KEY=value`, comments, bash-style heredocs in hooks).
if [[ -f "$START_DIR/.local-ci.conf" ]]; then
    log "loading .local-ci.conf"
    # shellcheck disable=SC1091
    source "$START_DIR/.local-ci.conf"
fi
VALIDATION_ARGS=()
if [[ "$SKIP_VALIDATION" == "1" ]]; then
    VALIDATION_ARGS=(-skipMacroValidation -skipPackagePluginValidation)
fi

# ---------------------------------------------------------------------------
# 1a. Xcode selection — an App Store binary must NOT be built with a beta SDK
# ---------------------------------------------------------------------------
# Apple refuses a beta-SDK build at REVIEW-SUBMISSION time, NOT at upload time,
# which is exactly what makes it expensive: altool says "upload ok", the binary
# burns a slot against the daily per-app upload cap, and only the submit call
# fails — 409 BUILD_SDK_NOT_ALLOWED_FOR_APP_STORE_SUBMISSION /
# BUILD_XCODE_NOT_ALLOWED_FOR_APP_STORE_SUBMISSION on the appStoreVersion.
#
# It is an easy trap: with `xcode-select` pointing at a beta (say, for new-OS
# device work), every archive inherits the beta SDK, uploads cleanly, and then
# cannot be submitted.
#
# `DEVELOPER_DIR` overrides xcode-select for every xcodebuild/xcrun/altool this
# script spawns, WITHOUT touching the machine-wide selection the user needs for
# device builds. Order: explicit config (XCODE_APP / LOCAL_CI_XCODE / an
# inherited DEVELOPER_DIR) → release /Applications/Xcode.app → whatever
# xcode-select says (with a loud refusal if that turns out to be beta).
resolve_developer_dir() {
    local cand
    for cand in "${XCODE_APP:-}" "${LOCAL_CI_XCODE:-}" "${DEVELOPER_DIR:-}"; do
        [[ -n "$cand" ]] || continue
        # Accept either the .app or the Developer dir itself.
        [[ -d "$cand/Contents/Developer" ]] && { echo "$cand/Contents/Developer"; return; }
        [[ -d "$cand" ]] && { echo "$cand"; return; }
    done
    [[ -d "/Applications/Xcode.app/Contents/Developer" ]] && {
        echo "/Applications/Xcode.app/Contents/Developer"; return; }
    xcode-select -p 2>/dev/null
}

DEVELOPER_DIR="$(resolve_developer_dir)"
[[ -n "$DEVELOPER_DIR" && -d "$DEVELOPER_DIR" ]] \
    || die "no usable Xcode found (set XCODE_APP=/Applications/Xcode.app in .local-ci.conf)"
export DEVELOPER_DIR

XCODE_APP_PATH="${DEVELOPER_DIR%/Contents/Developer}"
XCODE_VERSION_LINE="$("$DEVELOPER_DIR/usr/bin/xcodebuild" -version 2>/dev/null | tr '\n' ' ')"
# "Xcode 26.6 Build version 17F113 " → 17F113.
XCODE_BUILD="${${XCODE_VERSION_LINE##*Build version }%% *}"
ok "xcode: ${XCODE_VERSION_LINE:-unknown} — $XCODE_APP_PATH"

# A seed is identified by its build NUMBER, not by a trailing letter.
#
# Apple numbers prerelease seeds from 5000 in the train's number block —
# 27A5252f, 16B5001e, 15A5229h — while releases and release candidates use the
# low block, and a .0 release very often carries a letter suffix: Xcode 27.0 is
# 27A266a, 16.0 was 16A242d, 15.0 was 15A240d. The old rule here was "ends in a
# lowercase letter ⇒ seed", which refuses every .0 release ever shipped,
# including Xcode 27.0 (27A266a).
#
# So: split <train><LETTER><number><suffix> and judge the number. >= 5000 is a
# seed. If it will not parse, fall back to the old letter rule — conservative,
# since the cost of a false "beta" is a warning and the cost of a miss is a
# rejected submission after the upload is spent.
#
# RELEASE CANDIDATES look exactly like seeds by number (27A9275 is >= 5000) yet
# Apple accepts them for App Store submission, and nothing on disk tells the
# two apart. So an RC is vouched for by build number: ACCEPTED_XCODE_BUILDS below
# (checked in), or XCODE_ACCEPTED_BUILDS="<build> <build>" in the environment /
# .local-ci.conf for a one-off. Add a build here once you know it is an RC.
ACCEPTED_XCODE_BUILDS=(
    27A9275     # Xcode 27.1 RC — App Review accepts it
)
is_accepted_rc_xcode() {
    local b
    for b in "${ACCEPTED_XCODE_BUILDS[@]}" ${=XCODE_ACCEPTED_BUILDS:-}; do
        [[ -n "$XCODE_BUILD" && "$XCODE_BUILD" == "$b" ]] && return 0
    done
    return 1
}

is_beta_xcode() {
    is_accepted_rc_xcode && return 1
    [[ "${XCODE_APP_PATH:l}" == *beta* ]] && return 0
    [[ "${XCODE_VERSION_LINE:l}" == *beta* ]] && return 0
    local rest="${XCODE_BUILD#*[A-Z]}"     # 27A266a → 266a ; 27A5252f → 5252f
    local num="${rest%%[a-z]*}"            # → 266        ; → 5252
    if [[ -n "$num" && "$num" == <-> ]]; then
        (( num >= 5000 )) && return 0
        return 1
    fi
    [[ "$XCODE_BUILD" == [0-9]*[a-z] ]] && return 0
    return 1
}

# Refuse a beta toolchain rather than discover it 20 minutes later at submit
# time. ALLOW_BETA_XCODE=1 opts out (TestFlight-only runs, or once the SDK has
# shipped and Apple accepts it).
if is_beta_xcode; then
    if [[ "${ALLOW_BETA_XCODE:-0}" == "1" ]]; then
        warn "ALLOW_BETA_XCODE=1: archiving with a BETA toolchain ($XCODE_BUILD) — TestFlight only, App Review will refuse it"
    else
        err "refusing to archive with a BETA Xcode: $XCODE_APP_PATH ($XCODE_BUILD)"
        err "  Apple accepts the upload and then refuses the review submission"
        err "  (BUILD_SDK_NOT_ALLOWED_FOR_APP_STORE_SUBMISSION) — after the build"
        err "  has already spent one of today's uploads for this app."
        err "  Point XCODE_APP=/Applications/Xcode.app (a release Xcode) in"
        err "  .local-ci.conf or the environment. If this build is a release candidate,"
        err "  add $XCODE_BUILD to ACCEPTED_XCODE_BUILDS (or XCODE_ACCEPTED_BUILDS=$XCODE_BUILD)."
        err "  ALLOW_BETA_XCODE=1 overrides (TestFlight only)."
        exit 1
    fi
fi

discover_xcodeproj() {
    if [[ -n "${PROJECT_PATH:-}" && -d "$PROJECT_PATH" ]]; then
        echo "$PROJECT_PATH"; return
    fi
    # First-pass: glob in CWD
    local FOUND
    FOUND=$(ls -d "$START_DIR"/*.xcodeproj 2>/dev/null | head -1 || true)
    if [[ -n "$FOUND" ]]; then echo "$FOUND"; return; fi
    # Second-pass: one level deeper (some repos nest the project)
    FOUND=$(ls -d "$START_DIR"/*/*.xcodeproj 2>/dev/null | head -1 || true)
    if [[ -n "$FOUND" ]]; then echo "$FOUND"; return; fi
    echo ""
}

XCODEPROJ=$(discover_xcodeproj)
if [[ -z "$XCODEPROJ" ]]; then
    die "no .xcodeproj found in $START_DIR (set PROJECT_PATH in .local-ci.conf if it lives elsewhere)"
fi
PROJECT_DIR="$(dirname "$XCODEPROJ")"
PROJECT_NAME="$(basename "$XCODEPROJ" .xcodeproj)"
ok "project: $XCODEPROJ"

# Output root MUST live outside any iCloud-synced path. iCloud's
# FileProvider locks `com.apple.FinderInfo` and
# `com.apple.fileprovider.fpfs#P` xattrs on directories under
# iCloud-synced roots (~/Documents on most setups), making them
# unremovable even by root — and codesign rejects bundles that carry
# them with "resource fork, Finder information, or similar detritus
# not allowed". Routing the archive, DerivedData, exports, and logs
# under ~/Library sidesteps the trap entirely.
BUILD_DIR="$HOME/Library/Developer/Xcode/local-ci/$PROJECT_NAME"
DERIVED_DATA_DIR="$BUILD_DIR/DerivedData"
LOGS_DIR="$BUILD_DIR/logs"
mkdir -p "$BUILD_DIR" "$DERIVED_DATA_DIR" "$LOGS_DIR"

# Convenience symlink so `<project>/build/local-ci` still resolves
# to the real output dir for muscle-memory `cd` / log tailing.
PROJECT_BUILD_LINK="$PROJECT_DIR/build/local-ci"
mkdir -p "$(dirname "$PROJECT_BUILD_LINK")"
if [[ -L "$PROJECT_BUILD_LINK" ]]; then
    rm -f "$PROJECT_BUILD_LINK"
elif [[ -e "$PROJECT_BUILD_LINK" ]]; then
    # Don't clobber an existing real directory — back it up once.
    mv "$PROJECT_BUILD_LINK" "$PROJECT_BUILD_LINK.bak.$$" 2>/dev/null || true
fi
ln -s "$BUILD_DIR" "$PROJECT_BUILD_LINK" 2>/dev/null || true

# ---------------------------------------------------------------------------
# 2. Resolve team ID (auto-detect from build settings unless overridden)
# ---------------------------------------------------------------------------
discover_team_id() {
    if [[ -n "${TEAM_ID:-}" ]]; then echo "$TEAM_ID"; return; fi
    # Match EXACT `DEVELOPMENT_TEAM = ...` line — not the various
    # DEVELOPMENT_TEAM_* family (DEVELOPMENT_TEAM_AGREED_TO_AUTOFILL,
    # DEVELOPMENT_TEAM_HAS_AGREED, etc.) which all start with the same
    # prefix. Anchor with optional leading whitespace + literal
    # ` = `, then capture the value.
    xcodebuild -project "$XCODEPROJ" -showBuildSettings 2>/dev/null \
        | awk -F' = ' '/^[[:space:]]+DEVELOPMENT_TEAM = / {print $2; exit}' \
        | xargs
}
TEAM_ID="$(discover_team_id)"
if [[ -z "$TEAM_ID" ]]; then
    die "could not detect DEVELOPMENT_TEAM — set TEAM_ID in .local-ci.conf"
fi
ok "team:    $TEAM_ID"

CONFIGURATION="${CONFIGURATION:-Release}"
ok "config:  $CONFIGURATION"

# ---------------------------------------------------------------------------
# 3. Resolve App Store Connect API key (only if we're going to upload)
# ---------------------------------------------------------------------------
SKIP_UPLOAD="${SKIP_UPLOAD:-0}"

if [[ "$SKIP_UPLOAD" != "1" ]]; then
    if [[ -z "${ASC_API_KEY_PATH:-}" ]]; then
        for DIR in "$HOME/.appstoreconnect/private_keys" "$HOME/private_keys"; do
            CAND=$(ls "$DIR"/AuthKey_*.p8 2>/dev/null | head -1 || true)
            [[ -n "$CAND" ]] && ASC_API_KEY_PATH="$CAND" && break
        done
    fi
    if [[ -z "${ASC_API_KEY_PATH:-}" ]]; then
        die "no App Store Connect API key found — drop a .p8 at ~/.appstoreconnect/private_keys/ or set SKIP_UPLOAD=1"
    fi
    if [[ -z "${ASC_API_KEY_ID:-}" ]]; then
        FN="$(basename "$ASC_API_KEY_PATH")"
        ASC_API_KEY_ID="${FN#AuthKey_}"; ASC_API_KEY_ID="${ASC_API_KEY_ID%.p8}"
    fi
    if [[ -z "${ASC_API_ISSUER_ID:-}" ]]; then
        die "ASC_API_ISSUER_ID env var is required (find at appstoreconnect.apple.com → Users and Access → Integrations)"
    fi
    export ASC_API_KEY_ID ASC_API_ISSUER_ID
    ok "api key: $ASC_API_KEY_PATH  id=$ASC_API_KEY_ID  issuer=${ASC_API_ISSUER_ID:0:8}…"
fi

# ---------------------------------------------------------------------------
# 4. Discover schemes per platform
# ---------------------------------------------------------------------------
SCHEME_LIST=$(xcodebuild -project "$XCODEPROJ" -list -json 2>/dev/null \
    | python3 -I -c 'import sys, json; d=json.load(sys.stdin); print("\n".join(d["project"]["schemes"]))' \
    || true)

if [[ -z "$SCHEME_LIST" ]]; then
    die "could not enumerate schemes for $XCODEPROJ"
fi

# Per-platform: try a user override, then fall back to a heuristic on
# scheme name, then to the first scheme that builds for that platform.
scheme_supports_platform() {
    # Returns 0 if the named scheme's SUPPORTED_PLATFORMS contains the
    # given platform key (e.g. "macosx" / "iphoneos" / "appletvos" /
    # "xros" / "watchos"). Stderr-only; exit code is the answer.
    local SCHEME="$1" PLATFORM_KEY="$2"
    xcodebuild -project "$XCODEPROJ" -scheme "$SCHEME" -showBuildSettings 2>/dev/null \
        | awk -F' = ' '/SUPPORTED_PLATFORMS/ {print $2}' \
        | head -1 \
        | grep -qw "$PLATFORM_KEY"
}

pick_scheme_for_platform() {
    local PLATFORM="$1" PLATFORM_KEY="$2" OVERRIDE_VAR="$3"
    # 1. Explicit override
    local OVERRIDE="${(P)OVERRIDE_VAR:-}"   # zsh indirect expansion
    if [[ -n "$OVERRIDE" ]]; then
        if print -l "${(f)SCHEME_LIST}" | grep -qw "$OVERRIDE"; then
            echo "$OVERRIDE"; return
        else
            warn "$OVERRIDE_VAR='$OVERRIDE' but no scheme named that exists — falling back to auto-detect"
        fi
    fi
    # 2. Heuristic: scheme matching project name (most common case)
    if print -l "${(f)SCHEME_LIST}" | grep -qw "$PROJECT_NAME"; then
        if scheme_supports_platform "$PROJECT_NAME" "$PLATFORM_KEY"; then
            echo "$PROJECT_NAME"; return
        fi
    fi
    # 3. First scheme whose SUPPORTED_PLATFORMS includes this platform
    while IFS= read -r S; do
        [[ -z "$S" ]] && continue
        if scheme_supports_platform "$S" "$PLATFORM_KEY"; then
            echo "$S"; return
        fi
    done <<< "$SCHEME_LIST"
    echo ""
}

# (key, name in xcodebuild destination, key in SUPPORTED_PLATFORMS,
#  altool --type value, env-var override name)
typeset -A PLATFORM_SCHEME PLATFORM_DEST PLATFORM_TYPE
declare -a CANDIDATE_PLATFORMS=(macos ios tvos visionos watchos)

PLATFORM_DEST[macos]="platform=macOS"
PLATFORM_DEST[ios]="generic/platform=iOS"
PLATFORM_DEST[tvos]="generic/platform=tvOS"
PLATFORM_DEST[visionos]="generic/platform=visionOS"
PLATFORM_DEST[watchos]="generic/platform=watchOS"
# Mac Catalyst: an iOS app target built for macOS. It uploads to App Store
# Connect as a macOS (.pkg) build. NOT in CANDIDATE_PLATFORMS, so it is never
# auto-detected — a project opts in explicitly with PLATFORMS="ios maccatalyst".
PLATFORM_DEST[maccatalyst]="generic/platform=macOS,variant=Mac Catalyst"

PLATFORM_TYPE[macos]="macos"
PLATFORM_TYPE[ios]="ios"
PLATFORM_TYPE[tvos]="tvos"
PLATFORM_TYPE[visionos]="visionos"
PLATFORM_TYPE[watchos]="watchos"
PLATFORM_TYPE[maccatalyst]="macos"

typeset -A PLATFORM_SDK_KEY
PLATFORM_SDK_KEY[macos]="macosx"
PLATFORM_SDK_KEY[ios]="iphoneos"
PLATFORM_SDK_KEY[tvos]="appletvos"
PLATFORM_SDK_KEY[visionos]="xros"
PLATFORM_SDK_KEY[watchos]="watchos"
PLATFORM_SDK_KEY[maccatalyst]="iphoneos"   # Catalyst builds from the iOS scheme

typeset -A PLATFORM_OVERRIDE_VAR
PLATFORM_OVERRIDE_VAR[macos]="MACOS_SCHEME"
PLATFORM_OVERRIDE_VAR[ios]="IOS_SCHEME"
PLATFORM_OVERRIDE_VAR[tvos]="TVOS_SCHEME"
PLATFORM_OVERRIDE_VAR[visionos]="VISIONOS_SCHEME"
PLATFORM_OVERRIDE_VAR[watchos]="WATCHOS_SCHEME"
PLATFORM_OVERRIDE_VAR[maccatalyst]="MACCATALYST_SCHEME"

# Allow PLATFORMS override (env or config); default = all detected
if [[ -z "${PLATFORMS:-}" ]]; then
    PLATFORMS=""
    for P in "${CANDIDATE_PLATFORMS[@]}"; do
        S=$(pick_scheme_for_platform "$P" "${PLATFORM_SDK_KEY[$P]}" "${PLATFORM_OVERRIDE_VAR[$P]}")
        if [[ -n "$S" ]]; then
            PLATFORM_SCHEME[$P]="$S"
            PLATFORMS="$PLATFORMS $P"
        fi
    done
    PLATFORMS="${PLATFORMS# }"
else
    # PLATFORMS was provided — still need schemes for each. Drop any
    # platform that has no resolvable scheme so the map access in the
    # main pipeline below doesn't trip "parameter not set".
    FILTERED=""
    for P in ${=PLATFORMS}; do
        S=$(pick_scheme_for_platform "$P" "${PLATFORM_SDK_KEY[$P]}" "${PLATFORM_OVERRIDE_VAR[$P]}")
        if [[ -n "$S" ]]; then
            PLATFORM_SCHEME[$P]="$S"
            FILTERED="$FILTERED $P"
        else
            warn "no scheme supports $P — dropping from build list"
        fi
    done
    PLATFORMS="${FILTERED# }"
fi

if [[ -z "$PLATFORMS" ]]; then
    die "no buildable platforms detected — check $XCODEPROJ schemes"
fi

ok "platforms:"
for P in ${=PLATFORMS}; do
    ok "  $P → scheme=${PLATFORM_SCHEME[$P]}"
done

# ---------------------------------------------------------------------------
# 5. Sync App Store provisioning profiles via ASC REST API (headless).
#    Generates a short-lived JWT from the existing .p8 key, fetches all
#    active App Store profiles for the team, and installs them into
#    ~/Library/MobileDevice/Provisioning Profiles/ so xcodebuild can find
#    them during archive/export without needing an interactive Xcode session.
# ---------------------------------------------------------------------------
sync_store_profiles() {
    # Mirror App Store provisioning profiles from Xcode's internal UserData
    # cache → ~/Library/MobileDevice/Provisioning Profiles/ so that
    # xcodebuild -exportArchive can find them without an interactive Xcode
    # account session.
    #
    # Xcode keeps its own authoritative copy in UserData (downloaded when you
    # open a project with automatic signing or run Download Manual Profiles).
    # The export step looks in MobileDevice/Provisioning Profiles first; if
    # those are missing or stale xcodebuild falls back to the "No Accounts"
    # / cert-mismatch error.  Syncing them here is completely headless.
    #
    # Profiles expire annually and are auto-refreshed by Xcode whenever you
    # build or open the project in the IDE, so this stays current as long as
    # you develop normally.

    local XCODE_CACHE="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
    local DEST="$HOME/Library/MobileDevice/Provisioning Profiles"
    [[ -d "$XCODE_CACHE" ]] || return 0
    mkdir -p "$DEST"

    log "syncing App Store provisioning profiles from Xcode cache…"

    local COUNT
    COUNT=$(python3 -I - << 'PYEOF'
import os, subprocess, shutil, sys

src = os.path.expanduser("~/Library/Developer/Xcode/UserData/Provisioning Profiles")
dst = os.path.expanduser("~/Library/MobileDevice/Provisioning Profiles")
os.makedirs(dst, exist_ok=True)
count = 0

for fname in os.listdir(src):
    if not fname.endswith((".mobileprovision", ".provisionprofile")):
        continue
    fpath = os.path.join(src, fname)
    r = subprocess.run(["security", "cms", "-D", "-i", fpath], capture_output=True)
    if r.returncode != 0:
        continue
    plist = r.stdout
    name = subprocess.run(["plutil", "-extract", "Name", "raw", "-"],
                          input=plist, capture_output=True).stdout.decode().strip()
    # Only sync App Store distribution profiles (not dev/ad-hoc)
    if "Store" not in name:
        continue
    uuid = subprocess.run(["plutil", "-extract", "UUID", "raw", "-"],
                          input=plist, capture_output=True).stdout.decode().strip()
    ext  = fname.rsplit(".", 1)[-1]
    shutil.copy2(fpath, os.path.join(dst, f"{uuid}.{ext}"))
    count += 1

print(count)
PYEOF
    )

    if [[ "$COUNT" -gt 0 ]]; then
        ok "synced $COUNT App Store profiles from Xcode cache → $DEST"
    else
        warn "no App Store profiles found in Xcode cache — run 'Download Manual Profiles' in Xcode → Settings → Accounts if export fails"
    fi
}

[[ "$SKIP_UPLOAD" != "1" ]] && sync_store_profiles

# ---------------------------------------------------------------------------
# 6. Optional prebuild hook (e.g. a native xcframework rebuild)
# ---------------------------------------------------------------------------
if [[ -n "${PREBUILD_CMD:-}" ]]; then
    log "prebuild: $PREBUILD_CMD"
    pushd "$PROJECT_DIR" >/dev/null
    if ! eval "$PREBUILD_CMD"; then
        popd >/dev/null
        die "prebuild step failed"
    fi
    popd >/dev/null
    ok "prebuild done"
fi

# ---------------------------------------------------------------------------
# 6. Build pipeline helpers
# ---------------------------------------------------------------------------
# Find a cached *App Store* (distribution — no ProvisionedDevices) provisioning
# profile whose application-identifier matches "<team>.<bundleid>". Prints the
# profile Name on success. Lets us export with manual signing when the ASC API
# key lacks cloud-signing permission (a common screenshots/metadata-scoped key).
# Takes the export platform as $2 so a macOS export never picks up an iOS
# profile (and vice versa): iOS-family profiles are .mobileprovision and key
# their entitlements on "application-identifier"; macOS profiles are
# .provisionprofile and use "com.apple.application-identifier".
find_appstore_profile() {
    local BUNDLE_ID="$1" PLATFORM="${2:-ios}"
    local DIR="$HOME/Library/MobileDevice/Provisioning Profiles"
    [[ -d "$DIR" ]] || return 1
    # NOTE: WANTED must be declared ONCE here, not inside the loop — zsh's
    # `local VAR` on an already-local VAR *prints* "VAR=value" to stdout,
    # which pollutes the captured profile name on multi-profile machines.
    local p plist name appid devices WANTED
    local -a CANDIDATES
    if [[ "$PLATFORM" == "macos" ]]; then
        CANDIDATES=("$DIR"/*.provisionprofile)
    else
        CANDIDATES=("$DIR"/*.mobileprovision)
    fi
    for p in "${CANDIDATES[@]}"; do
        [[ -f "$p" ]] || continue
        plist=$(security cms -D -i "$p" 2>/dev/null) || continue
        # App Store profiles have no ProvisionedDevices key.
        if print -r -- "$plist" | plutil -extract ProvisionedDevices raw - >/dev/null 2>&1; then
            continue
        fi
        # Developer ID profiles ALSO have no ProvisionedDevices — they carry
        # ProvisionsAllDevices=true instead. They are not App Store profiles
        # (export fails: 'is not a "Mac App Store" profile'), so skip them;
        # a cached Developer ID profile would otherwise shadow the
        # automatic-signing fallback.
        if [[ "$(print -r -- "$plist" | plutil -extract ProvisionsAllDevices raw - 2>/dev/null)" == "true" ]]; then
            continue
        fi
        # Skip Xcode-managed profiles — they can't be used with manual signing
        # ("requires a manually managed profile"); let those fall back to automatic.
        if [[ "$(print -r -- "$plist" | plutil -extract IsXcodeManaged raw - 2>/dev/null)" == "true" ]]; then
            continue
        fi
        # The profile's Platform array must match the export platform too:
        # iOS and tvOS App Store profiles are BOTH .mobileprovision files
        # with identical application-identifiers, so a tvOS export must
        # never pick up the iOS profile (and vice versa).
        if [[ "$PLATFORM" != "macos" ]]; then
            case "$PLATFORM" in
                tvos)     WANTED='tvOS' ;;
                watchos)  WANTED='watchOS' ;;
                visionos) WANTED='visionOS|xrOS' ;;
                *)        WANTED='iOS' ;;
            esac
            # NOTE: json output needs an explicit `-o -` — unlike `raw`,
            # plutil's json format does NOT default to stdout and instead
            # writes a literal file named "-", silently failing the grep.
            if ! print -r -- "$plist" | plutil -extract Platform json -o - - 2>/dev/null | grep -qE "\"(${WANTED})\""; then
                continue
            fi
        fi
        appid=$(print -r -- "$plist" | plutil -extract Entitlements.application-identifier raw - 2>/dev/null)
        [[ -n "$appid" ]] || appid=$(print -r -- "$plist" | plutil -extract 'Entitlements.com\.apple\.application-identifier' raw - 2>/dev/null)
        if [[ "$appid" == "$TEAM_ID.$BUNDLE_ID" ]]; then
            print -r -- "$plist" | plutil -extract Name raw - 2>/dev/null
            return 0
        fi
    done
    return 1
}

# True when the ONLY App Store profile installed for this bundle is one Xcode
# manages for itself. Same walk as find_appstore_profile, inverted: it is the
# difference between "nothing is installed" and "something is installed that
# manual signing is not allowed to use", and those want different fixes.
has_xcode_managed_profile() {
    local BUNDLE_ID="$1" PLATFORM="${2:-ios}"
    local DIR="$HOME/Library/MobileDevice/Provisioning Profiles"
    [[ -d "$DIR" ]] || return 1
    local p plist appid
    local -a CANDIDATES
    if [[ "$PLATFORM" == "macos" ]]; then
        CANDIDATES=("$DIR"/*.provisionprofile)
    else
        CANDIDATES=("$DIR"/*.mobileprovision)
    fi
    for p in "${CANDIDATES[@]}"; do
        [[ -f "$p" ]] || continue
        plist=$(security cms -D -i "$p" 2>/dev/null) || continue
        [[ "$(print -r -- "$plist" | plutil -extract IsXcodeManaged raw - 2>/dev/null)" == "true" ]] || continue
        appid=$(print -r -- "$plist" | plutil -extract Entitlements.application-identifier raw - 2>/dev/null)
        [[ -n "$appid" ]] || appid=$(print -r -- "$plist" | plutil -extract 'Entitlements.com\.apple\.application-identifier' raw - 2>/dev/null)
        [[ "$appid" == "$TEAM_ID.$BUNDLE_ID" ]] && return 0
    done
    return 1
}

# make_export_options <dest.plist> [<bundleid> <profile-name>]
# When profile dict entries are supplied (pre-rendered <key>/<string> XML
# lines mapping EVERY bundle in the archive — main app, appexes, watch app),
# emit MANUAL signing with the Apple Distribution cert; otherwise fall back
# to automatic (cloud) signing. Manual signing does NOT auto-resolve bundles
# missing from the dict — an unmapped appex fails with "requires a
# provisioning profile" — so the caller must map all of them or none.
make_export_options() {
    local DEST_FILE="$1" PROFILE_ENTRIES="${2:-}"
    local SIGNING_BLOCK INSTALLER_CERT_BLOCK=""
    # Native macOS App Store exports wrap the app in an installer .pkg; with
    # manual signing xcodebuild must be told the installer identity explicitly
    # or it auto-picks one and then (wrongly) validates it against the app
    # provisioning profile ("Provisioning profile ... doesn't include signing
    # certificate '3rd Party Mac Developer Installer'").
    # $PLATFORM comes from the calling export_one (zsh dynamic scoping).
    if [[ "${PLATFORM:-}" == "macos" || "${PLATFORM:-}" == "maccatalyst" ]]; then
        INSTALLER_CERT_BLOCK="
    <key>installerSigningCertificate</key>
    <string>3rd Party Mac Developer Installer</string>"
    fi
    if [[ -n "$PROFILE_ENTRIES" ]]; then
        SIGNING_BLOCK="    <key>signingStyle</key>
    <string>manual</string>
    <key>signingCertificate</key>
    <string>Apple Distribution</string>$INSTALLER_CERT_BLOCK
    <key>provisioningProfiles</key>
    <dict>
$PROFILE_ENTRIES    </dict>"
    else
        SIGNING_BLOCK="    <key>signingStyle</key>
    <string>automatic</string>"
    fi
    cat > "$DEST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key>
    <string>app-store-connect</string>
    <key>teamID</key>
    <string>$TEAM_ID</string>
    <key>destination</key>
    <string>export</string>
$SIGNING_BLOCK
    <key>uploadSymbols</key>
    <true/>
    <key>compileBitcode</key>
    <false/>
</dict>
</plist>
EOF
}

archive_one() {
    local PLATFORM="$1"
    local SCHEME="${PLATFORM_SCHEME[$PLATFORM]}"
    local DEST="${PLATFORM_DEST[$PLATFORM]}"
    local ARCHIVE_PATH="$BUILD_DIR/$PLATFORM.xcarchive"
    local LOG="$LOGS_DIR/$PLATFORM-archive.log"

    log "archive $PLATFORM  (scheme=$SCHEME  destination=$DEST)"
    rm -rf "$ARCHIVE_PATH"

    # When we have an ASC API key, pass it to xcodebuild so -allowProvisioningUpdates
    # can CREATE missing distribution profiles headlessly (no signed-in Xcode account
    # needed). This is what lets a first-ever Mac Catalyst archive mint its profiles;
    # for platforms whose profiles already exist it's a harmless no-op.
    local -a AUTH_ARGS=()
    if [[ -n "${ASC_API_KEY_PATH:-}" && -n "${ASC_API_KEY_ID:-}" && -n "${ASC_API_ISSUER_ID:-}" ]]; then
        AUTH_ARGS=(-authenticationKeyPath "$ASC_API_KEY_PATH"
                   -authenticationKeyID "$ASC_API_KEY_ID"
                   -authenticationKeyIssuerID "$ASC_API_ISSUER_ID")
    fi

    # Xcode 16+ fails a headless archive on Swift macros or package plugins
    # nobody approved in the IDE. If you trust every package this app resolves,
    # export LOCAL_CI_SKIP_PACKAGE_VALIDATION=1 (see VALIDATION_ARGS above).
    if xcodebuild \
        -project "$XCODEPROJ" \
        -scheme "$SCHEME" \
        -destination "$DEST" \
        -configuration "$CONFIGURATION" \
        -archivePath "$ARCHIVE_PATH" \
        -derivedDataPath "$DERIVED_DATA_DIR" \
        -allowProvisioningUpdates \
        "${AUTH_ARGS[@]}" \
        "${VALIDATION_ARGS[@]}" \
        archive >"$LOG" 2>&1
    then
        ok "$PLATFORM archive ok  ($ARCHIVE_PATH)"
        echo "$ARCHIVE_PATH"
    else
        err "$PLATFORM archive failed — see $LOG"
        tail -30 "$LOG" >&2
        return 1
    fi
}

export_one() {
    local PLATFORM="$1" ARCHIVE_PATH="$2"
    local EXPORT_DIR="$BUILD_DIR/$PLATFORM-export"
    local OPTS_PLIST="$BUILD_DIR/$PLATFORM-ExportOptions.plist"
    local LOG="$LOGS_DIR/$PLATFORM-export.log"

    log "export $PLATFORM"
    rm -rf "$EXPORT_DIR"
    # Resolve the app's bundle id from the archive and look up a cached App Store
    # profile so we can sign manually (cloud signing needs a privileged API key).
    local APP_PLIST BUNDLE_ID
    # iOS-family apps keep Info.plist at <app>.app/Info.plist; macOS apps at
    # <app>.app/Contents/Info.plist — match both.
    APP_PLIST=$(find "$ARCHIVE_PATH/Products" -maxdepth 4 -name "Info.plist" \( -path "*.app/Info.plist" -o -path "*.app/Contents/Info.plist" \) | head -1)
    BUNDLE_ID=$(plutil -extract CFBundleIdentifier raw "$APP_PLIST" 2>/dev/null || true)
    # Manual signing must map EVERY bundle in the archive (main app, app
    # extensions, watch app) — exportArchive does not auto-resolve bundles
    # missing from the provisioningProfiles dict and fails with "requires a
    # provisioning profile [with the X feature]". Collect them all; if any
    # lacks a cached profile, fall back to automatic (cloud) signing.
    # FORCE_AUTOMATIC_SIGNING=1 (per-app .local-ci.conf) skips the lookup.
    local PROFILE_ENTRIES="" MISSING=0 APP_DIR PLIST_FILE BID PROF
    if [[ -n "$BUNDLE_ID" && "${FORCE_AUTOMATIC_SIGNING:-0}" != "1" ]]; then
        APP_DIR="${APP_PLIST%/Info.plist}"
        local -a ALL_PLISTS
        ALL_PLISTS=("$APP_PLIST")
        while IFS= read -r PLIST_FILE; do
            ALL_PLISTS+=("$PLIST_FILE")
        done < <(find "$APP_DIR" \( -path "*/PlugIns/*" -o -path "*/Watch/*" -o -path "*/Extensions/*" \) \( -path "*.appex/Info.plist" -o -path "*.app/Info.plist" -o -path "*.appex/Contents/Info.plist" -o -path "*.app/Contents/Info.plist" \) 2>/dev/null)
        for PLIST_FILE in "${ALL_PLISTS[@]}"; do
            BID=$(plutil -extract CFBundleIdentifier raw "$PLIST_FILE" 2>/dev/null) || continue
            PROF=$(find_appstore_profile "$BID" "$PLATFORM" || true)
            if [[ -n "$PROF" ]]; then
                log "manual signing: $BID → profile '$PROF'"
                PROFILE_ENTRIES+="        <key>$BID</key>
        <string>$PROF</string>
"
            else
                # Say WHY, because the usual cause looks like the opposite in
                # Xcode: automatic signing creates an Xcode-MANAGED profile
                # ("Mac Team Store Provisioning Profile: <bundle>"), which is
                # installed and valid and still unusable here — manual signing
                # refuses it ("requires a manually managed profile"), so
                # find_appstore_profile skips it on purpose. The fix is a
                # MANUAL App Store profile for that bundle id on the portal,
                # not another Xcode build.
                if has_xcode_managed_profile "$BID" "$PLATFORM"; then
                    warn "no MANUAL App Store profile for $BID (an Xcode-managed one exists; manual signing cannot use it)"
                    warn "  create one: Certificates, Identifiers & Profiles → Profiles → + → App Store → $BID"
                else
                    warn "no cached App Store profile for $BID"
                fi
                MISSING=1
            fi
        done
        if [[ $MISSING == 1 ]]; then
            warn "missing profiles for some bundles — falling back to automatic (cloud) signing"
            PROFILE_ENTRIES=""
        fi
    elif [[ "${FORCE_AUTOMATIC_SIGNING:-0}" == "1" ]]; then
        log "FORCE_AUTOMATIC_SIGNING=1 — automatic (cloud) signing"
    fi
    make_export_options "$OPTS_PLIST" "$PROFILE_ENTRIES"
    # Pass the App Store Connect API key to -exportArchive so
    # -allowProvisioningUpdates can fetch/create the *distribution* profile
    # headlessly. Without it, exportArchive falls back to a (non-existent)
    # signed-in Xcode account and dies with "No Accounts" / "No profiles".
    local AUTH_ARGS
    AUTH_ARGS=()
    if [[ -n "${ASC_API_KEY_PATH:-}" ]]; then
        AUTH_ARGS=(
            -authenticationKeyPath "$ASC_API_KEY_PATH"
            -authenticationKeyID "$ASC_API_KEY_ID"
            -authenticationKeyIssuerID "$ASC_API_ISSUER_ID"
        )
    fi
    # Xcode now refuses -derivedDataPath without -scheme / -testProductsPath
    # / -xctestrun. -exportArchive doesn't take -scheme, so just drop the
    # derived-data hint — export doesn't actually need it, the archive's
    # already self-contained.
    if xcodebuild \
        -exportArchive \
        -archivePath "$ARCHIVE_PATH" \
        -exportOptionsPlist "$OPTS_PLIST" \
        -exportPath "$EXPORT_DIR" \
        "${AUTH_ARGS[@]}" \
        -allowProvisioningUpdates >"$LOG" 2>&1
    then
        local PRODUCT
        PRODUCT=$(find "$EXPORT_DIR" -maxdepth 2 \( -name "*.ipa" -o -name "*.pkg" \) | head -1)
        if [[ -z "$PRODUCT" ]]; then
            err "$PLATFORM export ran but no .ipa/.pkg was produced — see $LOG"
            tail -20 "$LOG" >&2
            return 1
        fi
        ok "$PLATFORM export ok  ($PRODUCT)"
        echo "$PRODUCT"
    else
        err "$PLATFORM export failed — see $LOG"
        tail -40 "$LOG" >&2
        return 1
    fi
}

upload_one() {
    local PLATFORM="$1" PRODUCT="$2"
    local TYPE="${PLATFORM_TYPE[$PLATFORM]}"
    local LOG="$LOGS_DIR/$PLATFORM-upload.log"

    log "upload $PLATFORM  ($(basename "$PRODUCT") → App Store Connect)"
    if xcrun altool --upload-app \
        -f "$PRODUCT" \
        --type "$TYPE" \
        --apiKey "$ASC_API_KEY_ID" \
        --apiIssuer "$ASC_API_ISSUER_ID" >"$LOG" 2>&1
    then
        ok "$PLATFORM upload ok"
    else
        err "$PLATFORM upload failed — see $LOG"
        tail -30 "$LOG" >&2
        return 1
    fi
}

# ---------------------------------------------------------------------------
# 7. Run the pipeline
# ---------------------------------------------------------------------------
print -P "\n%F{magenta}%B=== local-ci-archive: $PROJECT_NAME ===%b" >&2

FAILED=()
for PLATFORM in ${=PLATFORMS}; do
    print -P "\n%F{magenta}%B--- $PLATFORM ---%b" >&2
    if ! ARCHIVE=$(archive_one "$PLATFORM"); then
        FAILED+=("$PLATFORM (archive)")
        continue
    fi
    if ! PRODUCT=$(export_one "$PLATFORM" "$ARCHIVE"); then
        FAILED+=("$PLATFORM (export)")
        continue
    fi
    if [[ "$SKIP_UPLOAD" != "1" ]]; then
        if ! upload_one "$PLATFORM" "$PRODUCT"; then
            FAILED+=("$PLATFORM (upload)")
            continue
        fi
    else
        ok "$PLATFORM build done — SKIP_UPLOAD=1, not uploading"
    fi
done

print -P "\n%F{magenta}%B=== summary ===%b" >&2
if [[ ${#FAILED[@]} -eq 0 ]]; then
    ok "all platforms succeeded"
    print "Outputs: $BUILD_DIR"

    # Optional postbuild hook — only runs when the primary pipeline succeeded
    # end-to-end. Use cases: Developer ID notarize/publish, dSYM upload to
    # a crash service, slack ping, etc. Inherits the resolved env
    # (TEAM_ID / ASC_API_*).
    if [[ -n "${POSTBUILD_CMD:-}" ]]; then
        print -P "\n%F{magenta}%B--- postbuild ---%b" >&2
        log "postbuild: $POSTBUILD_CMD"
        pushd "$PROJECT_DIR" >/dev/null
        if ! TEAM_ID="$TEAM_ID" \
             ASC_API_KEY_PATH="${ASC_API_KEY_PATH:-}" \
             ASC_API_KEY_ID="${ASC_API_KEY_ID:-}" \
             ASC_API_ISSUER_ID="${ASC_API_ISSUER_ID:-}" \
             eval "$POSTBUILD_CMD"; then
            popd >/dev/null
            err "postbuild failed"
            exit 1
        fi
        popd >/dev/null
        ok "postbuild done"
    fi

    # Optional screenshot refresh — opt-in via WITH_SCREENSHOTS=1. Runs the
    # shared pipeline in review mode (capture + frame, NO upload) so you can
    # eyeball App-Store-ready images after a successful archive; upload stays
    # an explicit, separate step. Non-fatal: a failure here never fails CI.
    if [[ "${WITH_SCREENSHOTS:-0}" == "1" && -f "$PROJECT_DIR/.local-screenshots.conf" ]]; then
        print -P "\n%F{magenta}%B--- screenshots (review) ---%b" >&2
        pushd "$PROJECT_DIR" >/dev/null
        if "${0:A:h}/update-screenshots.sh" --no-upload; then
            ok "screenshots rendered (review mode — no upload)"
        else
            warn "screenshot refresh failed (non-fatal); see output above"
        fi
        popd >/dev/null
    fi

    exit 0
else
    err "failures: ${FAILED[*]}"
    print "See per-step logs in $LOGS_DIR"
    warn "skipping POSTBUILD_CMD because primary pipeline had failures"
    exit 1
fi
