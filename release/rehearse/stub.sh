#!/usr/bin/env bash
# Stands in for every tool that can reach the outside. It writes down what it was asked and pretends it worked.
# The rehearsal links this one file under each tool's name, first on PATH.
name=$(basename "$0")
# The real tool, but with the stand-ins still first on PATH, so a script it runs can't reach past them.
real() { local bin; bin=$(PATH="$REHEARSE_REAL_PATH" command -v "$name") || exit 127; PATH="$REHEARSE_STUBS:$REHEARSE_REAL_PATH" exec "$bin" "$@"; }
log() { REHEARSE_TOOL="$1" python3 -I -c '
import json,os,sys
with open(os.environ["REHEARSE_LOG"],"a") as f: f.write(json.dumps([os.environ["REHEARSE_TOOL"]]+sys.argv[1:])+"\n")' "${@:2}"; }
export PATH="$REHEARSE_REAL_PATH"
case "$name" in
  sudo) while [[ "${1:-}" == -* ]]; do shift; done; PATH="$REHEARSE_STUBS:$REHEARSE_REAL_PATH"; exec "$@" ;;
  git)
    verb=''; for a in "$@"; do case "$a" in -C|-c) skip=1 ;; -*) ;; *) if [ -n "${skip:-}" ]; then skip=''; else verb=$a; break; fi ;; esac; done
    case "$verb" in
      push) log git "$@"; exit 0 ;;
      fetch|pull|ls-remote|remote) exit 0 ;;
      clone) log git "$@"; dir="${*: -1}"; mkdir -p "$dir"; [ -z "${REHEARSE_CLONE:-}" ] || cp -a "$REHEARSE_CLONE/." "$dir/"
        git -C "$dir" init -q -b main; git -C "$dir" add -A; git -C "$dir" -c user.name=x -c user.email=x@x commit -q --allow-empty -m x; exit 0 ;;
      *) real "$@" ;;
    esac ;;
  node|python|python3)
    # A script that talks to a store is an outside call; every other script really runs.
    line="$name $*"
    if [[ "$line" =~ $REHEARSE_SCRIPTS && "$line" != *store-text.mjs* && "$line" != *store-pictures.mjs* ]]; then log "$@"; exit 0; fi
    real "$@" ;;
  gh)
    log gh "$@"
    case "$1 ${2:-}" in
      "release view") exit "${REHEARSE_RELEASE_EXISTS:-1}" ;;
      "release list") printf '%s\n' "${REHEARSE_RELEASES:-}" ;;
      api*) printf '%s\n' "${REHEARSE_GH_API:-}" ;;
    esac; exit 0 ;;
  curl|wget)
    log "$name" "$@"
    # Give a download something to write to.
    out=''; prev=''; for a in "$@"; do case "$prev" in -o|--output|-O) out=$a ;; esac; case "$a" in -fsSLo|-sSLo|-Lo|-fLo) prev=-o ;; *) prev=$a ;; esac; done
    [ -z "$out" ] || { mkdir -p "$(dirname "$out")"; echo stub > "$out"; }
    exit 0 ;;
  sleep) exit 0 ;;
  *) log "$name" "$@"; exit 0 ;;
esac
