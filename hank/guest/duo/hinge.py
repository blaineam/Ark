#!/usr/bin/env python3
"""Move the hinge of an iPhone Duo simulator with the simulator helper that ships inside the Claude desktop app.

Environment: HANK_UDID (the simulator), HANK_POSE (`closed`, `open`, or a hinge angle in degrees 0-180).
Optional: HANK_HINGE_HELPER (path of the helper binary; default is the one inside /Applications/Claude.app).

The helper takes length-prefixed requests on stdin ([u32 LE length][tag 'J'][JSON {id, op, ...args}]) and answers the same way. This is
the app's private protocol and may change with an app update; Hank treats a failure here as "could not move the hinge"."""
import json, os, select, struct, subprocess, sys, time

HELPER = os.environ.get("HANK_HINGE_HELPER") or "/Applications/Claude.app/Contents/Helpers/Claude iOS Sim.app/Contents/MacOS/claude-ios-sim"
udid = os.environ.get("HANK_UDID", "")
pose = os.environ.get("HANK_POSE", "")
if not udid or not pose:
    sys.exit("HANK_UDID and HANK_POSE are required")
target = {"closed": 0.0, "open": 180.0}.get(pose)
if target is None:
    try:
        target = float(pose)
    except ValueError:
        sys.exit("HANK_POSE is `closed`, `open` or an angle in degrees")
if not 0 <= target <= 180:
    sys.exit("hinge angle must be between 0 and 180 degrees")
if not os.access(HELPER, os.X_OK):
    sys.exit(f"hinge helper not found at {HELPER}")

p = subprocess.Popen([HELPER], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)


def send(i, op, args):
    b = json.dumps({"id": i, "op": op, **args}).encode()
    p.stdin.write(struct.pack("<I", len(b)) + bytes([74]) + b)
    p.stdin.flush()


def rd(n):
    d = b""
    while len(d) < n:
        c = os.read(p.stdout.fileno(), n - len(d))
        if not c:
            return None
        d += c
    return d


def call(i, op, args, timeout=60):
    send(i, op, args)
    end = time.time() + timeout
    while time.time() < end:
        r, _, _ = select.select([p.stdout], [], [], 0.5)
        if not r:
            continue
        h = rd(5)
        if not h:
            sys.exit("hinge helper exited")
        body = rd(struct.unpack("<I", h[:4])[0])
        try:
            j = json.loads(body)
        except Exception:
            continue
        if j.get("id") == i:
            if not j.get("ok", False):
                sys.exit(f"hinge helper refused {op}: {j}")
            return j.get("result")
    sys.exit(f"hinge helper did not answer {op}")


try:
    feats = call(1, "hingeFeatures", {}) or {}
    if not feats.get("move"):
        sys.exit("this helper cannot move the hinge")
    cur = call(2, "hingeRead", {"udid": udid}) or {}
    start = float(cur.get("deg", 0.0))
    if abs(start - target) > 0.5:
        call(3, "hinge", {"udid": udid, "degrees": target, "from": start, "follow": True})
    time.sleep(1.0)
finally:
    try:
        p.stdin.close()
    except Exception:
        pass
    time.sleep(0.2)
    p.terminate()
