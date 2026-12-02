//! HDR10+ node: Tauri commands for the steps of a job that are not plain ffmpeg runs.
//!
//! - `hdr10plus_crop`: black bars from sample frames (ffmpeg commands built by the frontend)
//! - `hdr10plus_analyse`: reads every frame of the analysis command, writes the JSON
//! - `hdr10plus_encode`: the same, from the y4m Output of the job's own encode (one decode)
//! - `hdr10plus_inject`: puts the JSON into a video-only MP4, keeping its timestamps
//!
//! Each runs under a step id in the shared job table (`Jobs`), so `cancel_job` stops it.

pub mod crop;
pub mod inject;
pub mod mp4;
pub mod stats;
pub mod y4m;

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::ffmpeg::{command, exe, JobHandle};
use crate::Jobs;

/// A cancellable step that is not a single ffmpeg process.
#[derive(Default)]
pub struct Task {
    cancelled: AtomicBool,
    children: Mutex<Vec<Arc<Mutex<Child>>>>,
}

impl Task {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Ok(cs) = self.children.lock() {
            for c in cs.iter() {
                if let Ok(mut c) = c.lock() {
                    let _ = c.kill();
                }
            }
        }
    }
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
    fn adopt(&self, child: Child) -> Arc<Mutex<Child>> {
        let c = Arc::new(Mutex::new(child));
        if let Ok(mut cs) = self.children.lock() {
            cs.push(c.clone());
        }
        if self.is_cancelled() {
            if let Ok(mut ch) = c.lock() {
                let _ = ch.kill();
            }
        }
        c
    }
}

/// Registers the step in the job table; removes it again when dropped.
struct Registered {
    app: AppHandle,
    id: String,
    task: Arc<Task>,
}

impl Registered {
    fn new(app: &AppHandle, id: &str) -> Result<Self, String> {
        let task = Arc::new(Task::default());
        let state = app.state::<Jobs>();
        let mut map = state.0.lock().map_err(|_| "job table poisoned")?;
        if map.contains_key(id) {
            return Err(format!("step {id} is already running"));
        }
        map.insert(id.to_string(), JobHandle::Task(task.clone()));
        Ok(Registered { app: app.clone(), id: id.to_string(), task })
    }
}

impl Drop for Registered {
    fn drop(&mut self) {
        if let Some(state) = self.app.try_state::<Jobs>() {
            if let Ok(mut map) = state.0.lock() {
                map.remove(&self.id);
            }
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StepProgress {
    job_id: String,
    done: u64,
    total: Option<u64>,
}

fn emit_progress(app: &AppHandle, id: &str, done: u64, total: Option<u64>) {
    let _ = app.emit("step:progress", StepProgress { job_id: id.to_string(), done, total });
}

/// Last lines of a child's stderr, collected in the background.
fn collect_stderr(child: &mut Child) -> Arc<Mutex<VecDeque<String>>> {
    let lines = Arc::new(Mutex::new(VecDeque::new()));
    if let Some(err) = child.stderr.take() {
        let l = lines.clone();
        thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                if let Ok(mut q) = l.lock() {
                    if q.len() == 20 {
                        q.pop_front();
                    }
                    q.push_back(line);
                }
            }
        });
    }
    lines
}

fn stderr_tail(lines: &Arc<Mutex<VecDeque<String>>>) -> String {
    // give the reader thread a moment to see the last lines
    thread::sleep(Duration::from_millis(50));
    lines.lock().map(|q| q.iter().cloned().collect::<Vec<_>>().join("\n")).unwrap_or_default()
}

fn spawn_ffmpeg(task: &Task, ff: &str, args: &[String]) -> Result<(Arc<Mutex<Child>>, Box<dyn Read + Send>, Arc<Mutex<VecDeque<String>>>), String> {
    let mut child = command(ff)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not start '{ff}': {e}"))?;
    let out = child.stdout.take().ok_or("no stdout")?;
    let err = collect_stderr(&mut child);
    Ok((task.adopt(child), Box::new(out), err))
}

fn wait(child: &Arc<Mutex<Child>>) -> Option<std::process::ExitStatus> {
    loop {
        let st = child.lock().ok().and_then(|mut c| c.try_wait().ok()).flatten();
        if st.is_some() {
            return st;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

// ------------------------------------------------------------------ crop

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CropResult {
    pub crop: Option<crop::Crop>,
    pub width: usize,
    pub height: usize,
    pub usable: usize,
    pub sampled: usize,
    pub warning: Option<String>,
}

fn grab_luma(task: &Task, ff: &str, args: &[String]) -> Result<(Vec<u16>, usize, usize), String> {
    let (child, out, err) = spawn_ffmpeg(task, ff, args)?;
    let mut r = y4m::Y4mReader::new(BufReader::new(out)).map_err(|e| {
        wait(&child);
        format!("{e}\n{}", stderr_tail(&err))
    })?;
    let mut buf = Vec::new();
    let got = r.next_frame(&mut buf)?;
    let _ = child.lock().map(|mut c| c.kill());
    wait(&child);
    if !got {
        return Err(format!("no frame\n{}", stderr_tail(&err)));
    }
    Ok((crop::luma(&buf, r.width, r.height), r.width, r.height))
}

#[tauri::command]
pub async fn hdr10plus_crop(
    app: AppHandle,
    job_id: String,
    ffmpeg_path: Option<String>,
    commands: Vec<Vec<String>>,
    black_level: f64,
) -> Result<CropResult, String> {
    let ff = exe(&ffmpeg_path, "ffmpeg");
    let reg = Registered::new(&app, &job_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let task = reg.task.clone();
        let mut frames = Vec::new();
        let mut errors = Vec::new();
        // a few at a time: a 4K 10-bit frame is 25 MB
        for (i, chunk) in commands.chunks(4).enumerate() {
            if task.is_cancelled() {
                return Err("cancelled".to_string());
            }
            let res: Vec<_> = thread::scope(|s| {
                let hs: Vec<_> = chunk.iter().map(|a| s.spawn(|| grab_luma(&task, &ff, a))).collect();
                hs.into_iter().map(|h| h.join().unwrap_or_else(|_| Err("crashed".into()))).collect()
            });
            for r in res {
                match r {
                    Ok(f) => frames.push(f),
                    Err(e) => errors.push(e),
                }
            }
            emit_progress(&app, &job_id, ((i + 1) * 4).min(commands.len()) as u64, Some(commands.len() as u64));
        }
        if task.is_cancelled() {
            return Err("cancelled".to_string());
        }
        let Some(&(_, w, h)) = frames.first() else {
            return Err(format!("Could not grab frames: {}", errors.first().cloned().unwrap_or_default()));
        };
        let bars: Vec<_> = frames
            .iter()
            .filter(|f| f.1 == w && f.2 == h)
            .filter_map(|(y, _, _)| crop::frame_bars(y, w, h, black_level))
            .collect();
        let warning = if bars.is_empty() {
            Some("No sample frame was bright enough; not cropping.".to_string())
        } else if bars.len() < crop::MIN_GOOD {
            Some(format!("Only {} usable frames; the crop may be inaccurate.", bars.len()))
        } else {
            None
        };
        Ok(CropResult { crop: crop::combine(&bars, w, h), width: w, height: h, usable: bars.len(), sampled: commands.len(), warning })
    })
    .await
    .map_err(|e| format!("crop detection failed: {e}"))?
}

// ------------------------------------------------------------------ analysis

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyseResult {
    pub frames: usize,
    pub scenes: usize,
    pub width: usize,
    pub height: usize,
}

pub fn analyse_blocking(
    task: &Task,
    ff: &str,
    args: &[String],
    opts: stats::SceneOptions,
    json_out: &str,
    progress: impl FnMut(u64),
) -> Result<AnalyseResult, String> {
    let (child, out, err) = spawn_ffmpeg(task, ff, args)?;
    let fail = |e: String| {
        let _ = child.lock().map(|mut c| c.kill());
        wait(&child);
        if task.is_cancelled() {
            "cancelled".to_string()
        } else {
            format!("{e}
{}", stderr_tail(&err))
        }
    };
    let measured = measure_frames(out, opts, &|| task.is_cancelled(), progress).map_err(&fail)?;
    let status = wait(&child);
    if task.is_cancelled() {
        return Err("cancelled".into());
    }
    if !status.is_some_and(|s| s.success()) {
        return Err(format!("ffmpeg failed during the analysis
{}", stderr_tail(&err)));
    }
    if measured.frames == 0 {
        return Err(format!("no frames decoded
{}", stderr_tail(&err)));
    }
    measured.write(json_out)
}

/// What `measure_frames` read: the scenes, ready for the JSON.
pub struct Measured {
    frames: u64,
    scenes: Vec<stats::Scene>,
    width: usize,
    height: usize,
}

impl Measured {
    fn write(self, json_out: &str) -> Result<AnalyseResult, String> {
        std::fs::write(json_out, stats::build_json(&self.scenes)).map_err(|e| format!("Could not write {json_out}: {e}"))?;
        Ok(AnalyseResult { frames: self.frames as usize, scenes: self.scenes.len(), width: self.width, height: self.height })
    }
}

/// Reads yuv444p10le y4m frames from `out` until it ends and measures them on all cores.
/// `progress` gets the number of frames done, about every 250 ms and at the end.
fn measure_frames(
    out: impl Read + Send + 'static,
    opts: stats::SceneOptions,
    cancelled: &dyn Fn() -> bool,
    mut progress: impl FnMut(u64),
) -> Result<Measured, String> {
    let mut reader = y4m::Y4mReader::new(BufReader::with_capacity(1 << 22, out))?;
    if reader.subsampled {
        return Err("analysis frames must be yuv444p10le".into());
    }
    let (w, h) = (reader.width, reader.height);
    let workers = thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 16);
    let batch = workers * 2;

    // reader thread → batches of frames
    let (tx, rx) = mpsc::sync_channel::<Result<Vec<Vec<u8>>, String>>(2);
    let reader_thread = thread::spawn(move || loop {
        let mut frames = Vec::with_capacity(batch);
        let mut end = false;
        while frames.len() < batch {
            let mut buf = Vec::new();
            match reader.next_frame(&mut buf) {
                Ok(true) => frames.push(buf),
                Ok(false) => {
                    end = true;
                    break;
                }
                Err(e) => {
                    let _ = tx.send(Err(e));
                    return;
                }
            }
        }
        if !frames.is_empty() && tx.send(Ok(frames)).is_err() {
            return;
        }
        if end {
            return;
        }
    });

    let mut builder = stats::SceneBuilder::new(opts);
    let mut done = 0u64;
    let mut last = Instant::now();
    for msg in rx {
        if cancelled() {
            break;
        }
        let frames = msg?;
        let per = frames.len().div_ceil(workers);
        let results: Vec<stats::FrameResult> = thread::scope(|s| {
            let hs: Vec<_> = frames
                .chunks(per)
                .map(|c| s.spawn(move || c.iter().map(|f| stats::analyse_frame(f, w, h)).collect::<Vec<_>>()))
                .collect();
            hs.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
        });
        done += results.len() as u64;
        for r in results {
            builder.add(r);
        }
        if last.elapsed() >= Duration::from_millis(250) {
            last = Instant::now();
            progress(done);
        }
    }
    let _ = reader_thread.join();
    progress(done);
    builder.finish();
    Ok(Measured { frames: done, scenes: builder.scenes, width: w, height: h })
}

#[tauri::command]
pub async fn hdr10plus_analyse(
    app: AppHandle,
    job_id: String,
    ffmpeg_path: Option<String>,
    args: Vec<String>,
    total: Option<u64>,
    options: stats::SceneOptions,
    json_out: String,
) -> Result<AnalyseResult, String> {
    let ff = exe(&ffmpeg_path, "ffmpeg");
    let reg = Registered::new(&app, &job_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        analyse_blocking(&reg.task, &ff, &args, options, &json_out, |done| emit_progress(&app, &job_id, done, total))
    })
    .await
    .map_err(|e| format!("analysis failed: {e}"))?
}

/// `hdr10plus_encode`'s error when ffmpeg itself failed (the frontend reports that as the encode's failure).
const ENCODE_FAILED: &str = "the encode failed; see the log";

/// The job's encode with the analysis as its last Output, a y4m on stdout (`encodeMeasureCommand`),
/// so the frames are decoded once. It runs as job `job_id` like `run_job` (events, `cancel_job`),
/// with `-progress pipe:2`; the analysis reports to `step_id`. Resolves when the analysis is done
/// and ffmpeg has exited; a failed analysis stops ffmpeg.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn hdr10plus_encode(
    app: AppHandle,
    job_id: String,
    step_id: String,
    ffmpeg_path: Option<String>,
    args: Vec<String>,
    total: Option<u64>,
    options: stats::SceneOptions,
    json_out: String,
) -> Result<AnalyseResult, String> {
    let ff = exe(&ffmpeg_path, "ffmpeg");
    let (child, out, stopped) = crate::ffmpeg::start_job(&app, &job_id, &args, &ff, true)?;
    let out = out.ok_or("no stdout")?;
    tauri::async_runtime::spawn_blocking(move || {
        let measured = measure_frames(out, options, &|| false, |done| emit_progress(&app, &step_id, done, total));
        let measured = match measured {
            Ok(m) => m,
            Err(_) if stopped.load(Ordering::SeqCst) => return Err("cancelled".into()),
            Err(e) => {
                let _ = child.lock().map(|mut c| c.kill());
                wait(&child);
                return Err(e);
            }
        };
        let ok = wait(&child).is_some_and(|s| s.success());
        // "q" (Stop) ends ffmpeg normally, but the frames are not all there
        if stopped.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        if !ok {
            return Err(ENCODE_FAILED.into());
        }
        if measured.frames == 0 {
            return Err("no frames decoded".into());
        }
        measured.write(&json_out)
    })
    .await
    .map_err(|e| format!("analysis failed: {e}"))?
}

// ------------------------------------------------------------------ inject

#[tauri::command]
pub async fn hdr10plus_inject(
    app: AppHandle,
    job_id: String,
    input: String,
    output: String,
    json_path: String,
    max_lead_in: usize,
) -> Result<inject::InjectResult, String> {
    let reg = Registered::new(&app, &job_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let task = reg.task.clone();
        let mut last = Instant::now();
        let res = inject::inject(&input, &output, &json_path, max_lead_in, |done, total| {
            if last.elapsed() >= Duration::from_millis(250) || done == total {
                last = Instant::now();
                emit_progress(&app, &job_id, done as u64, Some(total as u64));
            }
            !task.is_cancelled()
        });
        if res.is_err() {
            let _ = std::fs::remove_file(&output);
        }
        res
    })
    .await
    .map_err(|e| format!("inject failed: {e}"))?
}

/// Deletes the temporary files of an HDR10+ job. Only names containing `.hdr10plus-tmp` are touched.
#[tauri::command]
pub fn remove_temp_files(paths: Vec<String>) -> Result<(), String> {
    for p in paths {
        let name = Path::new(&p).file_name().and_then(|n| n.to_str()).unwrap_or("");
        if !name.contains(".hdr10plus-tmp") {
            return Err(format!("not a temporary file: {p}"));
        }
        match std::fs::remove_file(&p) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Could not delete {p}: {e}")),
        }
    }
    Ok(())
}

/// Real ffmpeg runs; set FFMPEG_E2E=1 (ffmpeg/ffprobe on PATH, built with libx265 and libsvtav1).
#[cfg(test)]
mod e2e {
    use super::*;
    use std::process::Command;

    fn enabled() -> bool {
        std::env::var("FFMPEG_E2E").is_ok_and(|v| v == "1")
    }
    fn ff(args: &[&str]) {
        let o = Command::new("ffmpeg").args(["-v", "error", "-y", "-nostdin"]).args(args).output().unwrap();
        assert!(o.status.success(), "ffmpeg {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }
    fn probe(args: &[&str]) -> String {
        let o = Command::new("ffprobe").args(["-v", "error"]).args(args).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).into_owned()
    }
    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    /// PQ clip → analysis → extract → inject → remux; every frame carries HDR10+ and the
    /// video timestamps are unchanged.
    fn round_trip(name: &str, venc: &[&str]) {
        let dir = std::env::temp_dir().join(format!("ffng-h10p-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = |f: &str| dir.join(f).to_string_lossy().into_owned();
        let (src, json, v, vi, out) = (p("src.mkv"), p("m.json"), p("v.mp4"), p("vi.mp4"), p("out.mkv"));
        // two "scenes": a bright test pattern, then a dark one
        let mut args = vec![
            "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24000/1001:d=2",
            "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24000/1001:d=2,lutyuv=y=val/4",
            "-f", "lavfi", "-i", "sine=d=4",
            "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,format=yuv420p10le[v]",
            "-map", "[v]", "-map", "2:a",
        ];
        args.extend_from_slice(venc);
        args.extend_from_slice(&["-c:a", "aac", &src]);
        ff(&args);

        let task = Task::default();
        let a = analyse_blocking(
            &task,
            "ffmpeg",
            &s(&["-v", "error", "-nostdin", "-i", &src, "-map", "0:v:0", "-vf", "scale=160:-2:flags=area",
                "-pix_fmt", "yuv444p10le", "-strict", "-1", "-f", "yuv4mpegpipe", "pipe:1"]),
            stats::SceneOptions::default(),
            &json,
            |_| {},
        )
        .unwrap();
        assert_eq!((a.width, a.height), (160, 90));
        assert!(a.scenes >= 2, "{} scenes", a.scenes);

        ff(&["-i", &src, "-map", "0:v:0", "-c", "copy", "-f", "mp4", &v]);
        let r = inject::inject(&v, &vi, &json, 0, |_, _| true).unwrap();
        assert_eq!(r.frames, a.frames);
        assert!(r.warning.is_none());
        ff(&["-i", &src, "-i", &vi, "-map", "1:v", "-map", "0:a", "-c", "copy", &out]);

        let sd = probe(&["-select_streams", "v", "-show_frames", "-show_entries", "frame_side_data=side_data_type", "-of", "csv=p=0", &out]);
        let hdr = sd.lines().filter(|l| l.contains("2094-40")).count();
        assert_eq!(hdr, a.frames, "frames with HDR10+ side data");
        let pts = |f: &str| probe(&["-select_streams", "v", "-show_entries", "packet=pts_time,dts_time", "-of", "csv=p=0", f]);
        assert_eq!(pts(&out), pts(&src), "video timestamps changed");
        let audio = probe(&["-select_streams", "a", "-show_entries", "stream=codec_name", "-of", "csv=p=0", &out]);
        assert_eq!(audio.trim(), "aac");
        let trc = probe(&["-select_streams", "v", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", &out]);
        assert_eq!(trc.trim(), "smpte2084");

        // injecting again replaces the metadata instead of adding a second copy
        let vi2 = p("vi2.mp4");
        inject::inject(&vi, &vi2, &json, 0, |_, _| true).unwrap();
        assert_eq!(std::fs::metadata(&vi2).unwrap().len(), std::fs::metadata(&vi).unwrap().len());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The encode with the analysis as its last Output (`hdr10plus_encode`): the y4m on stdout,
    /// `-progress` on stderr. Measures the same frames as a separate analysis.
    #[test]
    fn encode_and_measure_in_one_ffmpeg() {
        if !enabled() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("ffng-h10p-merged-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = |f: &str| dir.join(f).to_string_lossy().into_owned();
        let (src, enc, json1, json2) = (p("src.mkv"), p("enc.mkv"), p("a.json"), p("b.json"));
        ff(&[
            "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=3,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,format=yuv420p10le",
            "-c:v", "libx265", "-x265-params", "log-level=error", &src,
        ]);
        let branch = "scale=160:-2:flags=area";
        let y4m = ["-pix_fmt", "yuv444p10le", "-fps_mode", "vfr", "-strict", "-1", "-f", "yuv4mpegpipe", "pipe:1"];

        let mut args = s(&["-hide_banner", "-y", "-nostats", "-progress", "pipe:2", "-i", &src, "-filter_complex"]);
        args.push(format!("[0:v]split=2[e][m];[m]{branch}[mo]"));
        args.extend(s(&["-map", "[e]", "-c:v", "libx265", "-x265-params", "log-level=error", &enc, "-map", "[mo]", "-c:v", "wrapped_avframe"]));
        args.extend(s(&y4m));
        let mut child = command("ffmpeg").args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        let out = child.stdout.take().unwrap();
        let err = child.stderr.take().unwrap();
        let lines = thread::spawn(move || BufReader::new(err).lines().map_while(Result::ok).collect::<Vec<_>>());
        let merged = measure_frames(out, stats::SceneOptions::default(), &|| false, |_| {}).unwrap();
        assert!(child.wait().unwrap().success());
        let lines = lines.join().unwrap();
        assert!(lines.iter().any(|l| l == "progress=end"), "progress on stderr");
        assert!(lines.iter().any(|l| l.starts_with("Output #1, yuv4mpegpipe")), "log on stderr");
        let merged = merged.write(&json1).unwrap();

        let mut sep = s(&["-v", "error", "-nostdin", "-i", &src, "-vf", branch]);
        sep.extend(s(&y4m));
        let alone = analyse_blocking(&Task::default(), "ffmpeg", &sep, stats::SceneOptions::default(), &json2, |_| {}).unwrap();
        assert_eq!((merged.frames, merged.scenes, merged.width, merged.height), (72, alone.scenes, 160, 90));
        assert_eq!(alone.frames, 72);
        assert_eq!(std::fs::read(&json1).unwrap(), std::fs::read(&json2).unwrap());
        let frames = probe(&["-count_frames", "-select_streams", "v", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", &enc]);
        assert_eq!(frames.trim(), "72");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn hevc_x265_with_b_frames() {
        if enabled() {
            round_trip("x265", &["-c:v", "libx265", "-x265-params", "log-level=error:bframes=4"]);
        }
    }

    /// A stream copy cut with -ss out of an open-GOP x265 file: the copy starts with leading
    /// frames that can't be decoded, so it has more frames than were measured.
    #[test]
    fn trimmed_open_gop_copy() {
        if !enabled() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("ffng-h10p-copy-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = |f: &str| dir.join(f).to_string_lossy().into_owned();
        let (src, cut, json, v, vi) = (p("src.mkv"), p("cut.mkv"), p("m.json"), p("v.mp4"), p("vi.mp4"));
        ff(&["-f", "lavfi", "-i", "testsrc2=s=320x180:r=24000/1001:d=8",
            "-vf", "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,format=yuv420p10le",
            "-c:v", "libx265", "-x265-params", "log-level=error:keyint=48:min-keyint=48:scenecut=0:bframes=3", &src]);
        ff(&["-ss", "2.7", "-t", "3", "-i", &src, "-map", "0:v", "-c", "copy", &cut]);
        ff(&["-i", &cut, "-map", "0:0", "-c", "copy", "-f", "mp4", &v]);
        let a = analyse_blocking(
            &Task::default(),
            "ffmpeg",
            &s(&["-v", "error", "-nostdin", "-i", &v, "-pix_fmt", "yuv444p10le", "-fps_mode", "passthrough", "-strict", "-1", "-f", "yuv4mpegpipe", "pipe:1"]),
            stats::SceneOptions::default(),
            &json,
            |_| {},
        )
        .unwrap();
        // too few frames without the lead-in allowance
        assert!(inject::inject(&v, &vi, &json, 0, |_, _| true).is_err());
        let r = inject::inject(&v, &vi, &json, 32, |_, _| true).unwrap();
        assert!(r.frames > a.frames, "{} frames, {} measured", r.frames, a.frames);
        assert!(r.warning.is_some());
        let sd = probe(&["-select_streams", "v", "-show_frames", "-show_entries", "frame_side_data=side_data_type", "-of", "csv=p=0", &vi]);
        assert_eq!(sd.lines().filter(|l| l.contains("2094-40")).count(), a.frames, "decoded frames with HDR10+");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn av1_svt() {
        if enabled() {
            round_trip("svtav1", &["-c:v", "libsvtav1", "-preset", "10"]);
        }
    }

    fn nvenc() -> bool {
        enabled() && std::env::var("FFMPEG_E2E_NVENC").is_ok_and(|v| v == "1")
    }

    #[test]
    fn hevc_nvenc_with_b_frames() {
        if nvenc() {
            round_trip("hevc_nvenc", &["-c:v", "hevc_nvenc", "-profile:v", "main10", "-bf", "3", "-b_ref_mode", "middle"]);
        }
    }

    /// av1_nvenc needs an RTX 40 or newer; set FFMPEG_E2E_AV1_NVENC=1 on such machines.
    #[test]
    fn av1_nvenc() {
        if nvenc() && std::env::var("FFMPEG_E2E_AV1_NVENC").is_ok_and(|v| v == "1") {
            round_trip("av1_nvenc", &["-c:v", "av1_nvenc"]);
        }
    }
}
