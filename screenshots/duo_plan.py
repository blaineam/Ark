#!/usr/bin/env python3
"""duo_plan.py <scenes.json> <out.json> [plan...] — keep, on each Duo target, only the scenes planned for that panel.

A Duo app shoots every scene ONCE, on the panel its DUO_PLAN assigns it (DUO_PLAN=(01:inner 02:cover ...), from the app's
.local-screenshots.conf, or the plan words passed here). Scenes in the file are listed in plan order; each target's scenes are
filtered by its key (iphone-duo-cover / iphone-duo-inner) and keep their plan number as the file number."""
import json, re, sys

src, dst, plan = sys.argv[1], sys.argv[2], sys.argv[3:]
d = json.load(open(src))
want = {}
for e in plan:
    n, _, p = e.partition(":")
    want[int(n)] = p


def keep(t):
    posture = "cover" if t["key"].split("/")[0].endswith("cover") else "inner"
    out = []
    for i, sc in enumerate(t["scenes"], 1):
        if want.get(i) == posture:
            out.append({**sc, "number": i})
    return out


for t in d["targets"]:
    t["scenes"] = keep(t)
d["targets"] = [t for t in d["targets"] if t["scenes"]]
d["scenes"] = d["targets"][0]["scenes"] if d["targets"] else []
json.dump(d, open(dst, "w"), indent=1)
