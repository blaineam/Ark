//! The few places Hank touches the OS directly, so the rest of the code is portable.

/// Is a process with this pid running?
#[cfg(unix)]
pub fn pid_alive(pid: i32) -> bool {
    // SAFETY: signal 0 only probes for existence.
    let r = unsafe { libc::kill(pid, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}
#[cfg(windows)]
pub fn pid_alive(pid: i32) -> bool {
    std::process::Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().map(|o| String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\""))).unwrap_or(false)
}

/// Last resort for a process Hank started that ignored a polite request.
#[cfg(unix)]
pub fn kill_pid(pid: i32) {
    // SAFETY: only used on a QEMU/helper Hank itself launched.
    unsafe { libc::kill(pid, libc::SIGKILL) };
}
#[cfg(windows)]
pub fn kill_pid(pid: i32) {
    let _ = std::process::Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).output();
}

/// 1-minute load average. Windows has no equivalent, so the load gate is inactive there (0.0).
#[cfg(unix)]
pub fn load1() -> f64 {
    let mut a = [0f64; 3];
    // SAFETY: a has room for 3 samples.
    let n = unsafe { libc::getloadavg(a.as_mut_ptr(), 3) };
    if n < 1 { 0.0 } else { a[0] }
}
#[cfg(windows)]
pub fn load1() -> f64 {
    0.0
}

/// Start a child in its own process group (unix) so it outlives Hank and Ctrl-C.
pub fn detach(cmd: &mut std::process::Command) {
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(cmd, 0);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0000_0200 | 0x0800_0000); // NEW_PROCESS_GROUP | NO_WINDOW
    }
}

/// Kill a child started with `detach` and everything it spawned.
#[cfg(unix)]
pub fn kill_group(pid: i32) {
    // SAFETY: negative pid signals the process group Hank created for that job.
    unsafe { libc::kill(-pid, libc::SIGKILL) };
}
#[cfg(windows)]
pub fn kill_group(pid: i32) {
    let _ = std::process::Command::new("taskkill").args(["/F", "/T", "/PID", &pid.to_string()]).output();
}
