// Batch lists: the files an Input's batch items (paths and `*` / `?` / `**` patterns) name.

use glob::MatchOptions;
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct BatchFiles {
    /// Files in item order; each pattern's matches sorted, every file once.
    pub files: Vec<String>,
    /// Items that name no file.
    pub unmatched: Vec<String>,
}

/// `*` and `?` make an item a pattern; `[` `]` stay literal (file names like "Movie [2020].mkv").
fn is_pattern(item: &str) -> bool {
    item.contains('*') || item.contains('?')
}

fn escape_brackets(item: &str) -> String {
    let mut s = String::with_capacity(item.len());
    for c in item.chars() {
        match c {
            '[' => s.push_str("[[]"),
            ']' => s.push_str("[]]"),
            _ => s.push(c),
        }
    }
    s
}

/// A `%d` image sequence pattern (`shot_%04d.exr`): kept as it is, ffmpeg reads the frames.
fn is_sequence_pattern(item: &str) -> bool {
    let name = item.rsplit(['/', '\\']).next().unwrap_or(item);
    let b = name.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let mut j = i + 1;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            if j < b.len() && b[j] == b'd' {
                return true;
            }
            if j < b.len() && b[j] == b'%' {
                j += 1;
            }
            i = j;
        } else {
            i += 1;
        }
    }
    false
}

fn key(p: &str) -> String {
    let k = p.replace('\\', "/");
    if cfg!(windows) {
        k.to_lowercase()
    } else {
        k
    }
}

pub fn expand(items: &[String]) -> Result<BatchFiles, String> {
    let opts = MatchOptions { case_sensitive: !cfg!(windows), require_literal_separator: true, require_literal_leading_dot: false };
    let mut seen = HashSet::new();
    let mut out = BatchFiles { files: vec![], unmatched: vec![] };
    for raw in items {
        let item = raw.trim();
        if item.is_empty() {
            continue;
        }
        let mut found: Vec<String> = vec![];
        if is_pattern(item) {
            let paths = glob::glob_with(&escape_brackets(item), opts).map_err(|e| format!("{item}: {e}"))?;
            for p in paths.flatten() {
                if !p.is_file() {
                    continue;
                }
                let s = p.to_string_lossy().into_owned();
                // left behind by a stopped job (HDR10+ temp files, `.part` files)
                if !s.contains(".hdr10plus-tmp") && !crate::outputs::is_part_file(&s) {
                    found.push(s);
                }
            }
            found.sort_by_key(|s| s.to_lowercase());
        } else if is_sequence_pattern(item) || Path::new(item).is_file() {
            found.push(item.to_string());
        }
        if found.is_empty() {
            out.unmatched.push(item.to_string());
        }
        for f in found {
            if seen.insert(key(&f)) {
                out.files.push(f);
            }
        }
    }
    Ok(out)
}

/// The files of a batch list (see `BatchFiles`).
#[tauri::command]
pub async fn expand_batch(items: Vec<String>) -> Result<BatchFiles, String> {
    tauri::async_runtime::spawn_blocking(move || expand(&items)).await.map_err(|e| e.to_string())?
}

/// Whether each path exists (for "skip existing outputs").
#[tauri::command]
pub fn paths_exist(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|p| Path::new(p).exists()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ffmpegnodes-batch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        dir
    }

    fn names(files: &[String]) -> Vec<String> {
        files.iter().map(|f| f.replace('\\', "/").rsplit('/').next().unwrap().to_string()).collect()
    }

    #[test]
    fn expands_patterns_in_item_order() {
        let dir = tmp("glob");
        for n in ["b.mkv", "a.mkv", "c.mp4", "Movie [2020].mkv", "x.hdr10plus-tmp.mkv", "y.part.mkv", "sub/d.mkv"] {
            std::fs::write(dir.join(n), b"x").unwrap();
        }
        let d = dir.to_string_lossy().into_owned();
        let r = expand(&[format!("{d}/c.mp4"), format!("{d}/*.mkv"), format!("{d}/a.mkv"), format!("{d}/*.avi"), format!("{d}/nothere.mkv")]).unwrap();
        assert_eq!(names(&r.files), vec!["c.mp4", "a.mkv", "b.mkv", "Movie [2020].mkv"]);
        assert_eq!(r.unmatched.len(), 2);

        let r = expand(&[format!("{d}/**/*.mkv")]).unwrap();
        assert!(names(&r.files).contains(&"d.mkv".to_string()));
        assert_eq!(r.files.len(), 4);

        // brackets are literal, also in a pattern
        let r = expand(&[format!("{d}/Movie [2020].mkv"), format!("{d}/Movie [20*")]).unwrap();
        assert_eq!(names(&r.files), vec!["Movie [2020].mkv"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn keeps_sequence_patterns() {
        let r = expand(&["C:/shots/shot_%04d.exr".to_string(), "a%%d.png".to_string()]).unwrap();
        assert_eq!(r.files, vec!["C:/shots/shot_%04d.exr"]);
        assert_eq!(r.unmatched, vec!["a%%d.png"]);
    }

    #[test]
    fn reports_existing_paths() {
        let dir = tmp("exist");
        std::fs::write(dir.join("a.mkv"), b"x").unwrap();
        let d = dir.to_string_lossy().into_owned();
        assert_eq!(paths_exist(vec![format!("{d}/a.mkv"), format!("{d}/b.mkv")]), vec![true, false]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
