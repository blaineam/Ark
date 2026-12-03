//! Just enough HTTP/1.1 for the cluster protocol: one request per connection, Content-Length bodies,
//! no TLS (run nodes on a private network such as Tailscale or WireGuard; see the README).

use crate::util::{fail, Error, Result};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

pub struct Req {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

/// Read the request line and headers only. Returns the request (empty body), the declared body
/// length and any body bytes that arrived with the headers, so the caller can authenticate BEFORE
/// accepting a large body.
pub fn read_head(s: &mut TcpStream) -> Result<(Req, usize, Vec<u8>)> {
    s.set_read_timeout(Some(Duration::from_secs(30)))?;
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if buf.len() > 64 * 1024 {
            return fail("headers too large");
        }
        let n = s.read(&mut tmp)?;
        if n == 0 {
            return fail("connection closed");
        }
        buf.extend_from_slice(&tmp[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let mut lines = head.lines();
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let (method, path) = (first.next().unwrap_or("").to_string(), first.next().unwrap_or("").to_string());
    let headers: HashMap<String, String> = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_string())).collect();
    let len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    Ok((Req { method, path, headers, body: Vec::new() }, len, buf[header_end + 4..].to_vec()))
}

/// Read the rest of a body whose length was declared in the head.
pub fn read_body(s: &mut TcpStream, mut body: Vec<u8>, len: usize, max_body: usize) -> Result<Vec<u8>> {
    if len > max_body {
        return fail("body too large");
    }
    let mut tmp = [0u8; 64 * 1024];
    while body.len() < len {
        let n = s.read(&mut tmp)?;
        if n == 0 {
            return fail("body truncated");
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(len);
    Ok(body)
}

/// Read one whole request. Rejects oversized headers and bodies.
pub fn read_request(s: &mut TcpStream, max_body: usize) -> Result<Req> {
    let (mut req, len, extra) = read_head(s)?;
    req.body = read_body(s, extra, len, max_body)?;
    Ok(req)
}

pub fn respond(s: &mut TcpStream, code: u16, ctype: &str, body: &[u8]) {
    let reason = match code {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        413 => "Payload Too Large",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let _ = write!(s, "HTTP/1.1 {code} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
    let _ = s.write_all(body);
}

/// Constant-time comparison so a token cannot be guessed byte by byte from response timing.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = (a.len() ^ b.len()) as u8;
    for i in 0..a.len().max(b.len()) {
        diff |= a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0);
    }
    diff == 0
}

/// `http://host:port/path` → (host:port, /path)
pub fn parse_url(url: &str) -> Result<(String, String)> {
    let rest = url.strip_prefix("http://").ok_or_else(|| Error::Msg(format!("`{url}`: only http:// is supported (use a private network such as Tailscale)")))?;
    let (hp, path) = rest.split_once('/').map(|(h, p)| (h, format!("/{p}"))).unwrap_or((rest, "/".into()));
    if hp.is_empty() {
        return fail(format!("`{url}` has no host"));
    }
    Ok((if hp.contains(':') { hp.to_string() } else { format!("{hp}:80") }, path))
}

pub fn request(method: &str, base: &str, path: &str, token: &str, body: Option<&[u8]>, timeout: Duration) -> Result<(u16, Vec<u8>)> {
    let (hp, prefix) = parse_url(base)?;
    let addr = hp.to_socket_addrs()?.next().ok_or_else(|| Error::Msg(format!("cannot resolve {hp}")))?;
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(5)).map_err(|e| Error::Msg(format!("{hp}: {e}")))?;
    s.set_read_timeout(Some(timeout))?;
    s.set_write_timeout(Some(Duration::from_secs(if body.map(|b| b.len()).unwrap_or(0) > 1 << 20 { 900 } else { 30 })))?;
    let body = body.unwrap_or(&[]);
    let full = format!("{}{}", prefix.trim_end_matches('/'), path);
    write!(s, "{method} {full} HTTP/1.1\r\nHost: {hp}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len())?;
    s.write_all(body)?;
    let mut all = Vec::new();
    s.read_to_end(&mut all).map_err(|e| Error::Msg(format!("{hp}: {e}")))?;
    let split = all.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| Error::Msg(format!("{hp}: malformed response")))?;
    let status: u16 = String::from_utf8_lossy(&all[..split]).split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    Ok((status, all[split + 4..].to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    #[test]
    fn urls_parse() {
        assert_eq!(parse_url("http://10.0.0.5:7878").unwrap(), ("10.0.0.5:7878".into(), "/".into()));
        assert_eq!(parse_url("http://nas/x").unwrap(), ("nas:80".into(), "/x".into()));
        assert!(parse_url("https://nas").is_err());
        assert!(parse_url("http://").is_err());
    }
    #[test]
    fn constant_time_compare() {
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"abcd"));
        assert!(!ct_eq(b"", b"x"));
    }
    #[test]
    fn client_and_server_round_trip() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let r = read_request(&mut s, 1024).unwrap();
            assert_eq!((r.method.as_str(), r.path.as_str()), ("POST", "/v1/x"));
            assert_eq!(r.headers["authorization"], "Bearer tok");
            respond(&mut s, 200, "application/json", &r.body);
        });
        let (code, body) = request("POST", &format!("http://127.0.0.1:{port}"), "/v1/x", "tok", Some(b"{\"a\":1}"), Duration::from_secs(5)).unwrap();
        t.join().unwrap();
        assert_eq!((code, body.as_slice()), (200, &b"{\"a\":1}"[..]));
    }
    #[test]
    fn oversized_body_is_refused() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || read_request(&mut l.accept().unwrap().0, 4).is_err());
        let _ = request("POST", &format!("http://127.0.0.1:{port}"), "/", "t", Some(b"0123456789"), Duration::from_secs(2));
        assert!(t.join().unwrap());
    }
}
