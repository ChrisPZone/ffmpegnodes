//! "Ask AI…": one HTTP request to the AI service set up by the user, and its token.
//!
//! The token stays on this side. It is stored in the system keychain per server (scheme, host and
//! port), and a request looks it up by the server it goes to, so a token saved for one service is
//! never sent to another. Redirects are not followed for the same reason.

use std::collections::HashMap;
use std::future::Future;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::sync::oneshot;

const SERVICE: &str = "ffmpegnodes";
/// Local models on a CPU can take minutes for one answer.
const TIMEOUT: Duration = Duration::from_secs(600);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_BYTES: usize = 8 * 1024 * 1024;
const ANTHROPIC_VERSION: &str = "2026-10-21";

/// How the service expects its token.
#[derive(Clone, Copy, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Anthropic,
    Openai,
}

#[derive(Serialize, Debug)]
pub struct AiResponse {
    status: u16,
    body: String,
}

/// Running requests by the frontend's id, and tokens the keychain would not take (until the app closes).
#[derive(Default, Clone)]
pub struct Ai {
    running: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
    session: Arc<Mutex<HashMap<String, String>>>,
}

fn parse_url(url: &str) -> Result<Url, String> {
    let u = Url::parse(url.trim()).map_err(|_| format!("Not a valid address: {url}"))?;
    if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() {
        return Err("The address must start with https:// or http://.".into());
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("Put the token in its own field, not in the address.".into());
    }
    Ok(u)
}

/// `https://api.example.com/v1/x` → `https://api.example.com`: what a token is stored under.
fn server_of(url: &str) -> Result<String, String> {
    Ok(parse_url(url)?.origin().ascii_serialization())
}

fn entry(server: &str) -> keyring::Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, server)
}

impl Ai {
    /// Stores the token; false when the keychain is not available and it is only kept in memory.
    fn set_token(&self, server: &str, token: &str) -> bool {
        let mut session = self.session.lock().unwrap();
        if entry(server).and_then(|e| e.set_password(token)).is_ok() {
            session.remove(server);
            return true;
        }
        session.insert(server.to_string(), token.to_string());
        false
    }

    fn remove_token(&self, server: &str) -> Result<(), String> {
        let in_session = self.session.lock().unwrap().remove(server).is_some();
        match entry(server).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            // the keychain didn't take it in the first place
            Err(_) if in_session => Ok(()),
            Err(e) => Err(format!("Could not remove the token from the keychain: {e}")),
        }
    }

    fn token(&self, server: &str) -> Option<String> {
        if let Some(t) = self.session.lock().unwrap().get(server) {
            return Some(t.clone());
        }
        entry(server).and_then(|e| e.get_password()).ok()
    }

    /// Runs `work`; "cancelled" when `cancel(id)` is called meanwhile.
    async fn cancellable<T>(&self, id: &str, work: impl Future<Output = Result<T, String>>) -> Result<T, String> {
        let (tx, rx) = oneshot::channel();
        // a newer request with the same id drops the old sender, which cancels that one
        self.running.lock().unwrap().insert(id.to_string(), tx);
        let result = tokio::select! {
            // cancel() took the map entry, or a newer request owns it now
            _ = rx => return Err("cancelled".into()),
            r = work => r,
        };
        self.running.lock().unwrap().remove(id);
        result
    }

    fn cancel(&self, id: &str) {
        if let Some(tx) = self.running.lock().unwrap().remove(id) {
            let _ = tx.send(());
        }
    }
}

fn headers(protocol: Protocol, token: Option<&str>) -> Result<HeaderMap, String> {
    let mut h = HeaderMap::new();
    h.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if protocol == Protocol::Anthropic {
        h.insert("anthropic-version", HeaderValue::from_static(ANTHROPIC_VERSION));
    }
    if let Some(t) = token.map(str::trim).filter(|t| !t.is_empty()) {
        let (name, value) = match protocol {
            Protocol::Anthropic => (reqwest::header::HeaderName::from_static("x-api-key"), t.to_string()),
            Protocol::Openai => (AUTHORIZATION, format!("Bearer {t}")),
        };
        let mut value = HeaderValue::from_str(&value).map_err(|_| "The token has characters that can't be sent.".to_string())?;
        value.set_sensitive(true);
        h.insert(name, value);
    }
    Ok(h)
}

async fn send(url: Url, protocol: Protocol, body: Option<String>, token: Option<String>, timeout: Duration) -> Result<AiResponse, String> {
    // reqwest is built without a TLS provider (like the updater's); Err means one is installed already
    let _ = rustls::crypto::ring::default_provider().install_default();
    let host = url.host_str().unwrap_or_default().to_string();
    let mut client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(timeout)
        .tcp_keepalive(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("ffmpegnodes");
    if is_local(&host) {
        // reqwest would send these to a system proxy as well, unencrypted
        client = client.no_proxy();
    }
    let client = client.build().map_err(|e| e.to_string())?;
    let failed = |e: reqwest::Error| {
        if e.is_connect() {
            format!("Could not connect to {host}. Check the address{}.", if is_local(&host) { " and that the server is running" } else { " and your internet connection" })
        } else if e.is_timeout() {
            format!("No answer from {host} after {} minutes.", timeout.as_secs().div_ceil(60))
        } else {
            format!("The request to {host} failed: {}", e.without_url())
        }
    };
    let req = match body {
        Some(b) => client.post(url).body(b),
        None => client.get(url),
    };
    let mut res = req.headers(headers(protocol, token.as_deref())?).send().await.map_err(failed)?;
    let status = res.status().as_u16();
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(failed)? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() > MAX_BYTES {
            return Err("The answer is too large.".into());
        }
    }
    Ok(AiResponse { status, body: String::from_utf8_lossy(&bytes).into_owned() })
}

/// This computer or the local network.
fn is_local(host: &str) -> bool {
    match host.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
        Err(_) => !host.contains('.') || host.ends_with(".local"),
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    // the keychain can wait for the user to unlock it
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

/// Whether a token is stored for the server of `url`. The token itself never goes to the frontend.
#[tauri::command]
pub async fn ai_has_token(ai: State<'_, Ai>, url: String) -> Result<bool, String> {
    let (ai, server) = (ai.inner().clone(), server_of(&url)?);
    blocking(move || ai.token(&server).is_some()).await
}

/// Stores the token for the server of `url`, an empty one removes it. False: only kept until the app closes.
#[tauri::command]
pub async fn ai_set_token(ai: State<'_, Ai>, url: String, token: String) -> Result<bool, String> {
    let (ai, server) = (ai.inner().clone(), server_of(&url)?);
    blocking(move || {
        let token = token.trim();
        if token.is_empty() {
            return ai.remove_token(&server).map(|()| true);
        }
        Ok(ai.set_token(&server, token))
    })
    .await?
}

/// POST with a body, GET without. `token` is one typed in the setup but not saved yet.
#[tauri::command]
pub async fn ai_request(ai: State<'_, Ai>, id: String, url: String, protocol: Protocol, body: Option<String>, token: Option<String>) -> Result<AiResponse, String> {
    let ai = ai.inner().clone();
    let (target, server) = (parse_url(&url)?, server_of(&url)?);
    // the keychain can wait for the user, so Stop has to work there too
    ai.cancellable(&id, async {
        let token = match token.filter(|t| !t.trim().is_empty()) {
            Some(t) => Some(t),
            None => {
                let ai = ai.clone();
                blocking(move || ai.token(&server)).await?
            }
        };
        send(target, protocol, body, token, TIMEOUT).await
    })
    .await
}

#[tauri::command]
pub fn ai_cancel(ai: State<'_, Ai>, id: String) {
    ai.cancel(&id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    /// Answers one request with `response` (none: keeps the connection open) and hands out what it received.
    fn server(response: Option<&'static str>) -> (Url, mpsc::Receiver<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/v1/x", l.local_addr().unwrap())).unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut got = String::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = s.read(&mut buf).unwrap_or(0);
                got.push_str(&String::from_utf8_lossy(&buf[..n]));
                let complete = got.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                    let len = head.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length: ").and_then(|v| v.parse().ok())).unwrap_or(0);
                    body.len() >= len
                });
                if complete || n == 0 {
                    break;
                }
            }
            tx.send(got).unwrap();
            match response {
                Some(r) => s.write_all(r.as_bytes()).unwrap(),
                None => thread::sleep(Duration::from_secs(5)),
            }
        });
        (url, rx)
    }

    fn run<T>(f: impl std::future::Future<Output = T>) -> T {
        tauri::async_runtime::block_on(f)
    }

    const OK: &str = "HTTP/1.1 200 OK\r\ncontent-length: 11\r\nconnection: close\r\n\r\n{\"ok\":true}";

    #[test]
    fn stores_tokens_per_server() {
        assert_eq!(server_of("https://api.example.com/v1/messages").unwrap(), "https://api.example.com");
        assert_eq!(server_of(" HTTPS://API.example.com:443 ").unwrap(), "https://api.example.com");
        assert_eq!(server_of("http://localhost:11434/v1").unwrap(), "http://localhost:11434");
        assert_ne!(server_of("http://api.example.com").unwrap(), server_of("https://api.example.com").unwrap());
        for bad in ["", "api.example.com", "file:///c:/x", "https://me:secret@api.example.com"] {
            assert!(server_of(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn knows_local_hosts() {
        for h in ["localhost", "127.0.0.1", "[::1]", "192.168.1.5", "10.0.0.2", "nas", "nas.local", "[fd00::1]", "[fe80::1]"] {
            assert!(is_local(h), "{h}");
        }
        for h in ["api.example.com", "8.8.8.8", "172.32.0.1", "[2001:db8::1]"] {
            assert!(!is_local(h), "{h}");
        }
    }

    /// Stop also works before the request is sent, e.g. while the keychain asks to be unlocked.
    #[test]
    fn cancels_any_step() {
        let ai = Ai::default();
        let other = ai.clone();
        let h = thread::spawn(move || run(other.cancellable("k", std::future::pending::<Result<(), String>>())));
        while !ai.running.lock().unwrap().contains_key("k") {
            thread::sleep(Duration::from_millis(5));
        }
        ai.cancel("k");
        assert_eq!(h.join().unwrap().unwrap_err(), "cancelled");
    }

    #[test]
    fn sends_the_token_the_way_each_service_wants_it() {
        let ai = Ai::default();
        let (url, got) = server(Some(OK));
        let r = run(ai.cancellable("a", send(url, Protocol::Anthropic, Some("{\"m\":1}".into()), Some(" key-1 ".into()), TIMEOUT))).unwrap();
        assert_eq!((r.status, r.body.as_str()), (200, "{\"ok\":true}"));
        let g = got.recv().unwrap().to_lowercase();
        assert!(g.starts_with("post /v1/x "), "{g}");
        assert!(g.contains("x-api-key: key-1\r\n") && g.contains("anthropic-version: 2026-10-21\r\n") && !g.contains("authorization:"), "{g}");
        assert!(g.ends_with("{\"m\":1}"), "{g}");

        let (url, got) = server(Some(OK));
        run(ai.cancellable("a", send(url, Protocol::Openai, None, Some("key-2".into()), TIMEOUT))).unwrap();
        let g = got.recv().unwrap().to_lowercase();
        assert!(g.starts_with("get /v1/x ") && g.contains("authorization: bearer key-2\r\n") && !g.contains("x-api-key"), "{g}");

        // local servers need none
        let (url, got) = server(Some(OK));
        run(ai.cancellable("a", send(url, Protocol::Openai, None, None, TIMEOUT))).unwrap();
        assert!(!got.recv().unwrap().to_lowercase().contains("authorization"));
        assert!(ai.running.lock().unwrap().is_empty());
    }

    #[test]
    fn hands_out_errors_and_does_not_follow_redirects() {
        let ai = Ai::default();
        let (url, _got) = server(Some("HTTP/1.1 401 Unauthorized\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"));
        assert_eq!(run(ai.cancellable("a", send(url, Protocol::Openai, None, None, TIMEOUT))).unwrap().status, 401);

        let (url, _got) = server(Some("HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:1/\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"));
        assert_eq!(run(ai.cancellable("a", send(url, Protocol::Anthropic, None, Some("k".into()), TIMEOUT))).unwrap().status, 302);

        // a port nobody listens on
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let free = Url::parse(&format!("http://{}/", l.local_addr().unwrap())).unwrap();
        drop(l);
        let e = run(ai.cancellable("a", send(free, Protocol::Openai, None, Some("secret".into()), TIMEOUT))).unwrap_err();
        assert!(e.starts_with("Could not connect to 127.0.0.1") && !e.contains("secret"), "{e}");
    }

    #[test]
    fn cancels_and_times_out() {
        let ai = Ai::default();
        let (url, got) = server(None);
        let other = ai.clone();
        let h = thread::spawn(move || run(other.cancellable("a", send(url, Protocol::Openai, None, None, TIMEOUT))));
        got.recv().unwrap();
        ai.cancel("a");
        assert_eq!(h.join().unwrap().unwrap_err(), "cancelled");
        assert!(ai.running.lock().unwrap().is_empty());

        // a newer request with the same id replaces the running one and stays cancellable
        let (url, got) = server(None);
        let other = ai.clone();
        let old = thread::spawn(move || run(other.cancellable("b", send(url, Protocol::Openai, None, None, TIMEOUT))));
        got.recv().unwrap();
        let (url, got) = server(None);
        let other = ai.clone();
        let new = thread::spawn(move || run(other.cancellable("b", send(url, Protocol::Openai, None, None, TIMEOUT))));
        assert_eq!(old.join().unwrap().unwrap_err(), "cancelled");
        got.recv().unwrap();
        ai.cancel("b");
        assert_eq!(new.join().unwrap().unwrap_err(), "cancelled");

        let (url, _got) = server(None);
        assert!(run(ai.cancellable("a", send(url, Protocol::Openai, None, None, Duration::from_millis(300)))).unwrap_err().starts_with("No answer from"));
    }

    /// Real keychain, with an entry of its own that it deletes: cargo test keychain -- --ignored
    #[test]
    #[ignore]
    fn round_trips_through_the_keychain() {
        let server = "https://test.ffmpegnodes.invalid";
        let ai = Ai::default();
        assert!(ai.set_token(server, "test-token"));
        // another instance: not from memory
        let read = Ai::default().token(server);
        ai.remove_token(server).unwrap();
        assert_eq!(read.as_deref(), Some("test-token"));
        assert_eq!(ai.token(server), None);
        ai.remove_token(server).unwrap();
    }
}
