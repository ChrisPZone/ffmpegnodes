---
paths:
  - "src/model/letterbox*.ts"
  - "src/model/sequence*.ts"
  - "src/model/exr*.ts"
  - "src/ipc/ffmpeg.ts"
  - "src-tauri/src/letterbox.rs"
  - "src-tauri/src/exr.rs"
---

# Inputs: letterbox, image sequences, EXR

- **Remove letterbox** (`src/model/letterbox.ts`): detection runs by itself when the node first gets a probed video stream with no values typed in, and again when the Input's file changed since the last detection (`letterboxAutoDetectPath`).
  - Four sides (`LETTERBOX_SIDES` in `src/nodes/defs/filters.ts`): the values `top` / `bottom` / `left` / `right` and the checkboxes `useTop` … (unset = on). Rust always measures all four (columns only within the picture rows); `detectedParams` writes only the sides that are on, and `letterboxBars` gives 0 for the others, for the crop, the negotiated size and the checks.
  - Inputs record the path their probe came from (`probedPath`), so detection waits for the new file's probe instead of using the old frame size. Code that sets an Input's `probe` sets `probedPath` too (the store, `prepareItem`, the importer).
- **Image sequence inputs:** `src/model/sequence.ts` holds the pure logic.
  - `detectSequence` / `sequenceFromPattern` find the pattern, range and missing frames from a folder listing (Rust `list_dir`). The Inspector offers "Use sequence" for a numbered image file and stores the result in the Input's `sequence`.
  - `inputDemuxArgs(options, path)` is the one list of image2 options (`-framerate`, `-start_number`, …) and the EXR `-layer`. The serializer puts it before `-i`, and `probeInput` and letterbox detection pass the same list to ffprobe/ffmpeg, so they read the same frames. Add new demuxer or decoder options there, not in one caller.
  - The EXR decoder's `-apply_trc` was removed from FFmpeg, so it is not offered.
- **EXR layers:** the Input's `exr_layer` becomes `-layer`, only for `.exr` paths (other decoders reject it).
  - Rust `exr_channels` (`src-tauri/src/exr.rs`) reads the channel names of each part from the header; ffprobe does not list them. `exrLayers` (`src/model/exr.ts`) groups them by prefix and marks what ffmpeg can decode (R G B, X Y Z, U V W, or Y).
  - When a file has no readable unprefixed layer (Blender names its channels `Output.R` …), the Inspector picks the first readable one (`autoExrLayer`); without it ffmpeg can't read the file.
  - Only the first part of a multi-part file is offered. FFmpeg's `-part` does not skip the earlier parts' offset tables, so later parts decode part 0's pixels or fail ("Incomplete frame"), checked with a Blender multi-part file. It is not offered.
  - `-layer` is not in the ffmpeg docs, so the field has no help popup.
