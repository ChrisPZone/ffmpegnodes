//! After a job: `.part` files (written first, renamed on success, deleted on failure) and the
//! source file's dates on the written file.

use std::fs::{File, FileTimes};
use std::path::Path;

/// Only files named like `partFilePath` in src/model/partFile.ts: `<name>.part.<ext>` or `<name>.part`.
pub fn is_part_file(p: &str) -> bool {
    let name = Path::new(p).file_name().and_then(|n| n.to_str()).unwrap_or("");
    let stem = match name.rfind('.') {
        Some(i) if name[..i].ends_with(".part") => &name[..i],
        _ => name,
    };
    stem.ends_with(".part") && stem.len() > ".part".len()
}

fn rename_part(part: &str, path: &str) -> Result<(), String> {
    if !is_part_file(part) {
        return Err(format!("not a .part file: {part}"));
    }
    // replaces an existing file, also on Windows
    std::fs::rename(part, path).map_err(|e| format!("Could not rename {part} to {path}: {e}"))
}

/// Renames a finished job's `.part` file to its final name.
#[tauri::command]
pub fn finish_part_file(part: String, path: String) -> Result<(), String> {
    rename_part(&part, &path)
}

/// Deletes the `.part` files of a failed job; missing ones are fine.
#[tauri::command]
pub fn remove_part_files(paths: Vec<String>) -> Result<(), String> {
    for p in paths {
        if !is_part_file(&p) {
            return Err(format!("not a .part file: {p}"));
        }
        match std::fs::remove_file(&p) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Could not delete {p}: {e}")),
        }
    }
    Ok(())
}

fn copy_dates(from: &str, to: &str) -> Result<(), String> {
    let meta = std::fs::metadata(from).map_err(|e| format!("{from}: {e}"))?;
    let mut times = FileTimes::new();
    if let Ok(t) = meta.modified() {
        times = times.set_modified(t);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTimesExt;
        if let Ok(t) = meta.created() {
            times = times.set_created(t);
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::FileTimesExt;
        if let Ok(t) = meta.created() {
            times = times.set_created(t);
        }
    }
    let file = File::options().write(true).open(to).map_err(|e| format!("{to}: {e}"))?;
    file.set_times(times).map_err(|e| format!("{to}: {e}"))
}

/// Gives `to` the modified date of `from`, and its created date on Windows and macOS (Linux can't set one).
#[tauri::command]
pub fn copy_file_dates(from: String, to: String) -> Result<(), String> {
    copy_dates(&from, &to)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("ffmpegnodes-outputs-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn knows_part_files() {
        assert!(is_part_file("C:/v/movie.part.mkv"));
        assert!(is_part_file("/v/movie.part"));
        assert!(is_part_file("/v/a.b.part.mp4"));
        assert!(!is_part_file("/v/movie.mkv"));
        assert!(!is_part_file("/v/.part.mkv"));
        assert!(!is_part_file("/v/movie.partial.mkv"));
    }

    #[test]
    fn renames_over_an_existing_file() {
        let d = tmp("rename");
        let part = d.join("a.part.mkv");
        let path = d.join("a.mkv");
        std::fs::write(&part, b"new").unwrap();
        std::fs::write(&path, b"old").unwrap();
        rename_part(part.to_str().unwrap(), path.to_str().unwrap()).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        assert!(!part.exists());
        // only .part files
        std::fs::write(&part, b"x").unwrap();
        assert!(rename_part(path.to_str().unwrap(), part.to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn removes_part_files_only() {
        let d = tmp("remove");
        let part = d.join("a.part.mkv");
        let keep = d.join("a.mkv");
        std::fs::write(&part, b"x").unwrap();
        std::fs::write(&keep, b"x").unwrap();
        let missing = d.join("b.part.mkv");
        remove_part_files(vec![part.to_string_lossy().into(), missing.to_string_lossy().into()]).unwrap();
        assert!(!part.exists());
        assert!(remove_part_files(vec![keep.to_string_lossy().into()]).is_err());
        assert!(keep.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn copies_the_modified_date() {
        let d = tmp("dates");
        let from = d.join("src.mts");
        let to = d.join("out.mkv");
        std::fs::write(&from, b"x").unwrap();
        std::fs::write(&to, b"y").unwrap();
        let old = SystemTime::now() - Duration::from_secs(86400 * 400);
        File::options().write(true).open(&from).unwrap().set_times(FileTimes::new().set_modified(old)).unwrap();
        copy_dates(from.to_str().unwrap(), to.to_str().unwrap()).unwrap();
        let a = std::fs::metadata(&from).unwrap().modified().unwrap();
        let b = std::fs::metadata(&to).unwrap().modified().unwrap();
        assert_eq!(a, b);
        #[cfg(any(windows, target_os = "macos"))]
        assert_eq!(std::fs::metadata(&from).unwrap().created().unwrap(), std::fs::metadata(&to).unwrap().created().unwrap());
        assert!(copy_dates(d.join("missing").to_str().unwrap(), to.to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
