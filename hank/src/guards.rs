//! Capture guards: checks that keep a bad frame out of a store listing.
//!
//! * `verify_statusbar`: OCR of the top strip, rejecting anything but the clock we pinned (a
//!   "back to <OtherApp>" breadcrumb has shipped into App Store screenshots). Uses Apple's Vision
//!   framework through a small Swift helper compiled once into ~/.hank/bin.
//! * `settle`: keep a frame only once two captures agree (a push transition, a card sliding in or a
//!   board still being dealt moves a large share of the frame; ambient scenery moves a sliver).
//!   Compared at quarter scale through `sips`, so Hank needs no image library.

use crate::util::{fail, home, run, run_ok, which, Error, Result};
use std::fs;
use std::path::PathBuf;
use std::thread;
use std::time::Duration;

const GUARD_SRC: &str = include_str!("../guest/ios/statusbar-guard.swift");
const WATCH_SRC: &str = include_str!("../guest/ios/watch-face-check.swift");

#[derive(Clone, Debug)]
pub struct StatusBar {
    pub time: String,
    pub strip: f64,
    pub app_name: Option<String>,
    pub allow: Option<String>,
    /// Also wait out a Dynamic Island drawn as a solid black pill (a live system activity).
    pub island: bool,
    /// A watch simulator: refuse a frame showing the watch FACE (a missed launch) instead of OCRing a status bar.
    pub watch_face: bool,
}

impl Default for StatusBar {
    fn default() -> Self {
        StatusBar { time: "9:41".into(), strip: 0.06, app_name: None, allow: None, island: false, watch_face: false }
    }
}

impl StatusBar {
    pub fn from_json(v: &serde_json::Value) -> StatusBar {
        let d = StatusBar::default();
        StatusBar {
            time: v["time"].as_str().map(str::to_string).unwrap_or(d.time),
            strip: v["strip"].as_f64().unwrap_or(d.strip),
            app_name: v["appName"].as_str().map(str::to_string),
            allow: v["allow"].as_str().map(str::to_string),
            island: v["island"].as_bool().unwrap_or(false),
            watch_face: v["watchFace"].as_bool().unwrap_or(false),
        }
    }
}

fn guard_bin() -> Result<PathBuf> {
    let dir = home().join(".hank/bin");
    fs::create_dir_all(&dir)?;
    let bin = dir.join("statusbar-guard");
    let src = dir.join("statusbar-guard.swift");
    if fs::read_to_string(&src).ok().as_deref() != Some(GUARD_SRC) || !bin.is_file() {
        if which("swiftc").is_none() {
            return Err(Error::Unsupported("the status-bar guard needs swiftc (Xcode command line tools)".into()));
        }
        fs::write(&src, GUARD_SRC)?;
        run_ok("swiftc", &["-O", &src.to_string_lossy(), "-o", &bin.to_string_lossy()], Duration::from_secs(300))?;
    }
    Ok(bin)
}

fn compiled_helper(name: &str, src: &str) -> Result<PathBuf> {
    let dir = home().join(".hank/bin");
    fs::create_dir_all(&dir)?;
    let bin = dir.join(name);
    let sp = dir.join(format!("{name}.swift"));
    if fs::read_to_string(&sp).ok().as_deref() != Some(src) || !bin.is_file() {
        if which("swiftc").is_none() {
            return Err(Error::Unsupported(format!("{name} needs swiftc (Xcode command line tools)")));
        }
        fs::write(&sp, src)?;
        run_ok("swiftc", &["-O", &sp.to_string_lossy(), "-o", &bin.to_string_lossy()], Duration::from_secs(300))?;
    }
    Ok(bin)
}

/// Ok when a watch capture shows the app. A missed launch captures the watch FACE, whose time is the largest
/// text on screen (the app only shows a small status-bar clock): refused when a time-like string is over 12% tall.
pub fn verify_watch_app(png: &[u8]) -> Result<()> {
    let bin = compiled_helper("watch-face-check", WATCH_SRC)?;
    let tmp = std::env::temp_dir().join(format!("hank-wf-{}-{}.png", std::process::id(), png.len()));
    fs::write(&tmp, png)?;
    let out = run(&bin.to_string_lossy(), &[&tmp.to_string_lossy()], Duration::from_secs(60));
    let _ = fs::remove_file(&tmp);
    let out = out?;
    match out.code {
        0 => Ok(()),
        1 => fail(format!("watch face instead of the app: {}", out.stderr.trim())),
        c => Err(Error::Unsupported(format!("watch check exited {c}: {}", out.stderr.trim()))),
    }
}

/// Ok when the frame's status bar is clean. Err(Msg) names the leak; Err(Unsupported) means the
/// guard could not run here (callers skip it with a note rather than failing the capture).
pub fn verify_statusbar(png: &[u8], o: &StatusBar) -> Result<()> {
    let bin = guard_bin()?;
    let tmp = std::env::temp_dir().join(format!("hank-sb-{}-{}.png", std::process::id(), png.len()));
    fs::write(&tmp, png)?;
    let mut args: Vec<String> = vec![tmp.to_string_lossy().into_owned(), "--quiet".into(), "--time".into(), o.time.clone(), "--strip".into(), o.strip.to_string()];
    if let Some(a) = &o.allow {
        args.push("--allow".into());
        args.push(a.clone());
    }
    if let Some(a) = &o.app_name {
        args.push("--app-name".into());
        args.push(a.clone());
    }
    let r: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run(&bin.to_string_lossy(), &r, Duration::from_secs(60));
    let _ = fs::remove_file(&tmp);
    let out = out?;
    match out.code {
        0 => Ok(()),
        1 => fail(format!("status bar leak: {}{}", String::from_utf8_lossy(&out.stdout).trim(), out.stderr.trim())),
        c => Err(Error::Unsupported(format!("status-bar guard exited {c}: {}", out.stderr.trim()))),
    }
}

/// Share of pixels (0..1) whose largest channel differs by more than `delta`, from two BMP files.
pub fn diff_share(a: &[u8], b: &[u8], delta: u8) -> Result<f64> {
    fn parse(d: &[u8]) -> Result<(usize, usize, usize, usize, usize)> {
        if d.len() < 54 || &d[0..2] != b"BM" {
            return fail("not a BMP");
        }
        let rd32 = |o: usize| u32::from_le_bytes([d[o], d[o + 1], d[o + 2], d[o + 3]]);
        let off = rd32(10) as usize;
        let w = rd32(18) as i32;
        let h = rd32(22) as i32;
        let bpp = u16::from_le_bytes([d[28], d[29]]) as usize;
        if w <= 0 || h == 0 || (bpp != 24 && bpp != 32) || rd32(30) > 3 {
            return fail("unsupported BMP");
        }
        Ok((off, w as usize, h.unsigned_abs() as usize, bpp / 8, (w as usize * bpp / 8).div_ceil(4) * 4))
    }
    let (oa, wa, ha, ba, sa) = parse(a)?;
    let (ob, wb, hb, bb, sb) = parse(b)?;
    if (wa, ha) != (wb, hb) {
        return fail("frame sizes differ");
    }
    if a.len() < oa + sa * ha || b.len() < ob + sb * hb {
        return fail("truncated BMP");
    }
    let mut changed = 0usize;
    for y in 0..ha {
        for x in 0..wa {
            let (pa, pb) = (oa + y * sa + x * ba, ob + y * sb + x * bb);
            if (0..3).any(|c| a[pa + c].abs_diff(b[pb + c]) > delta) {
                changed += 1;
            }
        }
    }
    Ok(changed as f64 / (wa * ha) as f64)
}

fn quarter_bmp(png: &[u8], tag: &str) -> Result<Vec<u8>> {
    let dir = std::env::temp_dir();
    let (src, dst) = (dir.join(format!("hank-set-{}-{tag}.png", std::process::id())), dir.join(format!("hank-set-{}-{tag}.bmp", std::process::id())));
    fs::write(&src, png)?;
    let (w, h) = crate::util::png_dims(png).ok_or_else(|| Error::Msg("not a PNG".into()))?;
    let r = run_ok("sips", &["-s", "format", "bmp", "-z", &(h / 4).max(1).to_string(), &(w / 4).max(1).to_string(), &src.to_string_lossy(), "--out", &dst.to_string_lossy()], Duration::from_secs(30));
    let bytes = fs::read(&dst);
    let _ = fs::remove_file(&src);
    let _ = fs::remove_file(&dst);
    r?;
    Ok(bytes?)
}

/// True when the top-centre of an iPhone frame holds a solid black pill (a live Dynamic Island):
/// more than a quarter of the box (36%..64% of the width, 2%..11% of the width down) is pure black.
pub fn island_visible(png: &[u8]) -> Result<bool> {
    let bmp = quarter_bmp(png, "island")?;
    if bmp.len() < 54 || &bmp[0..2] != b"BM" {
        return fail("not a BMP");
    }
    let rd32 = |o: usize| u32::from_le_bytes([bmp[o], bmp[o + 1], bmp[o + 2], bmp[o + 3]]);
    let (off, w, h, bpp) = (rd32(10) as usize, rd32(18) as i32, rd32(22) as i32, u16::from_le_bytes([bmp[28], bmp[29]]) as usize);
    if w <= 0 || h == 0 || (bpp != 24 && bpp != 32) {
        return fail("unsupported BMP");
    }
    let (w, bottom_up, bytes) = (w as usize, h > 0, bpp / 8);
    let h = h.unsigned_abs() as usize;
    let stride = (w * bpp / 8).div_ceil(4) * 4;
    let (x0, x1, y0, y1) = ((w as f64 * 0.36) as usize, (w as f64 * 0.64) as usize, (w as f64 * 0.02) as usize, ((w as f64 * 0.11) as usize).min(h));
    let (mut black, mut total) = (0usize, 0usize);
    for y in y0..y1 {
        let row = if bottom_up { h - 1 - y } else { y };
        for x in x0..x1 {
            let o = off + row * stride + x * bytes;
            if o + 2 < bmp.len() {
                total += 1;
                if bmp[o] == 0 && bmp[o + 1] == 0 && bmp[o + 2] == 0 {
                    black += 1;
                }
            }
        }
    }
    Ok(total > 0 && black * 4 > total)
}

pub struct Settle {
    pub max_changed: f64,
    pub delta: u8,
    pub tries: usize,
    pub interval: Duration,
}

impl Default for Settle {
    fn default() -> Self {
        Settle { max_changed: 0.03, delta: 24, tries: 12, interval: Duration::from_millis(1500) }
    }
}

impl Settle {
    pub fn from_json(v: &serde_json::Value) -> Settle {
        let d = Settle::default();
        Settle {
            max_changed: v["maxChanged"].as_f64().unwrap_or(d.max_changed),
            delta: v["delta"].as_u64().map(|x| x.min(255) as u8).unwrap_or(d.delta),
            tries: v["tries"].as_u64().map(|x| x.max(1) as usize).unwrap_or(d.tries),
            interval: Duration::from_millis(v["intervalMs"].as_u64().unwrap_or(1500)),
        }
    }
}

/// Capture until two consecutive frames agree; returns the later one.
pub fn settle(mut capture: impl FnMut() -> Result<Vec<u8>>, o: &Settle) -> Result<Vec<u8>> {
    if which("sips").is_none() {
        return Err(Error::Unsupported("settling frames needs `sips` (macOS)".into()));
    }
    let mut a = capture()?;
    for _ in 0..o.tries {
        thread::sleep(o.interval);
        let b = capture()?;
        let share = diff_share(&quarter_bmp(&a, "a")?, &quarter_bmp(&b, "b")?, o.delta).unwrap_or(1.0);
        if share <= o.max_changed {
            return Ok(b);
        }
        a = b;
    }
    fail(format!("the frame never settled after {} tries (still moving more than {:.1}% of pixels)", o.tries, o.max_changed * 100.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bmp(w: usize, h: usize, px: impl Fn(usize, usize) -> [u8; 3]) -> Vec<u8> {
        let stride = (w * 3).div_ceil(4) * 4;
        let mut d = vec![0u8; 54 + stride * h];
        d[0..2].copy_from_slice(b"BM");
        d[10..14].copy_from_slice(&54u32.to_le_bytes());
        d[18..22].copy_from_slice(&(w as u32).to_le_bytes());
        d[22..26].copy_from_slice(&(h as u32).to_le_bytes());
        d[28..30].copy_from_slice(&24u16.to_le_bytes());
        for y in 0..h {
            for x in 0..w {
                let p = px(x, y);
                d[54 + y * stride + x * 3..54 + y * stride + x * 3 + 3].copy_from_slice(&p);
            }
        }
        d
    }

    #[test]
    fn identical_frames_have_no_change() {
        let a = bmp(10, 10, |_, _| [5, 5, 5]);
        assert_eq!(diff_share(&a, &a, 24).unwrap(), 0.0);
    }

    #[test]
    fn small_drift_is_under_threshold_and_big_moves_are_over() {
        let a = bmp(10, 10, |_, _| [0, 0, 0]);
        let drift = bmp(10, 10, |x, y| if x == 0 && y == 0 { [200, 0, 0] } else { [0, 0, 0] });
        assert!((diff_share(&a, &drift, 24).unwrap() - 0.01).abs() < 1e-9);
        let moved = bmp(10, 10, |x, _| if x < 5 { [255, 255, 255] } else { [0, 0, 0] });
        assert!(diff_share(&a, &moved, 24).unwrap() > 0.4);
    }

    #[test]
    fn differences_inside_delta_are_ignored() {
        let a = bmp(4, 4, |_, _| [100, 100, 100]);
        let b = bmp(4, 4, |_, _| [120, 110, 100]);
        assert_eq!(diff_share(&a, &b, 24).unwrap(), 0.0);
        assert!(diff_share(&a, &b, 10).unwrap() > 0.99);
    }

    #[test]
    fn mismatched_or_bad_bmps_are_refused() {
        assert!(diff_share(&bmp(4, 4, |_, _| [0; 3]), &bmp(5, 4, |_, _| [0; 3]), 24).is_err());
        assert!(diff_share(b"nope", b"nope", 24).is_err());
    }

    #[test]
    fn statusbar_options_read_from_json() {
        let o = StatusBar::from_json(&serde_json::json!({"appName":"X","strip":0.032,"allow":"a,b"}));
        assert_eq!((o.time.as_str(), o.strip, o.app_name.as_deref(), o.allow.as_deref()), ("9:41", 0.032, Some("X"), Some("a,b")));
    }
}
