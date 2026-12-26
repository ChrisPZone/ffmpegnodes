---
paths:
  - "src/ui/run.ts"
  - "src/ui/jobInfo*.ts"
  - "src/ui/JobPanels.tsx"
  - "src/ui/finishOutputs*.ts"
  - "src/ui/hdr10plusJob*.ts"
  - "src/model/devices*.ts"
  - "src-tauri/src/ffmpeg.rs"
---

# Jobs and devices

- **Jobs:** several can run at once.
  - The store holds `jobs: JobState[]`; `startRun` / `cancelRun(id)` are in `src/ui/run.ts`.
  - Rust keys jobs by id (`run_job` / `cancel_job`). Cancel sends `q` so ffmpeg finalizes the file, and kills it after 3 s. `start_job` (`src-tauri/src/ffmpeg.rs`) starts them and emits the events; with stdout taken for data it reads `-progress pipe:2` from stderr and tells the lines apart by key (`is_progress_line`). The process handle's `stopped` flag is set by `cancel_job`, since a stopped ffmpeg can exit with success.
  - Job ids must be unique across windows, because all windows share the Rust job table.
  - Each job's popup is in `src/ui/JobPanels.tsx`.
  - Pure parsing lives in `src/ui/jobInfo.ts`: `parseProgress` reads `-progress` blocks, and `OutputInfoParser` reads the stderr `Output #N` / `Stream #N:M` lines (only the job's own Outputs: later ones, like the HDR10+ y4m pipe, are skipped).
  - A job snapshots its inputs, outputs and devices when it starts.
  - Every command a job starts is recorded with `addCommand(jobId, label, args, group?)` (`src/ui/run.ts`) into `JobState.commands` (program = the Settings path or `ffmpeg`, the full argv) and logged quoted for this OS's shell. The popup's *Commands* tab lists them; a `group` (black-bar samples) folds behind its first command. HDR10+ steps record theirs through `ctx.command`. New code that starts ffmpeg for a job must record it there.
- **Devices** (GPU/CPU per stage and stream): `jobDevices(graph, ser)` in `src/model/devices.ts` derives them from the rules in `src/model/hw.ts`.
  - An unset CUDA device is GPU 0; nvenc without `gpu` is "auto".
  - A cuda-decoded Input's video reports the NVDEC surface format (`cudaSurfaceFormat`: nv12, p010le …) in `negotiate`, also when its frames are not kept on the GPU, because ffmpeg downloads them in that format. `hw: "cuda"` is set only when they stay resident.
  - Per-stream devices follow `ser.outputs[k].streams`, which is in `-map` order (ffmpeg's `#file:index`).
