#!/usr/bin/env python3
"""pictures.py: the picture work around framing. Needs Pillow; everything else is the standard library.

  rotate <in dir> <out dir>                 turn every PNG three quarters clockwise (iPhone Duo's inner panel)
  live <bundle id> <out dir> [locale ...]   the pictures on sale now, from Apple's public lookup (iPhone, iPad, Apple TV)
  opaque <dir>                              drop the alpha channel of every PNG below (fails if a pixel really is transparent)
  check <raw dir>                           refuse captures that are blank, or the same picture twice in one set
  sheet <pictures dir> <out dir> [--live dir] [--before dir] [--version v] [--keep-before dir]
      compare a finished set with what is on sale (or with the last released set) and draw it: one strip per language
      and device, the current picture above each one that changed. Writes README.md, *.jpg and changes.json.
"""
import json, os, re, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageStat

STORE = {"en-US": "us", "de-DE": "de", "fr-FR": "fr", "es-ES": "es", "it": "it", "ja": "jp", "ko": "kr", "pt-BR": "br", "zh-Hans": "cn"}
SLOT = {"APP_IPHONE_67": "iPhone", "APP_IPHONE_65": "iPhone", "APP_IPAD_PRO_3GEN_129": "iPad", "APP_WATCH_SERIES_10": "Apple Watch",
        "APP_WATCH_ULTRA": "Apple Watch Ultra", "APP_DESKTOP": "Mac", "APP_APPLE_TV": "Apple TV", "APP_IPHONE_DUO": "iPhone Duo", "header": "Product page header", "search": "Search picture"}
LIVE = {"APP_IPHONE_67": "iphone", "APP_IPHONE_65": "iphone", "APP_IPAD_PRO_3GEN_129": "ipad", "APP_APPLE_TV": "appletv"}


def pngs(d):
    return sorted(f for f in os.listdir(d) if f.lower().endswith((".png", ".jpg"))) if os.path.isdir(d) else []


def rotate(src, dst):
    os.makedirs(dst, exist_ok=True)
    for f in pngs(src):
        Image.open(os.path.join(src, f)).transpose(Image.Transpose.ROTATE_90).save(os.path.join(dst, f))  # counter-clockwise 90 = clockwise 270


def opaque(root):
    def one(p):
        im = Image.open(p)
        if im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info:
            im = im.convert("RGBA")
            if im.getextrema()[3][0] < 255:
                return p
            im.convert("RGB").save(p, compress_level=9)
    with ThreadPoolExecutor(4) as ex:
        bad = [p for p in ex.map(one, [os.path.join(d, f) for d, _, fs in os.walk(root) for f in fs if f.endswith(".png")]) if p]
    if bad:
        sys.exit("transparent pixels in " + ", ".join(bad))


def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "store-pictures"}), timeout=30) as r:
        return r.read()


def live(bundle, out, locales):
    info = {}
    jobs = []
    for loc in locales or STORE:
        if loc not in STORE:
            continue
        try:
            res = json.loads(get(f"https://itunes.apple.com/lookup?bundleId={bundle}&country={STORE[loc]}&entity=software"))["results"]
        except Exception as e:
            print(f"{loc}: lookup failed ({e})"); continue
        if not res:
            print(f"{loc}: not on sale there"); continue
        r = res[0]
        info[loc] = r.get("version")
        for kind, key in (("iphone", "screenshotUrls"), ("ipad", "ipadScreenshotUrls"), ("appletv", "appletvScreenshotUrls")):
            for i, u in enumerate(r.get(key) or [], 1):
                jobs.append((re.sub(r"/\d+x\d+[a-z]*\.(jpg|png|webp)$", "/800x2000bb.jpg", u), os.path.join(out, loc, kind, f"{i:02d}.jpg")))

    def one(j):
        os.makedirs(os.path.dirname(j[1]), exist_ok=True)
        try:
            data = get(j[0])
            with open(j[1], "wb") as f:
                f.write(data)
        except Exception as e:
            print(f"{j[1]}: {e}")
    with ThreadPoolExecutor(8) as ex:
        list(ex.map(one, jobs))
    os.makedirs(out, exist_ok=True)
    json.dump(info, open(os.path.join(out, "live.json"), "w"))
    print(f"on sale: {info}, {len(jobs)} pictures")


def small(path, w):
    im = Image.open(path).convert("RGB")
    return im.resize((w, max(1, round(im.height * w / im.width))), Image.Resampling.LANCZOS)


def difference(a, b):
    """Share of the picture (percent) that visibly differs. Both are softened first: the store re-compresses its copies."""
    x = small(a, 400).filter(ImageFilter.GaussianBlur(1.5))
    y = Image.open(b).convert("RGB").resize(x.size, Image.Resampling.LANCZOS).filter(ImageFilter.GaussianBlur(1.5))
    d = ImageChops.difference(x, y).convert("L").point(lambda v: 255 if v > 28 else 0)
    return ImageStat.Stat(d).mean[0] / 255 * 100


def check(raw):
    bad = []
    for d, _, _ in os.walk(raw):
        seen = {}
        for f in pngs(d):
            im = small(os.path.join(d, f), 200).convert("L")
            body = im.crop((0, int(im.height * .12), im.width, im.height))
            if ImageStat.Stat(body).stddev[0] < 3:
                bad.append(f"{os.path.relpath(os.path.join(d, f), raw)} is blank")
            for g, other in seen.items():
                if ImageStat.Stat(ImageChops.difference(im, other)).mean[0] < .15 if im.size == other.size else False:
                    bad.append(f"{os.path.relpath(os.path.join(d, f), raw)} is the same picture as {g}")
            seen[f] = im
    for b in bad:
        print(f"::error::{b}")
    sys.exit(1 if bad else 0)


def font(size):
    for p in ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/System/Library/Fonts/Helvetica.ttc"):
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def sheet(pics, out, opt):
    man = json.load(open(os.path.join(pics, "pictures.json")))
    os.makedirs(out, exist_ok=True)
    sets = {}
    for f in man["files"]:
        sets.setdefault((f["slot"], f["locale"]), []).append(f)
    changes, lines, keep = [], {}, opt.get("--keep-before")
    for (slot, loc), files in sorted(sets.items(), key=lambda s: (list(SLOT).index(s[0][0]) if s[0][0] in SLOT else 99, s[0][1] != man["base"], s[0][1])):
        files.sort(key=lambda f: f["file"])
        ref, name = None, None
        if opt.get("--live") and slot in LIVE and pngs(os.path.join(opt["--live"], loc, LIVE[slot])):
            ref, name = os.path.join(opt["--live"], loc, LIVE[slot]), "on sale now"
        elif opt.get("--before") and pngs(os.path.join(opt["--before"], loc, slot)):
            ref, name = os.path.join(opt["--before"], loc, slot), "last release"
        old = pngs(ref) if ref else []
        w = {"APP_DESKTOP": 460, "APP_APPLE_TV": 460, "APP_IPAD_PRO_3GEN_129": 300, "APP_IPHONE_DUO": 300, "header": 700, "search": 500}.get(slot, 230)
        cells = []
        for i, f in enumerate(files):
            new = os.path.join(pics, f["file"])
            was = os.path.join(ref, old[i]) if i < len(old) else None
            pct = difference(new, was) if was else None
            state = "new" if pct is None else ("changed" if pct > .6 else "same")
            f.update(state=state, differs=None if pct is None else round(pct, 2))
            cells.append((small(new, w), small(was, w) if was and state == "changed" else None, state, pct))
            if keep:
                p = os.path.join(keep, loc, slot, f"{i + 1:02d}.jpg")
                os.makedirs(os.path.dirname(p), exist_ok=True)
                small(new, 400).save(p, quality=80)
        for j in range(len(files), len(old)):
            changes.append({"slot": slot, "locale": loc, "picture": old[j], "state": "gone"})
        changes += [{"slot": slot, "locale": loc, "picture": f.get("scene") or os.path.basename(f["file"]), "state": f["state"], "differs": f["differs"]} for f in files]
        top = max((c[1].height for c in cells if c[1]), default=0)
        h = max(c[0].height for c in cells)
        g, lab = 14, 26
        im = Image.new("RGB", (g + sum(c[0].width + g for c in cells), (top + lab + g if top else 0) + h + lab + g * 2), "white")
        dr, ft, x = ImageDraw.Draw(im), font(15), g
        for c in cells:
            y = g
            if top:
                if c[1]:
                    dr.text((x, y), name, fill="#777", font=ft); im.paste(c[1], (x, y + lab))
                y += top + lab + g
            dr.text((x, y), {"new": "new", "same": "same as " + (name or ""), "changed": f"changed ({c[3]:.0f}%)" if c[3] else ""}[c[2]], fill="#111" if c[2] != "same" else "#777", font=ft)
            im.paste(c[0], (x, y + lab)); x += c[0].width + g
        fn = f"{SLOT.get(slot, slot).replace(' ', '-').lower()}-{loc}.jpg"
        im.save(os.path.join(out, fn), quality=86)
        n = [sum(f["state"] == s for f in files) for s in ("changed", "new", "same")]
        lines.setdefault(slot, []).append((loc, fn, n))
    json.dump({"app": man["app"], "version": opt.get("--version"), "problems": man["problems"], "pictures": changes}, open(os.path.join(out, "changes.json"), "w"), indent=1)
    json.dump(man, open(os.path.join(pics, "pictures.json"), "w"), indent=1)
    n = {s: sum(c["state"] == s for c in changes) for s in ("changed", "new", "same", "gone")}
    md = [f"# {man['app']} {opt.get('--version') or ''} store pictures".strip(), "",
          f"{len(man['files'])} pictures: {n['changed']} changed, {n['new']} new, {n['same']} the same as before." + (f" {n['gone']} no longer in the set." if n["gone"] else ""), "",
          "Made by CI from this version's build. Nothing here has been sent to a store."]
    for p in man["problems"]:
        md += ["", f"Missing: {p}"]
    for slot, ls in lines.items():
        md += ["", f"## {SLOT.get(slot, slot)}"]
        for loc, fn, _ in ls:
            md += ["", f"### {loc}", "", f"![{loc}]({fn})"]
    open(os.path.join(out, "README.md"), "w").write("\n".join(md) + "\n")
    print(md[2])


def main(a):
    if a[:1] == ["rotate"]: return rotate(a[1], a[2])
    if a[:1] == ["live"]: return live(a[1], a[2], a[3:])
    if a[:1] == ["opaque"]: return opaque(a[1])
    if a[:1] == ["check"]: return check(a[1])
    if a[:1] == ["sheet"]: return sheet(a[1], a[2], dict(zip(a[3::2], a[4::2])))
    sys.exit(__doc__)


main(sys.argv[1:])
