//! Project sync format. A bundle is a flat list of files with relative paths, written by the client
//! and unpacked by a node into a private workspace. The reader treats the bundle as hostile: paths
//! must be plain relative paths, nothing is written through a symlink, and size limits are enforced
//! while reading.

use crate::util::{fail, Error, Result};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAGIC: &[u8] = b"HANKB1\n";

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub path: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub mode: u32,
}

impl Entry {
    pub fn to_json(&self) -> Value {
        json!({"path": self.path, "size": self.size, "mtime": self.mtime_ms, "mode": self.mode})
    }
    pub fn from_json(v: &Value) -> Option<Entry> {
        Some(Entry { path: v["path"].as_str()?.to_string(), size: v["size"].as_u64()?, mtime_ms: v["mtime"].as_i64()?, mode: v["mode"].as_u64().unwrap_or(0o644) as u32 })
    }
}

/// Folders and files that are never worth sending (build output, VCS, caches). Projects can add
/// more with a `.hankignore` (one name per line) or `--exclude`.
pub const DEFAULT_EXCLUDES: &[&str] = &[".git", "node_modules", "target", "DerivedData", "Pods", ".build", ".gradle", ".swiftpm", "xcuserdata", "__pycache__", ".venv", ".DS_Store", ".hank"];

pub struct Limits {
    pub max_file: u64,
    pub max_total: u64,
    pub max_files: usize,
}
impl Limits {
    pub fn project() -> Limits {
        Limits { max_file: 100 << 20, max_total: 1 << 30, max_files: 100_000 }
    }
}

/// A relative path made only of normal components. None if it could escape or is odd.
pub fn clean_rel(p: &str) -> Option<String> {
    if p.is_empty() || p.len() > 1024 || p.contains('\0') || p.contains('\\') || p.starts_with('/') {
        return None;
    }
    let parts: Vec<&str> = p.split('/').collect();
    if parts.iter().any(|c| c.is_empty() || *c == "." || *c == ".." || c.contains(':')) {
        return None;
    }
    Some(parts.join("/"))
}

pub fn read_ignore(root: &Path) -> Vec<String> {
    fs::read_to_string(root.join(".hankignore")).map(|t| t.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).map(str::to_string).collect()).unwrap_or_default()
}

fn ms(t: SystemTime) -> i64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// How to choose files.
#[derive(Clone, Default)]
pub struct ScanOpts {
    /// Skip (not fail on) files bigger than this: media and binaries rarely matter to a test.
    pub skip_over: Option<u64>,
    /// If non-empty, only these paths (files or folders, relative to the root) are sent.
    pub include: Vec<String>,
    /// Extra names to leave out, besides the defaults and `.hankignore`.
    pub excludes: Vec<String>,
}

fn is_excluded(rel: &str, excludes: &[String]) -> bool {
    excludes.iter().any(|x| x == rel || rel.split('/').any(|c| c == x))
}

fn included(rel: &str, include: &[String]) -> bool {
    include.is_empty() || include.iter().any(|i| rel == i || rel.starts_with(&format!("{}/", i.trim_end_matches('/'))))
}

/// Files git would consider part of the project (tracked, plus untracked-but-not-ignored). None if
/// `root` is not in a git repository or git is missing: then the folder is walked instead.
fn git_files(root: &Path) -> Option<Vec<String>> {
    let out = std::process::Command::new("git").arg("-C").arg(root).args(["ls-files", "-co", "--exclude-standard", "-z"]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(out.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect())
}

fn walk_files(root: &Path, excludes: &[String]) -> Result<Vec<String>> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in fs::read_dir(&dir)?.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            let rel = e.path().strip_prefix(root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
            if ft.is_symlink() || is_excluded(&rel, excludes) {
                continue;
            }
            if ft.is_dir() {
                stack.push(e.path());
            } else if ft.is_file() {
                out.push(rel);
            }
        }
    }
    Ok(out)
}

/// List the files to sync. Symlinks are never sent. Uses git's view when available (so ignored build
/// output is never considered), otherwise walks the folder.
pub fn scan(root: &Path, o: &ScanOpts, lim: &Limits) -> Result<Vec<Entry>> {
    let mut excludes: Vec<String> = DEFAULT_EXCLUDES.iter().map(|s| s.to_string()).collect();
    excludes.extend(read_ignore(root));
    excludes.extend(o.excludes.iter().cloned());
    let listed = match git_files(root) {
        Some(l) => l,
        None => walk_files(root, &excludes)?,
    };
    let mut out = Vec::new();
    let mut total = 0u64;
    for rel_path in listed {
        let Some(rel) = clean_rel(&rel_path) else { continue };
        if is_excluded(&rel, &excludes) || !included(&rel, &o.include) {
            continue;
        }
        let Ok(md) = fs::symlink_metadata(root.join(&rel)) else { continue };
        if !md.is_file() {
            continue; // symlinks, submodule folders, files deleted since git listed them
        }
        if o.skip_over.map(|cap| md.len() > cap).unwrap_or(false) {
            continue;
        }
        if md.len() > lim.max_file {
            return fail(format!("{rel} is {} MB, over the {} MB per-file limit (add it to .hankignore)", md.len() >> 20, lim.max_file >> 20));
        }
        total += md.len();
        if total > lim.max_total || out.len() >= lim.max_files {
            return fail("project is too large to sync: add `include` paths or a lower --max-file-kb");
        }
        #[cfg(unix)]
        let mode = std::os::unix::fs::PermissionsExt::mode(&md.permissions()) & 0o777;
        #[cfg(not(unix))]
        let mode = 0o644;
        out.push(Entry { path: rel, size: md.len(), mtime_ms: md.modified().map(ms).unwrap_or(0), mode });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// Serialise `entries` (read from `root`) into one buffer.
pub fn write_bundle(root: &Path, entries: &[Entry]) -> Result<Vec<u8>> {
    let mut out = Vec::from(MAGIC);
    for e in entries {
        let rel = clean_rel(&e.path).ok_or_else(|| Error::Msg(format!("bad path {}", e.path)))?;
        let data = fs::read(root.join(&rel))?;
        out.write_all(&(rel.len() as u16).to_be_bytes())?;
        out.write_all(rel.as_bytes())?;
        out.write_all(&(data.len() as u64).to_be_bytes())?;
        out.write_all(&e.mode.to_be_bytes())?;
        out.write_all(&e.mtime_ms.to_be_bytes())?;
        out.write_all(&data)?;
    }
    out.write_all(&0u16.to_be_bytes())?;
    Ok(out)
}

/// No component of `dest/rel` may be a symlink (a job could have planted one to redirect a write).
fn no_symlinks(dest: &Path, rel: &str) -> Result<PathBuf> {
    let mut cur = dest.to_path_buf();
    for part in rel.split('/') {
        cur.push(part);
        if let Ok(md) = fs::symlink_metadata(&cur) {
            if md.file_type().is_symlink() {
                return fail(format!("refusing to write through a symlink at {rel}"));
            }
        }
    }
    Ok(cur)
}

/// Unpack a bundle into `dest`. Returns the number of files written.
pub fn read_bundle(buf: &[u8], dest: &Path, lim: &Limits) -> Result<usize> {
    if !buf.starts_with(MAGIC) {
        return fail("not a Hank bundle");
    }
    let mut i = MAGIC.len();
    let (mut files, mut total) = (0usize, 0u64);
    let take = |i: &mut usize, n: usize| -> Result<&[u8]> {
        let s = buf.get(*i..*i + n).ok_or_else(|| Error::Msg("bundle truncated".into()))?;
        *i += n;
        Ok(s)
    };
    loop {
        let plen = u16::from_be_bytes(take(&mut i, 2)?.try_into().unwrap()) as usize;
        if plen == 0 {
            break;
        }
        let path = String::from_utf8(take(&mut i, plen)?.to_vec()).map_err(|_| Error::Msg("bad path encoding".into()))?;
        let size = u64::from_be_bytes(take(&mut i, 8)?.try_into().unwrap());
        let mode = u32::from_be_bytes(take(&mut i, 4)?.try_into().unwrap());
        let mtime = i64::from_be_bytes(take(&mut i, 8)?.try_into().unwrap());
        let rel = clean_rel(&path).ok_or_else(|| Error::Msg(format!("unsafe path in bundle: {path:?}")))?;
        total += size;
        files += 1;
        if size > lim.max_file || total > lim.max_total || files > lim.max_files {
            return fail("bundle exceeds the size limits");
        }
        let data = take(&mut i, size as usize)?;
        let target = no_symlinks(dest, &rel)?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
            no_symlinks(dest, &rel[..rel.rfind('/').unwrap_or(0)]).ok();
        }
        fs::write(&target, data)?;
        #[cfg(unix)]
        fs::set_permissions(&target, std::os::unix::fs::PermissionsExt::from_mode((mode & 0o755) | 0o600))?;
        #[cfg(not(unix))]
        let _ = mode;
        if let Ok(f) = fs::OpenOptions::new().write(true).open(&target) {
            let _ = f.set_modified(UNIX_EPOCH + Duration::from_millis(mtime.max(0) as u64));
        }
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hank-bundle-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }
    #[test]
    fn paths_must_be_plain_and_relative() {
        assert_eq!(clean_rel("a/b.txt").as_deref(), Some("a/b.txt"));
        for bad in ["", "/etc/passwd", "../x", "a/../b", "a//b", "./a", "a\\b", "C:/x", "a/\0b"] {
            assert!(clean_rel(bad).is_none(), "{bad:?}");
        }
    }
    #[test]
    fn round_trip_keeps_content_mode_and_mtime() {
        let (src, dst) = (tmp("rt-src"), tmp("rt-dst"));
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::write(src.join("a.txt"), "hello").unwrap();
        fs::write(src.join("sub/run.sh"), "#!/bin/sh\necho hi\n").unwrap();
        #[cfg(unix)]
        fs::set_permissions(src.join("sub/run.sh"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let es = scan(&src, &ScanOpts::default(), &Limits::project()).unwrap();
        assert_eq!(es.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["a.txt", "sub/run.sh"]);
        let n = read_bundle(&write_bundle(&src, &es).unwrap(), &dst, &Limits::project()).unwrap();
        assert_eq!(n, 2);
        assert_eq!(fs::read_to_string(dst.join("a.txt")).unwrap(), "hello");
        let again = scan(&dst, &ScanOpts::default(), &Limits::project()).unwrap();
        assert_eq!(again[0].mtime_ms, es[0].mtime_ms, "mtime must survive so the next sync sends nothing");
        #[cfg(unix)]
        assert_eq!(again[1].mode & 0o111, 0o111, "executable bit must survive");
    }
    #[test]
    fn default_excludes_symlinks_and_hankignore_are_honoured() {
        let d = tmp("ex");
        for f in ["keep.rs", "node_modules/x.js", "target/debug/y", ".git/config", "out/big.bin"] {
            fs::create_dir_all(d.join(f).parent().unwrap()).unwrap();
            fs::write(d.join(f), "x").unwrap();
        }
        fs::write(d.join(".hankignore"), "# build output\nout\n").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc/passwd", d.join("link")).unwrap();
        let names: Vec<String> = scan(&d, &ScanOpts::default(), &Limits::project()).unwrap().into_iter().map(|e| e.path).collect();
        assert_eq!(names, [".hankignore", "keep.rs"]);
    }
    #[test]
    fn size_cap_and_include_choose_files() {
        let d = tmp("sel");
        fs::create_dir_all(d.join("scripts")).unwrap();
        fs::create_dir_all(d.join("docs")).unwrap();
        fs::write(d.join("scripts/a.sh"), "x").unwrap();
        fs::write(d.join("docs/big.png"), vec![0u8; 5000]).unwrap();
        fs::write(d.join("docs/note.md"), "n").unwrap();
        fs::write(d.join("top.txt"), "t").unwrap();
        let names = |o: &ScanOpts| scan(&d, o, &Limits::project()).unwrap().into_iter().map(|e| e.path).collect::<Vec<_>>();
        assert_eq!(names(&ScanOpts { skip_over: Some(1000), ..Default::default() }), ["docs/note.md", "scripts/a.sh", "top.txt"], "big files are skipped, not an error");
        assert_eq!(names(&ScanOpts { include: vec!["scripts".into(), "top.txt".into()], ..Default::default() }), ["scripts/a.sh", "top.txt"]);
        assert_eq!(names(&ScanOpts { include: vec!["scr".into()], ..Default::default() }), Vec::<String>::new(), "include matches whole path parts only");
    }
    #[test]
    fn git_ignored_files_are_not_synced() {
        let d = tmp("git");
        let run = |args: &[&str]| std::process::Command::new("git").arg("-C").arg(&d).args(args).output().map(|o| o.status.success()).unwrap_or(false);
        if !run(&["init", "-q"]) {
            return; // no git on this machine: the walking fallback is covered elsewhere
        }
        fs::write(d.join(".gitignore"), "out/\n").unwrap();
        fs::create_dir_all(d.join("out")).unwrap();
        fs::write(d.join("out/build.bin"), "x").unwrap();
        fs::write(d.join("src.rs"), "x").unwrap();
        let names: Vec<String> = scan(&d, &ScanOpts::default(), &Limits::project()).unwrap().into_iter().map(|e| e.path).collect();
        assert_eq!(names, [".gitignore", "src.rs"]);
    }
    #[test]
    fn hostile_bundles_are_refused() {
        let dst = tmp("evil");
        let mut b = Vec::from(MAGIC);
        let p = b"../escape.txt";
        b.extend((p.len() as u16).to_be_bytes());
        b.extend(p);
        b.extend(1u64.to_be_bytes());
        b.extend(0o644u32.to_be_bytes());
        b.extend(0i64.to_be_bytes());
        b.push(b'x');
        b.extend(0u16.to_be_bytes());
        assert!(read_bundle(&b, &dst, &Limits::project()).is_err());
        assert!(!dst.parent().unwrap().join("escape.txt").exists());
        assert!(read_bundle(b"junk", &dst, &Limits::project()).is_err());
        assert!(read_bundle(&b[..b.len() - 5], &dst, &Limits::project()).is_err(), "truncated bundles fail");
    }
    #[cfg(unix)]
    #[test]
    fn never_writes_through_a_planted_symlink() {
        let (src, dst, outside) = (tmp("sl-src"), tmp("sl-dst"), tmp("sl-out"));
        fs::create_dir_all(src.join("d")).unwrap();
        fs::write(src.join("d/f.txt"), "pwned").unwrap();
        std::os::unix::fs::symlink(&outside, dst.join("d")).unwrap();
        let es = scan(&src, &ScanOpts::default(), &Limits::project()).unwrap();
        assert!(read_bundle(&write_bundle(&src, &es).unwrap(), &dst, &Limits::project()).is_err());
        assert!(!outside.join("f.txt").exists());
    }
    #[test]
    fn size_limits_apply_while_reading() {
        let (src, dst) = (tmp("lim-src"), tmp("lim-dst"));
        fs::write(src.join("a"), vec![0u8; 100]).unwrap();
        let es = scan(&src, &ScanOpts::default(), &Limits::project()).unwrap();
        let tiny = Limits { max_file: 10, max_total: 1000, max_files: 10 };
        assert!(read_bundle(&write_bundle(&src, &es).unwrap(), &dst, &tiny).is_err());
        assert!(scan(&src, &ScanOpts::default(), &tiny).is_err());
    }
}
