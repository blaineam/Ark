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

/// Share of pixels (0..1) whose largest channel differs by more than `delta`, from two BMP files
/// (row order and 24/32-bit depth may differ between them).
pub fn diff_share(a: &[u8], b: &[u8], delta: u8) -> Result<f64> {
    let (a, b) = (Bmp::parse(a.to_vec())?, Bmp::parse(b.to_vec())?);
    if (a.w, a.h) != (b.w, b.h) {
        return fail("frame sizes differ");
    }
    if a.data.len() < a.off + a.stride * a.h || b.data.len() < b.off + b.stride * b.h {
        return fail("truncated BMP");
    }
    let mut changed = 0usize;
    for y in 0..a.h {
        for x in 0..a.w {
            let ((p0, p1, p2), (q0, q1, q2)) = (a.px(x, y), b.px(x, y));
            if p0.abs_diff(q0) > delta || p1.abs_diff(q1) > delta || p2.abs_diff(q2) > delta {
                changed += 1;
            }
        }
    }
    Ok(changed as f64 / (a.w * a.h) as f64)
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

/// True when the top of an iPhone frame holds a live Dynamic Island: a solid black pill wider than the
/// island itself. More than a quarter of the centre box (36%..64% of the width, 2%..11% of the width down)
/// and of a box beside it (28%..34% or 66%..72%) is pure black. The idle island (at most 29% of the width)
/// is part of the hardware and some simulator screenshots draw it, so the centre alone says nothing.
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
    let (y0, y1) = ((w as f64 * 0.02) as usize, ((w as f64 * 0.11) as usize).min(h));
    let solid = |from: f64, to: f64| {
        let (mut black, mut total) = (0usize, 0usize);
        for y in y0..y1 {
            let row = if bottom_up { h - 1 - y } else { y };
            for x in (w as f64 * from) as usize..(w as f64 * to) as usize {
                let o = off + row * stride + x * bytes;
                if o + 2 < bmp.len() {
                    total += 1;
                    if bmp[o] == 0 && bmp[o + 1] == 0 && bmp[o + 2] == 0 {
                        black += 1;
                    }
                }
            }
        }
        total > 0 && black * 4 > total
    };
    Ok(solid(0.36, 0.64) && (solid(0.28, 0.34) || solid(0.66, 0.72)))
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

struct Bmp {
    w: usize,
    h: usize,
    bytes: usize,
    stride: usize,
    off: usize,
    bottom_up: bool,
    data: Vec<u8>,
}

impl Bmp {
    fn parse(d: Vec<u8>) -> Result<Bmp> {
        if d.len() < 54 || &d[0..2] != b"BM" {
            return fail("not a BMP");
        }
        let rd32 = |o: usize| u32::from_le_bytes([d[o], d[o + 1], d[o + 2], d[o + 3]]);
        let (off, w, h, bpp) = (rd32(10) as usize, rd32(18) as i32, rd32(22) as i32, u16::from_le_bytes([d[28], d[29]]) as usize);
        if w <= 0 || h == 0 || (bpp != 24 && bpp != 32) {
            return fail("unsupported BMP");
        }
        let stride = (w as usize * bpp / 8).div_ceil(4) * 4;
        Ok(Bmp { w: w as usize, h: h.unsigned_abs() as usize, bytes: bpp / 8, stride, off, bottom_up: h > 0, data: d })
    }
    /// BGR of the pixel at (x, y) counted from the top.
    fn px(&self, x: usize, y: usize) -> (u8, u8, u8) {
        let row = if self.bottom_up { self.h - 1 - y } else { y };
        let o = self.off + row * self.stride + x * self.bytes;
        (self.data[o], self.data[o + 1], self.data[o + 2])
    }
}

fn png_to_bmp(png: &[u8], tag: &str, extra: &[&str]) -> Result<Vec<u8>> {
    let dir = std::env::temp_dir();
    let (src, dst) = (dir.join(format!("hank-cv-{}-{tag}.png", std::process::id())), dir.join(format!("hank-cv-{}-{tag}.bmp", std::process::id())));
    fs::write(&src, png)?;
    let mut args: Vec<String> = vec!["-s".into(), "format".into(), "bmp".into()];
    args.extend(extra.iter().map(|s| s.to_string()));
    args.push(src.to_string_lossy().into_owned());
    args.push("--out".into());
    args.push(dst.to_string_lossy().into_owned());
    let r: Vec<&str> = args.iter().map(String::as_str).collect();
    let res = run_ok("sips", &r, Duration::from_secs(30));
    let bytes = fs::read(&dst);
    let _ = fs::remove_file(&src);
    let _ = fs::remove_file(&dst);
    res?;
    Ok(bytes?)
}

/// A frame that carries real content: the luminance of the body (8%..95% of the height, below the status bar)
/// varies (standard deviation over 12). A blank or splash frame has almost none.
pub fn content_ok(png: &[u8]) -> Result<bool> {
    let b = Bmp::parse(quarter_bmp(png, "content")?)?;
    let (y0, y1) = ((b.h as f64 * 0.08) as usize, (b.h as f64 * 0.95) as usize);
    let (mut n, mut sum, mut sum2) = (0f64, 0f64, 0f64);
    for y in y0..y1.min(b.h) {
        for x in 0..b.w {
            let (bl, g, r) = b.px(x, y);
            let l = 0.299 * r as f64 + 0.587 * g as f64 + 0.114 * bl as f64;
            n += 1.0;
            sum += l;
            sum2 += l * l;
        }
    }
    if n == 0.0 {
        return Ok(false);
    }
    let mean = sum / n;
    Ok((sum2 / n - mean * mean).max(0.0).sqrt() > 12.0)
}

/// Share of pixels in `box` (x0,y0,x1,y1) of the frame that differ from the same-sized reference crop at `ref_png`.
pub fn region_changed(png: &[u8], ref_png: &[u8], b: [u32; 4]) -> Result<f64> {
    let (x0, y0, x1, y1) = (b[0], b[1], b[2], b[3]);
    if x1 <= x0 || y1 <= y0 {
        return fail("`box` is [x0, y0, x1, y1]");
    }
    let crop = png_to_bmp(png, "regf", &["-c", &(y1 - y0).to_string(), &(x1 - x0).to_string(), "--cropOffset", &y0.to_string(), &x0.to_string()])?;
    let reference = png_to_bmp(ref_png, "regr", &[])?;
    diff_share(&crop, &reference, 24)
}

/// Index of the frame that differs least from the others (drops one caught with a transient flash).
pub fn medoid(frames: &[Vec<u8>]) -> Result<usize> {
    if frames.len() < 3 {
        return Ok(frames.len().saturating_sub(1));
    }
    let bmps: Vec<Vec<u8>> = frames.iter().enumerate().map(|(i, f)| quarter_bmp(f, &format!("m{i}"))).collect::<Result<_>>()?;
    let mut best = (0usize, f64::MAX);
    for i in 0..bmps.len() {
        let cost: f64 = (0..bmps.len()).filter(|j| *j != i).map(|j| diff_share(&bmps[i], &bmps[j], 24).unwrap_or(1.0)).sum();
        if cost < best.1 {
            best = (i, cost);
        }
    }
    Ok(best.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A white iPhone-sized frame with a black pill `wide` (a fraction of the width) across the top centre.
    #[cfg(target_os = "macos")]
    fn pill(wide: f64) -> Vec<u8> {
        let (w, h) = (440usize, 956usize);
        let half = (w as f64 * wide / 2.0) as usize;
        let mut data = bmp(w, h, |x, y| if y >= h - 47 && y < h - 10 && x + half >= w / 2 && x < w / 2 + half { [0, 0, 0] } else { [255, 255, 255] });
        // sips needs the header fields the in-memory parser ignores: file size, header size, one plane
        let len = data.len() as u32;
        data[2..6].copy_from_slice(&len.to_le_bytes());
        data[14..18].copy_from_slice(&40u32.to_le_bytes());
        data[26..28].copy_from_slice(&1u16.to_le_bytes());
        let dir = std::env::temp_dir().join(format!("hank-pill-{}-{}", std::process::id(), (wide * 1000.0) as u32));
        std::fs::create_dir_all(&dir).unwrap();
        let (src, png) = (dir.join("f.bmp"), dir.join("f.png"));
        std::fs::write(&src, data).unwrap();
        assert!(std::process::Command::new("sips").args(["-s", "format", "png"]).arg(&src).arg("--out").arg(&png).output().unwrap().status.success());
        let out = std::fs::read(&png).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        out
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_idle_island_is_not_a_live_activity() {
        assert!(!island_visible(&pill(0.21)).unwrap());
        assert!(!island_visible(&pill(0.29)).unwrap());
        assert!(island_visible(&pill(0.57)).unwrap());
    }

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
    fn bmp_pixels_read_top_down() {
        // the helper writes file row y with positive height = bottom-up, so the TOP row is the last file row
        let b = Bmp::parse(bmp(3, 2, |x, y| [x as u8, y as u8, 7])).unwrap();
        assert_eq!((b.w, b.h), (3, 2));
        assert_eq!(b.px(2, 0), (2, 1, 7));
        assert_eq!(b.px(2, 1), (2, 0, 7));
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
