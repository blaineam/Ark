//! Errors, process helpers and tiny encoders shared by every arm.

use std::fmt;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug)]
pub enum Error {
    Msg(String),
    Unsupported(String),
    Busy(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Msg(m) => write!(f, "{m}"),
            Error::Unsupported(m) => write!(f, "unsupported: {m}"),
            Error::Busy(m) => write!(f, "busy: {m}"),
        }
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Msg(e.to_string())
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::Msg(format!("bad JSON: {e}"))
    }
}
pub type Result<T> = std::result::Result<T, Error>;

pub fn fail<T>(m: impl Into<String>) -> Result<T> {
    Err(Error::Msg(m.into()))
}

pub struct Out {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

/// Run a command with a hard timeout; stdout is bytes (screenshots are binary).
pub fn run(cmd: &str, args: &[&str], timeout: Duration) -> Result<Out> {
    let mut child = Command::new(cmd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| Error::Msg(format!("cannot start {cmd}: {e}")))?;
    let mut so = child.stdout.take().unwrap();
    let mut se = child.stderr.take().unwrap();
    let t1 = thread::spawn(move || {
        let mut v = Vec::new();
        let _ = so.read_to_end(&mut v);
        v
    });
    let t2 = thread::spawn(move || {
        let mut v = Vec::new();
        let _ = se.read_to_end(&mut v);
        v
    });
    let start = Instant::now();
    let status = loop {
        if let Some(st) = child.try_wait()? {
            break st;
        }
        if start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return fail(format!("{cmd} timed out after {}s", timeout.as_secs()));
        }
        thread::sleep(Duration::from_millis(15));
    };
    Ok(Out {
        code: status.code().unwrap_or(-1),
        stdout: t1.join().unwrap_or_default(),
        stderr: String::from_utf8_lossy(&t2.join().unwrap_or_default()).into_owned(),
    })
}

/// Run and require exit 0; returns stdout as text.
pub fn run_ok(cmd: &str, args: &[&str], timeout: Duration) -> Result<String> {
    let o = run(cmd, args, timeout)?;
    if o.code != 0 {
        let err = o.stderr.trim();
        let out = String::from_utf8_lossy(&o.stdout);
        return fail(format!("{cmd} {} exited {}: {}", args.join(" "), o.code, if err.is_empty() { out.trim() } else { err }));
    }
    Ok(String::from_utf8_lossy(&o.stdout).into_owned())
}

pub fn which(bin: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(bin)).find(|p| p.is_file())
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_else(std::env::temp_dir)
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

/// Shrink a PNG so an LLM sees fewer tokens. macOS `sips` today; other hosts return the image
/// unchanged until the in-process resizer lands.
pub fn downscale_png(png: Vec<u8>, max_dim: u32) -> Vec<u8> {
    if max_dim == 0 || which("sips").is_none() {
        return png;
    }
    let dir = std::env::temp_dir();
    let tag = format!("hank-{}-{}", std::process::id(), Instant::now().elapsed().as_nanos());
    let (src, dst) = (dir.join(format!("{tag}-in.png")), dir.join(format!("{tag}-out.png")));
    if std::fs::write(&src, &png).is_err() {
        return png;
    }
    let ok = run("sips", &["-Z", &max_dim.to_string(), src.to_str().unwrap(), "--out", dst.to_str().unwrap()], Duration::from_secs(20))
        .map(|o| o.code == 0)
        .unwrap_or(false);
    let out = if ok { std::fs::read(&dst).unwrap_or(png) } else { png };
    let _ = std::fs::remove_file(&src);
    let _ = std::fs::remove_file(&dst);
    out
}

pub fn unescape_xml(s: &str) -> String {
    s.replace("&quot;", "\"").replace("&apos;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&#10;", " ").replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn base64_matches_rfc4648() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }
    #[cfg(unix)]
    #[test]
    fn run_times_out() {
        assert!(run("sleep", &["5"], Duration::from_millis(200)).is_err());
    }
    #[test]
    fn xml_unescape() {
        assert_eq!(unescape_xml("a &amp; b &quot;c&quot;"), "a & b \"c\"");
    }
}

/// (width, height) from a PNG's IHDR, or None if it is not a PNG.
pub fn png_dims(png: &[u8]) -> Option<(u32, u32)> {
    if png.len() < 24 || &png[..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let be = |i: usize| u32::from_be_bytes([png[i], png[i + 1], png[i + 2], png[i + 3]]);
    Some((be(16), be(20)))
}

#[cfg(test)]
mod png_tests {
    use super::*;
    #[test]
    fn reads_png_header() {
        let mut p = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        p.extend_from_slice(&1320u32.to_be_bytes());
        p.extend_from_slice(&2868u32.to_be_bytes());
        assert_eq!(png_dims(&p), Some((1320, 2868)));
        assert_eq!(png_dims(b"nope"), None);
    }
}

/// Standard base64 decode (no padding required). None on invalid input.
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut buf, mut bits) = (0u32, 0u32);
    for c in s.bytes().filter(|c| *c != b'=' && !c.is_ascii_whitespace()) {
        let v = B64.iter().position(|b| *b == c)? as u32;
        buf = buf << 6 | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
mod b64_tests {
    use super::*;
    #[test]
    fn decode_round_trips() {
        for s in [&b""[..], b"f", b"fo", b"foo", b"foobar", &[0u8, 255, 128, 7, 9][..]] {
            assert_eq!(base64_decode(&base64(s)).unwrap(), s);
        }
        assert!(base64_decode("@@@").is_none());
    }
}
