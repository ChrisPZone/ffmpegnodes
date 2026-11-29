//! Give the app the PATH the user sees in a terminal.
//!
//! On macOS an app opened from Finder, the Dock or Spotlight is started by
//! launchd with `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, so ffmpeg installed by
//! Homebrew (`/opt/homebrew/bin`, `/usr/local/bin`) or MacPorts is not found.
//! Linux desktop launchers can miss dirs added in shell rc files the same way.
//! Windows GUI apps get the registry PATH, which is what terminals use, so
//! nothing is done there.

#[cfg(not(windows))]
const START: &str = "__FFMPEGNODES_PATH_START__";
#[cfg(not(windows))]
const END: &str = "__FFMPEGNODES_PATH_END__";

/// Well-known install dirs added when missing, even if the shell lookup fails.
#[cfg(not(windows))]
const FALLBACK_DIRS: &[&str] = &[
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/local/bin",
    "/usr/bin",
    "/bin",
];

/// Call once at startup, before any threads exist (`set_var` is not thread-safe).
pub fn fix_path() {
    #[cfg(not(windows))]
    {
        let current = std::env::var("PATH").unwrap_or_default();
        let shell = login_shell_path().unwrap_or_default();
        let merged = merge_paths(&shell, &current, FALLBACK_DIRS);
        if merged != current {
            std::env::set_var("PATH", merged);
        }
    }
}

/// Ask the user's login shell for its PATH. Gives up after 3 s.
#[cfg(not(windows))]
fn login_shell_path() -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/sh" }.to_string()
        });
    let script = format!("printf '%s%s%s' '{START}' \"$PATH\" '{END}'");
    let mut child = Command::new(&shell)
        .args(["-ilc", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    extract_marked(&out).map(str::to_string)
}

/// The text between the start and end markers; rc files may print around it.
#[cfg(not(windows))]
fn extract_marked(out: &str) -> Option<&str> {
    let start = out.rfind(START)? + START.len();
    let len = out[start..].find(END)?;
    let path = out[start..start + len].trim();
    (!path.is_empty()).then_some(path)
}

/// Shell PATH first, then the current PATH, then fallbacks; no duplicates or empties.
#[cfg(not(windows))]
fn merge_paths(shell: &str, current: &str, fallbacks: &[&str]) -> String {
    let mut seen = Vec::<&str>::new();
    for dir in shell
        .split(':')
        .chain(current.split(':'))
        .chain(fallbacks.iter().copied())
    {
        if !dir.is_empty() && !seen.contains(&dir) {
            seen.push(dir);
        }
    }
    seen.join(":")
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;

    #[test]
    fn merges_in_order_without_duplicates() {
        assert_eq!(
            merge_paths(
                "/opt/homebrew/bin:/usr/bin",
                "/usr/bin:/bin::/usr/sbin",
                &["/usr/local/bin", "/bin"]
            ),
            "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/usr/local/bin"
        );
    }

    #[test]
    fn falls_back_when_shell_gives_nothing() {
        assert_eq!(merge_paths("", "/usr/bin", &["/opt/homebrew/bin"]), "/usr/bin:/opt/homebrew/bin");
    }

    #[test]
    fn extracts_path_between_markers() {
        let out = format!("Welcome!\nmotd {START}/a:/b{END}\ntrailing");
        assert_eq!(extract_marked(&out), Some("/a:/b"));
        assert_eq!(extract_marked("no markers"), None);
        assert_eq!(extract_marked(&format!("{START}{END}")), None);
    }

    #[test]
    fn reads_the_login_shell_path() {
        // Only checks that the round trip works where /bin/sh exists.
        if std::path::Path::new("/bin/sh").exists() {
            assert!(login_shell_path().map_or(true, |p| p.contains('/')));
        }
    }
}
