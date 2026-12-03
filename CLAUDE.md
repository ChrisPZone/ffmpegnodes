# CLAUDE.md

ffmpegnodes: a Tauri 2 + React 19 + React Flow (@xyflow/react) node editor that serializes a graph into one ffmpeg command. State lives in a zustand store. The README covers features and layout.

## Commands

- `pnpm typecheck`: tsc. Note that the `*.e2e.test.ts` files (`src/serializer/ffmpeg.e2e.test.ts`, `src/batch/batch.e2e.test.ts` …) are excluded from tsconfig, so typecheck does not cover them.
- `pnpm test`: vitest unit tests.
- `FFMPEG_E2E=1 pnpm test`: also runs real ffmpeg/ffprobe end-to-end tests. Add `FFMPEG_E2E_NVENC=1` for the NVENC/CUDA ones; this machine has an NVIDIA GPU.
- `cargo test` in `src-tauri/`: Rust tests (process layer, batch lists, letterbox detection, HDR10+). With `FFMPEG_E2E=1` it also runs the HDR10+ round trips through libx265 and libsvtav1; add `FFMPEG_E2E_NVENC=1` for hevc_nvenc and `FFMPEG_E2E_AV1_NVENC=1` for av1_nvenc (RTX 40+; this machine has one).
- Browser preview: the `web` config in `.claude/launch.json` runs `pnpm dev` on port 1420. ffprobe, ffmpeg and letterbox detection are mocked there (`src/ipc/mock.ts`). In browser mode the file pickers and confirm use `window.prompt` / `window.confirm`. An ffmpeg or ffprobe path in Settings that contains `missing` makes the mock fail, to show the "not found" warning under the settings button.
- Desktop app: `pnpm tauri dev`. Dev builds compile the app crate at opt-level 1 (`[profile.dev.package.ffmpegnodes]` in `Cargo.toml`); unoptimized, the HDR10+ measuring can't keep up with ffmpeg. Dependencies keep the dev default.
- `pnpm gen:docs [tag]`: regenerates the bundled ffmpeg docs (default: the newest FFmpeg release). It refuses to write when the result looks broken; `-- --force` overrides.
  - `src/docs/filterDocs.json` comes from `doc/filters.texi`.
  - `src/docs/optionDocs.json` comes from `encoders.texi`, `codecs.texi` ("Codec Options"), `ffmpeg.texi` ("Options") and the `image2` section of `demuxers.texi`.
- Release:
  1. Run `pnpm release:prep X.Y.Z`. It sets the version in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`, runs `cargo check` to update `Cargo.lock`, and regenerates the ffmpeg docs. Review the diff.
  2. Commit, push `main`, and push a tag `vX.Y.Z`.
  3. `.github/workflows/release.yml` builds Windows, macOS and Linux installers into a **draft** release.
  4. When it finishes, publish the draft with release notes: a "What's new" section, then the install notes exactly as written in `releaseBody` in `release.yml`.
  - `.github/workflows/test.yml` runs typecheck and the tests on pushes to `main`.
  - `.github/dependabot.yml` opens weekly update pull requests for npm, Cargo and GitHub Actions.
  - Contributor docs: `CONTRIBUTING.md`, `SECURITY.md`, the issue forms in `.github/ISSUE_TEMPLATE/` and `.github/pull_request_template.md`. Keep `CONTRIBUTING.md` in line with the commands and conventions here.
  - In-app updates: `tauri-action` signs the update packages with the `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets and uploads `latest.json` to the draft. The app reads `releases/latest/download/latest.json`, which only resolves once the draft is published. The public key is `plugins.updater.pubkey` in `tauri.conf.json`; a new key pair breaks updates for every installed version. A local `pnpm tauri build` needs the private key, or `--config '{"bundle":{"createUpdaterArtifacts":false}}'`.
  - `release.yml` fails when the bundled ffmpeg docs are from an older FFmpeg major/minor release than the newest one (`scripts/check-filter-docs.mjs`).

## Architecture rules

- **Pad domains** are `frames`, `packets`, `params` and `streams` (`src/model/types.ts`).
  - Pads connect only when domain and media are equal (`padsCompatible`).
  - Input pads are `f{streamIndex}` for frames and `p{streamIndex}` for packets.
  - Curated filters use `in` / `out`.
  - Encoders have the `params` pad first, then `in`, and output `out`.
- **Encoder settings live on encoder parameters nodes** (`kind: "encparams"`). Encoder nodes hold only `media`.
  - `resolveEncoders(g)` in `src/model/encoders.ts` copies the wired settings into each encoder. It runs at the start of `serialize`, `negotiate`, `validate` and `gpuResidency`, and it is idempotent.
  - Code that needs an encoder's codec or params should use the resolved graph or `resolveEncoder`.
  - An encoder without parameters is an error, and its stream is left out of the command.
  - Quick fixes for encoder settings must target `paramsId`, not the encoder.
  - The parameters node's face shows codec, the `summary` line, then every changed setting (`changedEncoderParams`) and the extra options. `summaryParams` must list every param `summary` reads, so they aren't shown twice; `src/nodes/defs/encoders.test.ts` checks it. Generic filter nodes likewise show every option that differs from ffmpeg's default.
- **Stream Selectors** (`kind: "selector"`, `src/model/selectors.ts`): pick a stream of an Input (or several, see for-each groups) by rule (media, languages in preference order, min. channels, commentary/forced/SDH, title regex, "Nth best"), so a graph keeps working when the Input file changes.
  - The Input always has a `streams` pad (domain `streams`, also without a probe); it feeds the selector's `src` pad. The selector's `frames` / `packets` pads stand for the picked stream.
  - `resolveSelectors(g)` rewires every selector wire to the picked Input pad (`f<n>` / `p<n>`, same wire id) and drops the selectors. It runs inside `resolveEncoders`, so everything that already calls that sees plain Input wires. Code that walks the editor graph back to an Input (`slotSource`, `letterboxSource`, `hdr10plusCopySource`, `upstreamInput`) looks through selectors with `throughSelector` / `selectorPick`.
  - **For-each groups:** `take` is `one` (the `nth` best), `language` (the best per language, in `languages` order; empty = every language in file order) or `all` (every match, best first), capped by `max` (`pickStreams`). A selector that picks several streams repeats its group (`forEachGroup`: what it feeds up to the Outputs; Previews are not repeated, encoder parameters nodes are shared) once per extra pick inside `resolveSelectors` (`expandForEach`). Copy 0 keeps the drawn ids and is the one the editor graph and the face show; copies k ≥ 1 get `<id>~<k>` for nodes, wires and Output slots (ids never contain `~`; `drawnId` / `copyIndex`). Each fed slot gets its copy slots right after it; copies drop "default" from the disposition. A group node that takes a stream from outside, or an HDR10+ node in a group, is an error (`forEachDiagnostics`). `validate` moves diagnostics on copies to the drawn node (`drawnDiagnostics`). The canvas shows ×N and a stacked look from `Derived.copies` (`forEachCopies`).
  - A selector that picks nothing takes out what only it feeds (`unpickedNodes`); the canvas dims those like a disabled Output. `required` makes it an error instead (`selectorDiagnostics`, added by `validate`).
  - Ranking (`rankStreams`): language order, then video pixels / audio channels (`channelKeys`: most first, or with `targetChannels` set the exact layout first, then more channels with the fewest extra, then fewer), codec tier (`audioCodecTier`), bitrate (`bit_rate` or the mkv `BPS` tag), default flag / subtitles: default flag, text before bitmap, no bitrate (more data is usually SDH or commentary). Ties keep stream order.
  - "Use selectors" on an Input (`src/store/addSelectors.ts`) puts every wired stream behind a selector with rules from that stream (`selectorFor`). Video and subtitle selectors get `nth` = the stream's rank, so they pick that same stream. Audio selectors get Min. channels 6 and Prefer 5.1 for any 5.1+ stream (stereo/mono prefer their own layout) and pick the best match: `nth` only counts other wired streams with the same rules, so a wired 7.1.4 next to an unwired 5.1 picks the 5.1 and the command can change.
  - The Recode wizard's "Reusable" options (per video / audio / subtitles) build the same graph and then run `insertSelectors` (with `only` / `place` / `moveInput: false`) on the reusable streams. Reusable audio always gets the downmix when it is on, since another file may have surround audio. Reusable audio gets one `take: "language"` selector (`audioSelectorFor`: the ticked languages in order, 5.1 preferred when one is surround) wired to one chain and one slot; when a ticked stream has no language or two share one, each keeps its own selector. Reusable copied subtitles get one `take: "all"` selector and one slot (`subtitleSelectorFor`: the ticked streams' languages, forced / SDH only when some ticked ones are); the MP4 mov_text case keeps one selector per stream.
- **Batch** (`InputNodeData.batch`, `src/batch/`): one Input may have a list of files and `*` / `?` / `**` patterns; the graph runs once per file. The Input's `path` stays the file the editor shows; ◀ ▶ in the Inspector's Batch section (`src/inspector/BatchSection.tsx`) sets it to another file of the list through the normal path flow.
  - Rust `expand_batch` (`src-tauri/src/batch.rs`) lists the files: item order, each pattern's matches sorted, every file once, `[` `]` literal, `%d` sequence patterns kept, `.hdr10plus-tmp` files left out. `paths_exist` backs the Output's Overwrite setting.
  - `prepareItem` (`src/batch/prepare.ts`, IPC injected) is the per-file work the editor does through the Inspector and canvas: sequence range (a typed start number is kept), EXR layer (kept when the file has it, else `autoExrLayer`), probe, then letterbox detection for each Remove-letterbox node fed by that Input (values typed in, never detected, are kept). Then `serialize` / `validate`; an error, a failed letterbox detection or a direct wire to a stream the file lacks fails the item. It sets node data directly and never calls `updateData` / `reconcile`, which would drop wires to missing streams.
  - `validate` adds the batch checks (`batchDiagnostics`): one batch Input only, Outputs it feeds need `autoName` (quick fix), and a warning for direct stream wires.
  - The queue (`runQueue`, `src/batch/queue.ts`, pure): `lanes × parallel` workers take the next file from one shared list, the file after it is prepared while it encodes, and an item fails when it writes another item's output or overwrites another file of the batch. `src/ui/batch.ts` (`startBatch` / `stopBatch`) snapshots the editor graph and runs each item through `startRun(ser, 0, { graph, batchId })`; `waitForJob` resolves when the job ends.
  - **GPU lanes** (`src/batch/gpu.ts`): when `canMoveGpu` (the graph uses NVIDIA GPUs, all the same one) and more than one GPU is listed, each GPU is a lane and `onGpu` moves the item there: `hwaccel_device` on cuda Inputs, `uploadGpu` on CPU-decoded Inputs (read by `uploadDevice` for `hwupload_cuda=device=`), `gpu` on nvenc parameters nodes. Settings: `batchParallel` (per lane), `batchGpuLanes`.
  - State: `batches: BatchState[]` in the store, with `BatchItem` per file. Batch jobs carry `batchId` and start minimized; the batch popup (`src/ui/BatchPanel.tsx`) opens a file's job, and the toolbar shows one pill per batch.
- **Disabled Outputs** (`MuxerNodeData.disabled`): `src/model/active.ts`.
  - `inactiveNodes(g)` is the disabled Outputs plus every node that only feeds them. Nodes that feed no Output at all are not included.
  - `activeGraph(g)` removes them. It runs at the start of `serialize` and `gpuResidency`, so the command, GPU residency, negotiation and devices only see what runs. Code that analyses "what will run" must use it too.
  - `validate` drops diagnostics on inactive nodes and their incoming wires, and adds an info on each disabled Output. The canvas dims inactive nodes and wires (`Derived.inactive`).
- **Automatic Output names** (`MuxerNodeData.autoName`, `src/model/outputName.ts`): folder ("" = the Input's) + prefix + Input name + suffix + extension ("" = mkv with video, else the Input's), from the Input behind slot #0 (through filters, encoders, HDR10+ and selectors). Image extensions get a frame pattern unless `singleImage`.
  - `path` stays the manual path while `autoName` is set. `resolveOutputPaths` writes the automatic one into `path`; it runs inside `resolveEncoders`, so the serializer and validation see it. UI code uses `outputPath(g, node)`.
  - `newMuxerData()` without a path is automatic (default suffix `" recode"`). The Recode wizard's Output is automatic (ext `mkv`) unless the path was edited. Duplicating an automatic Output bumps its suffix (`nextFreeSuffix`).
- **Overwrite** (`MuxerNodeData.overwrite`, unset = on): jobs always pass `-y`. With it off, `startRun` asks before replacing an existing file and a batch skips the item (`keepExistingPaths` in `src/model/outputName.ts`, Rust `paths_exist`). Image sequence patterns are not checked.
- **Muxer slots** always end with one spare slot. After adding or removing wires to an Output, call `normalizeMuxerSlots`.
- **Image sequence outputs:** `.png` / `.tif` / `.dpx` / `.exr` / `.jpg` … resolve to the `image2` muxer (`EXT_FORMAT` in `src/validation/compat.ts`).
  - They carry video only, and the encoder must match the extension (`checkImageCodec`, `IMAGE_EXT_CODEC`).
  - The path needs a `%d` frame pattern unless the Output's `singleImage` is on (`-frames:v 1 -update 1`). The quick fix uses `toFramePattern` (`src/model/sequence.ts`). `startNumber` becomes `-start_number`.
  - Curated image encoders have `image: true` (`src/nodes/defs/encoders.ts`) and appear under "Image sequences" in the encoder picker. Their 8-bit vs deep formats are `EIGHT_BIT_IMAGE_FMTS` / `DEEP_IMAGE_PIX_FMT`.
- **Generic filters** (`defId: "generic"`) store their parsed `ffmpeg -h filter=` help in node data. Use `filterDefOf(d)` to get a `FilterDef` for any filter node.
- **Help popups** (`src/inspector/HelpPopover.tsx`) show the bundled ffmpeg docs. Both JSON files are loaded lazily on first use.
  - `src/docs/texi.ts` parses the texinfo files. It has no imports, so the generator script can run it with plain node.
  - Filters: `filterDocs.json`, looked up with `optionDoc` / `filterDoc` (`src/docs/filterDocs.ts`).
  - Encoder Parameters: `encoderOptionDoc` (`src/docs/optionDocs.ts`) tries the encoder's own section, then the generic codec options, then ffmpeg's options. `encoderParamDocRef(p)` gives the option: `doc.option` if set, else `flag`, none for UI-only params (`flag: ""`) or `doc: false`. `src/docs/optionDocs.test.ts` fails when an encoder param has no docs entry.
  - Input node: `INPUT_DOC_OPTIONS` (`src/docs/inputOptions.ts`) maps its settings to ffmpeg options, looked up with `cliOptionDoc`. Settings listed in `INPUT_DOC_DEMUXER` (the image sequence ones) look in that demuxer's section first. `-hwaccel_output_format` is not in the ffmpeg docs, so "Keep frames on GPU" has no popup.
  - `paramDocRef(def, p)` gives a param's ffmpeg filter and option: by default `ffName` and the param name, and none for `ui` params.
  - Set `doc: { option }` on a curated param whose name differs from the ffmpeg option, `doc: { whole: true }` to show the filter's whole section (e.g. the pan expression), or `doc: false` when no ffmpeg option is behind it. When an option has no entry, its popup offers the filter's section in a collapsible block. A test (`src/docs/filterDocs.test.ts`) fails when a curated param has no docs entry.
  - Links open in the system browser through `openExternal` (`tauri-plugin-opener`).
- **Pure logic stays out of React:** serializer, validation, the wizard builder (`src/wizard/build.ts`), duplicate (`src/store/duplicate.ts`) and batch preparation and queue (`src/batch/`) take plain `Graph` objects, so they can be unit-tested.
- **Rust runs ffmpeg/ffprobe with argument lists, never through a shell** (`src-tauri/src/ffmpeg.rs`).
  - Without a path in Settings, the bare name is looked up on PATH. On macOS/Linux, `path_env::fix_path()` runs first in `run()` and sets PATH from the user's login shell plus Homebrew/MacPorts dirs, because apps opened from Finder/Dock get only `/usr/bin:/bin:/usr/sbin:/sbin`. Windows is left alone.
- **Jobs:** several can run at once.
  - The store holds `jobs: JobState[]`; `startRun` / `cancelRun(id)` are in `src/ui/run.ts`.
  - Rust keys jobs by id (`run_job` / `cancel_job`). Cancel sends `q` so ffmpeg finalizes the file, and kills it after 3 s. `start_job` (`src-tauri/src/ffmpeg.rs`) starts them and emits the events; with stdout taken for data it reads `-progress pipe:2` from stderr and tells the lines apart by key (`is_progress_line`). The process handle's `stopped` flag is set by `cancel_job`, since a stopped ffmpeg can exit with success.
  - Job ids must be unique across windows, because all windows share the Rust job table.
  - Each job's popup is in `src/ui/JobPanels.tsx`.
  - Pure parsing lives in `src/ui/jobInfo.ts`: `parseProgress` reads `-progress` blocks, and `OutputInfoParser` reads the stderr `Output #N` / `Stream #N:M` lines (only the job's own Outputs: later ones, like the HDR10+ y4m pipe, are skipped).
  - A job snapshots its inputs, outputs and devices when it starts.
  - Every command a job starts is recorded with `addCommand(jobId, label, args, group?)` (`src/ui/run.ts`) into `JobState.commands` (program = the Settings path or `ffmpeg`, the full argv) and logged quoted for this OS's shell. The popup's *Commands* tab lists them; a `group` (black-bar samples) folds behind its first command. HDR10+ steps record theirs through `ctx.command`. New code that starts ffmpeg for a job must record it there.
- **Image sequence inputs:** `src/model/sequence.ts` holds the pure logic.
  - `detectSequence` / `sequenceFromPattern` find the pattern, range and missing frames from a folder listing (Rust `list_dir`). The Inspector offers "Use sequence" for a numbered image file and stores the result in the Input's `sequence`.
  - `inputDemuxArgs(options, path)` is the one list of image2 options (`-framerate`, `-start_number`, …) and the EXR `-layer`. The serializer puts it before `-i`, and `probeInput` and letterbox detection pass the same list to ffprobe/ffmpeg, so they read the same frames. Add new demuxer or decoder options there, not in one caller.
  - The EXR decoder's `-apply_trc` was removed from FFmpeg, so it is not offered.
- **EXR layers:** the Input's `exr_layer` becomes `-layer`, only for `.exr` paths (other decoders reject it).
  - Rust `exr_channels` (`src-tauri/src/exr.rs`) reads the channel names of each part from the header; ffprobe does not list them. `exrLayers` (`src/model/exr.ts`) groups them by prefix and marks what ffmpeg can decode (R G B, X Y Z, U V W, or Y).
  - When a file has no readable unprefixed layer (Blender names its channels `Output.R` …), the Inspector picks the first readable one (`autoExrLayer`); without it ffmpeg can't read the file.
  - Only the first part of a multi-part file is offered. FFmpeg's `-part` does not skip the earlier parts' offset tables, so later parts decode part 0's pixels or fail ("Incomplete frame"), checked with a Blender multi-part file. It is not offered.
  - `-layer` is not in the ffmpeg docs, so the field has no help popup.
- **Preview nodes** (`kind: "preview"`): a sink with one video frames pad `in`. They are not Outputs: `serialize`, `validate`, `activeGraph` and devices ignore them.
  - `previewCommand(g, id)` (`src/serializer/preview.ts`) builds a throw-away graph: Outputs and Previews are dropped, a PNG encoder + `pipe:1` image2pipe Output is wired to the preview's source pad, and the normal `serialize` runs on it. Add preview-specific behaviour there, not in `serialize`.
  - The preview time is added to each Input's own `-ss` and taken off its `-t` (fast input seek). Single still images are not seeked.
  - Rust `render_frame` returns the PNG bytes as a raw IPC response; no temp files. Processes are keyed `window:node` (`src/ui/previews.ts`), and a newer render with the same key kills the old one.
  - Images live in `usePreviews` (`src/ui/previews.ts`), never in node data, so they are not saved. `startPreviews` re-renders auto Previews 500 ms after a change, only when the command changed.
  - The viewer's zoom math is in `src/ui/imageView.ts`; "1×" is one image pixel per device pixel.
- **HDR10+ nodes** (`kind: "hdr10plus"`): pads `in` (video packets), `frames` (video frames to measure) and `out` (packets). They are not sinks and not filters: packets pass through.
  - The serializer looks through the node: the slot's `StreamJob` gets the real encode/copy source plus `hdr10plus: nodeId`. Use `slotSource` (`src/nodes/defs`) where UI code describes a slot. Two in a row are an error.
  - An Output with HDR10+ streams writes to `hdr10plusTempPath(path)` (`<name>.hdr10plus-tmp.<ext>`); `ser.outputs[k].tempPath` is set.
  - `src/serializer/hdr10plus.ts` (pure): `analysisCommand` / `cropCommands` build throw-away graphs like `previewCommand` (via `sinklessGraph` in `preview.ts`), with a `wrapped_avframe` encoder to a 10-bit `yuv4mpegpipe` on `pipe:1` (`-strict -1`), so GPU→CPU transfers come from the normal serializer. They pass `-fps_mode vfr` like the mkv/mp4 Outputs; y4m would default to cfr and duplicate frames after `-ss`, so the counts would differ. `encodeMeasureCommand` adds the same branch to the job's own graph as its last Output, so ffmpeg decodes once and splits the frames between the encoders and the y4m; it has no run options, and the job passes `RUN_PREFIX_STDERR` (`-progress pipe:2`), because stdout carries the y4m. `hdr10plusPlan(g, ser)` gives the analyses, the per-stream extract args (video-only MP4), the remux args and the temp files.
  - **Stream copy** into an HDR10+ node (`hdr10plusCopySource`): a copy with `-ss` starts at the keyframe before it, so it has more frames than the trimmed Input decodes to. Its analysis (`fromCopy`, `copyAnalysisCommand`) decodes the extracted copy after the encode, with the Input's decoder options, no trim and `-fps_mode passthrough`; the `frames` pad is not used. Open GOPs leave a few leading frames that can't be decoded: the inject's `maxLeadIn` (`MAX_COPY_LEAD_IN`, 0 for encodes) gives them the first frame's metadata. Black bars still come from the Input.
  - The job (`src/ui/hdr10plusJob.ts`, IPC injected for tests): the first node that measures encoded frames rides on the encode: [black bars] → encode + measure in one ffmpeg (`ctx.encode(merged)`, Rust `hdr10plus_encode`, which runs it as the job like `run_job` and measures its stdout; if ffmpeg fails it rejects with "the encode failed …", which counts as the encode's failure). Other nodes: [black bars] → measure in their own ffmpeg, next to the encode (a copy: after it), as does the first one when `encodeMeasureCommand` fails; then per Output extract → Rust inject → remux; temp files are deleted at the end. Steps run under ids `<jobId>:<step>` in the shared job table; `JobHandle::Task` (`src-tauri/src/hdr10plus/mod.rs`) makes `cancel_job` stop them. `JobState.steps` are the rows in the popup.
  - Rust (`src-tauri/src/hdr10plus/`): `stats.rs` measures maxRGB histograms, MaxScl and averages per frame and groups frames into scenes (LLC percentile slots), `mp4.rs` rewrites samples of a single-track MP4 keeping stts/ctts (ffmpeg can't remux raw HEVC with B-frames: its timestamps get lost), `inject.rs` adds an HEVC prefix SEI (from the `hdr10plus` crate) or an AV1 metadata OBU per frame in presentation order and removes old HDR10+.
  - In the remux, one `-map_metadata:s:N` turns off ffmpeg's default per-stream metadata copy, so every stream gets one.
- **Devices** (GPU/CPU per stage and stream): `jobDevices(graph, ser)` in `src/model/devices.ts` derives them from the rules in `src/model/hw.ts`.
  - An unset CUDA device is GPU 0; nvenc without `gpu` is "auto".
  - A cuda-decoded Input's video reports the NVDEC surface format (`cudaSurfaceFormat`: nv12, p010le …) in `negotiate`, also when its frames are not kept on the GPU, because ffmpeg downloads them in that format. `hw: "cuda"` is set only when they stay resident.
  - Per-stream devices follow `ser.outputs[k].streams`, which is in `-map` order (ffmpeg's `#file:index`).
- **In-app updates** (`tauri-plugin-updater` + `tauri-plugin-process`):
  - `src/ipc/updater.ts` wraps check, download/install and relaunch. In the browser preview, `?mockupdate` in the URL offers a fake update.
  - State is in `useUpdates` (`src/ui/updates.ts`), per window. Only the main window checks at start, quietly; Settings has "Check for updates". The notice next to ⚙ and the Settings section are in `Toolbar.tsx`.
  - Installing asks first when jobs are running. On errors (e.g. Linux .deb/.rpm, which the updater can't replace) the UI links to the GitHub release page.
- **Canvas wheel zoom** is the app's own, not React Flow's (`zoomOnScroll` is off).
  - The math is in `src/ui/wheelZoom.ts` and the handler is in `Canvas.tsx`.
  - The step per notch is `settings.zoomStep`. Change it with `setZoomStep`, because `setSettings` also reloads ffmpeg capabilities.

## Conventions

- **Tests that need an encoder:** use `encoder(media, codec)` and `pushNode(nodes, edges, id, data)` from `src/test/fixtures.ts`. `pushNode` splits an inline-settings encoder into an encoder plus a wired parameters node.
- **Project files:** saved with `app: "ffmpegnodes"`. `parseProject` must keep accepting the legacy `"ffmpeg-node-gui"`.
- **Windows:** "New window" (`openNewWindow`, `src/ipc/ffmpeg.ts`) opens a Tauri window labelled `win-*`, which the capability file must list.
  - Every window sets `dragDropEnabled: false` (`tauri.conf.json` and `openNewWindow`). Otherwise the webview takes drag-and-drop for native file drops (WebView2 on Windows) and dragging from the palette onto the canvas does nothing.
  - Each window has its own store.
  - The main window autosaves to localStorage. Windows opened with `?window=new` autosave to their own sessionStorage (`autosaveStore` in `src/store/graph.ts`). Settings stay shared.
- **localStorage keys:** use `storageKey(name)` / `readStored` from `src/store/storage.ts`, which gives the `ffmpegnodes.` prefix and falls back to old `ffng.` keys.
- **License:** the project is MIT (`LICENSE`). The bundled ffmpeg docs stay LGPL-2.1-or-later as FFmpeg text. Keep `THIRD_PARTY_NOTICES.md` current when bundling other third-party material, and never ship ffmpeg binaries without revisiting it.
- **Naming:** the project name is always `ffmpegnodes`; no other spellings.
- **UI text:** short and plain. Media colours are video yellow, audio red, subtitle blue. Parameter pads and wires use darker shades of those (`--params-*` tokens in `src/styles.css`).
- **CSS** (`src/styles.css`): native CSS nesting, always written with `&` (`& .x`, `&.on`, `&:hover`), at most two levels. Declarations come before nested rules. Vite (Lightning CSS) flattens it in production builds; `pnpm dev` serves it as written.
- **After changing UI code,** check it in the browser preview and keep the console free of errors.
- **Line endings:** all text files are LF, enforced by `.gitattributes` (`eol=lf`) and `.editorconfig`. Scripts that rewrite files on Windows must read and write bytes, not text mode, which turns LF into CRLF. The normalization commit is listed in `.git-blame-ignore-revs`.
- **Keep this file current:** when a change adds or alters an architecture rule, a convention or a workflow, update CLAUDE.md in the same commit.
