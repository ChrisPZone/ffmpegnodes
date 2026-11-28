//! Preview frames: run an ffmpeg command that writes one image to stdout and hand the
//! bytes to the frontend as a raw IPC response (no temp files). A newer render with the
//! same key, or `cancel_frame`, kills the running one.

use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::State;

use crate::ffmpeg::{command, exe};

const TIMEOUT: Duration = Duration::from_secs(30);
/// Far above any real frame (an 8K RGBA PNG is ~130 MB uncompressed).
const MAX_BYTES: u64 = 256 * 1024 * 1024;

struct Running {
    id: u64,
    child: Arc<Mutex<Child>>,
    cancelled: Arc<AtomicBool>,
}

/// Running preview renders, keyed by the frontend's `window:node` key.
#[derive(Default, Clone)]
pub struct Previews(Arc<Mutex<HashMap<String, Running>>>);

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

impl Previews {
    fn cancel(&self, key: &str) {
        if let Some(r) = self.0.lock().unwrap().remove(key) {
            r.cancelled.store(true, Ordering::SeqCst);
            let _ = r.child.lock().unwrap().kill();
        }
    }
}

/// Runs `ff args…`, returns its stdout. `previews`/`key` register the process so it can be cancelled.
pub fn render(ff: &str, args: &[String], previews: &Previews, key: &str, timeout: Duration) -> Result<Vec<u8>, String> {
    previews.cancel(key);
    let mut child = command(ff)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not start '{ff}': {e}. Install ffmpeg or set its path in Settings."))?;
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let overflow = Arc::new(AtomicBool::new(false));
    let out_thread = {
        let overflow = overflow.clone();
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = (&mut stdout).take(MAX_BYTES + 1).read_to_end(&mut buf);
            if buf.len() as u64 > MAX_BYTES {
                overflow.store(true, Ordering::SeqCst);
            }
            buf
        })
    };
    let err_thread = thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        s
    });

    let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
    let child = Arc::new(Mutex::new(child));
    let cancelled = Arc::new(AtomicBool::new(false));
    previews.0.lock().unwrap().insert(key.to_string(), Running { id, child: child.clone(), cancelled: cancelled.clone() });

    let start = Instant::now();
    let mut timed_out = false;
    let status = loop {
        if let Some(st) = child.lock().unwrap().try_wait().map_err(|e| e.to_string())? {
            break Some(st);
        }
        if overflow.load(Ordering::SeqCst) || start.elapsed() > timeout {
            timed_out = !overflow.load(Ordering::SeqCst);
            let mut c = child.lock().unwrap();
            let _ = c.kill();
            let _ = c.wait();
            break None;
        }
        thread::sleep(Duration::from_millis(15));
    };
    {
        let mut map = previews.0.lock().unwrap();
        if map.get(key).map(|r| r.id) == Some(id) {
            map.remove(key);
        }
    }
    let bytes = out_thread.join().unwrap_or_default();
    let log = err_thread.join().unwrap_or_default();

    if cancelled.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    if overflow.load(Ordering::SeqCst) {
        return Err("The frame is too large.".into());
    }
    if timed_out {
        return Err(format!("No frame after {} s.", timeout.as_secs()));
    }
    let tail = last_lines(&log, 4);
    match status {
        Some(st) if st.success() && !bytes.is_empty() => Ok(bytes),
        Some(st) if st.success() => Err(if tail.is_empty() { "No frame at this time.".into() } else { tail }),
        _ => Err(if tail.is_empty() { "ffmpeg failed.".into() } else { tail }),
    }
}

fn last_lines(s: &str, n: usize) -> String {
    let lines: Vec<&str> = s.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

#[tauri::command]
pub async fn render_frame(
    previews: State<'_, Previews>,
    key: String,
    args: Vec<String>,
    ffmpeg_path: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    let previews = previews.inner().clone();
    let ff = exe(&ffmpeg_path, "ffmpeg");
    let bytes = tauri::async_runtime::spawn_blocking(move || render(&ff, &args, &previews, &key, TIMEOUT))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn cancel_frame(previews: State<'_, Previews>, key: String) -> Result<(), String> {
    previews.cancel(&key);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_size(b: &[u8]) -> (u32, u32) {
        assert_eq!(&b[..8], b"\x89PNG\r\n\x1a\n", "not a PNG");
        let be = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
        (be(16), be(20))
    }

    fn args(s: &str) -> Vec<String> {
        s.split(' ').map(String::from).collect()
    }

    #[test]
    fn keeps_the_last_lines() {
        assert_eq!(last_lines("a\n\nb\n c \nd\n", 2), "c\nd");
        assert_eq!(last_lines("", 3), "");
    }

    /// Real ffmpeg (opt-in): FFMPEG_E2E=1 cargo test
    #[test]
    fn renders_and_cancels_a_frame() {
        if std::env::var("FFMPEG_E2E").is_err() {
            return;
        }
        let p = Previews::default();
        let a = args("-v error -nostdin -f lavfi -i testsrc2=size=320x240:rate=25 -vf scale=160:-2 -frames:v 1 -c:v png -f image2pipe pipe:1");
        let b = render("ffmpeg", &a, &p, "w:n1", TIMEOUT).unwrap();
        assert_eq!(png_size(&b), (160, 120));
        assert!(p.0.lock().unwrap().is_empty());

        // an error comes back with ffmpeg's message
        let bad = args("-v error -nostdin -f lavfi -i nosuchsource -frames:v 1 -f image2pipe pipe:1");
        assert!(!render("ffmpeg", &bad, &p, "w:n1", TIMEOUT).unwrap_err().is_empty());

        // a never-ending render is cancelled by key
        let slow = args("-v error -nostdin -re -f lavfi -i testsrc2=rate=1 -vf select=gte(t\\,60) -frames:v 1 -c:v png -f image2pipe pipe:1");
        let p2 = p.clone();
        let h = thread::spawn(move || render("ffmpeg", &slow, &p2, "w:n2", TIMEOUT));
        let t = Instant::now();
        while !p.0.lock().unwrap().contains_key("w:n2") && t.elapsed() < Duration::from_secs(5) {
            thread::sleep(Duration::from_millis(10));
        }
        p.cancel("w:n2");
        assert_eq!(h.join().unwrap().unwrap_err(), "cancelled");

        // and times out on its own
        let slow = args("-v error -nostdin -re -f lavfi -i testsrc2=rate=1 -vf select=gte(t\\,60) -frames:v 1 -c:v png -f image2pipe pipe:1");
        assert!(render("ffmpeg", &slow, &p, "w:n3", Duration::from_millis(500)).unwrap_err().starts_with("No frame after"));
    }
}
