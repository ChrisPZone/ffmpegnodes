---
paths:
  - "src/serializer/hdr10plus*.ts"
  - "src/ui/hdr10plusJob*.ts"
  - "src/store/addHdr10Plus.ts"
  - "src-tauri/src/hdr10plus/**"
---

# HDR10+

- **HDR10+ nodes** (`kind: "hdr10plus"`): pads `in` (video packets), `frames` (video frames to measure) and `out` (packets). They are not sinks and not filters: packets pass through.
  - The serializer looks through the node: the slot's `StreamJob` gets the real encode/copy source plus `hdr10plus: nodeId`. Use `slotSource` (`src/nodes/defs`) where UI code describes a slot. Two in a row are an error.
  - An Output with HDR10+ streams writes to `hdr10plusTempPath(path)` (`<name>.hdr10plus-tmp.<ext>`); `ser.outputs[k].tempPath` is set.
  - `src/serializer/hdr10plus.ts` (pure): `analysisCommand` / `cropCommands` build throw-away graphs like `previewCommand` (via `sinklessGraph` in `preview.ts`), with a `wrapped_avframe` encoder to a 10-bit `yuv4mpegpipe` on `pipe:1` (`-strict -1`), so GPU→CPU transfers come from the normal serializer. They pass `-fps_mode vfr` like the mkv/mp4 Outputs; y4m would default to cfr and duplicate frames after `-ss`, so the counts would differ. `encodeMeasureCommand` adds the same branch to the job's own graph as its last Output, so ffmpeg decodes once and splits the frames between the encoders and the y4m; it has no run options, and the job passes `RUN_PREFIX_STDERR` (`-progress pipe:2`), because stdout carries the y4m. `hdr10plusPlan(g, ser)` gives the analyses, the per-stream extract args (video-only MP4), the remux args and the temp files.
  - **Stream copy** into an HDR10+ node (`hdr10plusCopySource`): a copy with `-ss` starts at the keyframe before it, so it has more frames than the trimmed Input decodes to. Its analysis (`fromCopy`, `copyAnalysisCommand`) decodes the extracted copy after the encode, with the Input's decoder options, no trim and `-fps_mode passthrough`; the `frames` pad is not used. Open GOPs leave a few leading frames that can't be decoded: the inject's `maxLeadIn` (`MAX_COPY_LEAD_IN`, 0 for encodes) gives them the first frame's metadata. Black bars still come from the Input.
  - The job (`src/ui/hdr10plusJob.ts`, IPC injected for tests): the first node that measures encoded frames rides on the encode: [black bars] → encode + measure in one ffmpeg (`ctx.encode(merged)`, Rust `hdr10plus_encode`, which runs it as the job like `run_job` and measures its stdout; if ffmpeg fails it rejects with "the encode failed …", which counts as the encode's failure). Other nodes: [black bars] → measure in their own ffmpeg, next to the encode (a copy: after it), as does the first one when `encodeMeasureCommand` fails; then per Output extract → Rust inject → remux; temp files are deleted at the end. Steps run under ids `<jobId>:<step>` in the shared job table; `JobHandle::Task` (`src-tauri/src/hdr10plus/mod.rs`) makes `cancel_job` stop them. `JobState.steps` are the rows in the popup.
  - Rust (`src-tauri/src/hdr10plus/`): `stats.rs` measures maxRGB histograms, MaxScl and averages per frame and groups frames into scenes (LLC percentile slots), `mp4.rs` rewrites samples of a single-track MP4 keeping stts/ctts (ffmpeg can't remux raw HEVC with B-frames: its timestamps get lost), `inject.rs` adds an HEVC prefix SEI (from the `hdr10plus` crate) or an AV1 metadata OBU per frame in presentation order and removes old HDR10+.
  - The "not PQ" warning follows the measured frames back through filters (`measuredTransfer` in `src/validation/diagnostics.ts`): zscale, setparams and colorspace set the transfer, tonemap / LUT / geq / libplacebo make it unknown (no warning), others pass it through. A stream copy checks its own stream's transfer.
  - In the remux, one `-map_metadata:s:N` turns off ffmpeg's default per-stream metadata copy, so every stream gets one.
