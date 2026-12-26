---
paths:
  - "src/model/outputName*.ts"
  - "src/model/partFile*.ts"
  - "src/model/sequence*.ts"
  - "src/ui/finishOutputs*.ts"
  - "src/ui/run.ts"
  - "src/validation/compat.ts"
  - "src-tauri/src/outputs.rs"
---

# Outputs: names, overwrite, .part files, image sequences

- **Automatic Output names** (`MuxerNodeData.autoName`, `src/model/outputName.ts`): folder ("" = the Input's) + prefix + Input name + suffix + extension ("" = mkv with video, else the Input's), from the Input behind slot #0 (through filters, encoders, HDR10+ and selectors). Image extensions get a frame pattern unless `singleImage`.
  - `path` stays the manual path while `autoName` is set. `resolveOutputPaths` writes the automatic one into `path`; it runs inside `resolveEncoders`, so the serializer and validation see it. UI code uses `outputPath(g, node)`.
  - `newMuxerData()` without a path is automatic (default suffix `" recode"`). The Recode wizard's Output is automatic (ext `mkv`) unless the path was edited. Duplicating an automatic Output bumps its suffix (`nextFreeSuffix`).
- **Overwrite** (`MuxerNodeData.overwrite`, unset = on): jobs always pass `-y`. With it off, `startRun` asks before replacing an existing file and a batch skips the item (`keepExistingPaths` in `src/model/outputName.ts`, Rust `paths_exist`). Image sequence patterns are not checked.
- **`.part` files and file dates** (`MuxerNodeData.partFile`, unset = on; `keepDates`): `startRun` serializes the job's graph again with `partFiles`, which writes Outputs that are one ordinary file (`writesPartFile` in `src/model/partFile.ts`: not image sequences, multi-file muxers, pipes, URLs, NUL) to `<name>.part.<ext>` and sets `ser.outputs[k].partPath`; the displayed command and Copy for AI keep the real path. An HDR10+ Output's encode still goes to its `.hdr10plus-tmp` file and its remux writes the `.part` file. When the job ends, `finishOutputs` (`src/ui/finishOutputs.ts`, IPC injected) renames them (Rust `finish_part_file`; a failed rename fails the job and keeps the `.part`), deletes them on failure (`remove_part_files`), keeps them when stopped, and copies the dates of `dateSourcePath` (the Input behind slot #0, or the first slot with an Input file) with `copy_file_dates` (`src-tauri/src/outputs.rs`; a failure is only a warning). Only then is the job marked ended, so a batch item is done after the rename. Batch lists skip `.part` files.
- **Image sequence outputs:** `.png` / `.tif` / `.dpx` / `.exr` / `.jpg` … resolve to the `image2` muxer (`EXT_FORMAT` in `src/validation/compat.ts`).
  - They carry video only, and the encoder must match the extension (`checkImageCodec`, `IMAGE_EXT_CODEC`).
  - The path needs a `%d` frame pattern unless the Output's `singleImage` is on (`-frames:v 1 -update 1`). The quick fix uses `toFramePattern` (`src/model/sequence.ts`). `startNumber` becomes `-start_number`.
  - Curated image encoders have `image: true` (`src/nodes/defs/encoders.ts`) and appear under "Image sequences" in the encoder picker. Their 8-bit vs deep formats are `EIGHT_BIT_IMAGE_FMTS` / `DEEP_IMAGE_PIX_FMT`.
