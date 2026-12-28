# CLAUDE.md

ffmpegnodes: a Tauri 2 + React 19 + React Flow (@xyflow/react) node editor that serializes a graph into one ffmpeg command. State lives in a zustand store. The README covers features and layout.

## Commands

- `pnpm typecheck`: tsc. Note that the `*.e2e.test.ts` files (`src/serializer/ffmpeg.e2e.test.ts`, `src/batch/batch.e2e.test.ts` …) are excluded from tsconfig, so typecheck does not cover them.
- `pnpm test`: vitest unit tests.
- `FFMPEG_E2E=1 pnpm test`: also runs real ffmpeg/ffprobe end-to-end tests. Add `FFMPEG_E2E_NVENC=1` for the NVENC/CUDA ones and `FFMPEG_E2E_VULKAN=1` for the Vulkan ones (`fruc_vulkan` needs Vulkan optical flow, NVIDIA RTX); this machine has NVIDIA GPUs.
- `cargo test` in `src-tauri/`: Rust tests (process layer, batch lists, letterbox detection, HDR10+). With `FFMPEG_E2E=1` it also runs the HDR10+ round trips through libx265 and libsvtav1; add `FFMPEG_E2E_NVENC=1` for hevc_nvenc and `FFMPEG_E2E_AV1_NVENC=1` for av1_nvenc (RTX 40+; this machine has one).
- `ffmpeg-verifier` (`.claude/agents/ffmpeg-verifier.md`): a subagent that settles questions about ffmpeg's behaviour by running the real one, and runs the end-to-end suites. It changes no code.
- `code-reviewer` (`.claude/agents/code-reviewer.md`): a read-only subagent that reviews a diff file against this project's typical mistakes. Keep its checklist in line with the rules.
- Browser preview: the `web` config in `.claude/launch.json` runs `pnpm dev` on port 1420. ffprobe, ffmpeg and letterbox detection are mocked there (`src/ipc/mock.ts`). In browser mode the file pickers and confirm use `window.prompt` / `window.confirm`. An ffmpeg or ffprobe path in Settings that contains `missing` makes the mock fail, to show the "not found" warning under the settings button.
- Desktop app: `pnpm tauri dev`. Dev builds compile the app crate at opt-level 1 (`[profile.dev.package.ffmpegnodes]` in `Cargo.toml`); unoptimized, the HDR10+ measuring can't keep up with ffmpeg. Dependencies keep the dev default.
- `pnpm clean:build`: deletes old app-crate build folders; runs before every `pnpm tauri …` by itself.
- `pnpm gen:docs [tag]`: regenerates the bundled ffmpeg docs (default: the newest FFmpeg release). It refuses to write when the result looks broken; `-- --force` overrides.
  - `src/docs/filterDocs.json` comes from `doc/filters.texi`.
  - `src/docs/optionDocs.json` comes from `encoders.texi`, `codecs.texi` ("Codec Options"), `ffmpeg.texi` ("Options") and the `image2` section of `demuxers.texi`.
- Release: `pnpm release:prep X.Y.Z`, then follow `.claude/rules/tooling.md`.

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
  - The parameters node's face shows codec, the `summary` line, then every changed setting (`changedEncoderParams`) and the extra options. `summaryParams` must list every param `summary` reads, so they aren't shown twice; `src/nodes/defs/encoders.test.ts` checks it. Generic filter nodes likewise show every option that differs from ffmpeg's default. A face shows an empty value as the param's `placeholder` (what ffmpeg does without it), else "—".
- **Disabled Outputs** (`MuxerNodeData.disabled`): `src/model/active.ts`.
  - `inactiveNodes(g)` is the disabled Outputs plus every node that only feeds them. Nodes that feed no Output at all are not included.
  - `activeGraph(g)` removes them. It runs at the start of `serialize` and `gpuResidency`, so the command, GPU residency, negotiation and devices only see what runs. Code that analyses "what will run" must use it too.
  - `validate` drops diagnostics on inactive nodes and their incoming wires, and adds an info on each disabled Output. The canvas dims inactive nodes and wires (`Derived.inactive`).
- **Muxer slots** always end with one spare slot. After adding or removing wires to an Output, call `normalizeMuxerSlots`.
- **Generic filters** (`defId: "generic"`) store their parsed `ffmpeg -h filter=` help in node data. Use `filterDefOf(d)` to get a `FilterDef` for any filter node.
- **Pure logic stays out of React:** serializer, validation, the wizard builder (`src/wizard/build.ts`), duplicate (`src/store/duplicate.ts`) and batch preparation and queue (`src/batch/`) take plain `Graph` objects, so they can be unit-tested.
- **Rust runs ffmpeg/ffprobe with argument lists, never through a shell** (`src-tauri/src/ffmpeg.rs`).
  - Without a path in Settings, the bare name is looked up on PATH. On macOS/Linux, `path_env::fix_path()` runs first in `run()` and sets PATH from the user's login shell plus Homebrew/MacPorts dirs, because apps opened from Finder/Dock get only `/usr/bin:/bin:/usr/sbin:/sbin`. Windows is left alone.

## Topic rules

Details live in `.claude/rules/*.md`. Each loads by itself when a file matching its `paths` is read. Read the rule yourself first when the work touches its topic through other files, new files or only commands.

- `tooling.md`: releases (**read before any release step**), signing, installers, `clean:build`.
- `selectors.md`: Stream Selectors, for-each groups, "Use selectors", the wizard's "Reusable" options.
- `batch.md`: batch Inputs, per-file preparation, the queue, GPU lanes.
- `command-import.md`: "Paste command…" and Copy for AI. A new serializer feature should be importable too.
- `ask-ai.md`: "Ask AI…", the services, the token in the system keychain. The token never goes to the frontend's storage, a project file or a log.
- `outputs.md`: automatic names, overwrite, `.part` files and file dates, image sequence outputs.
- `inputs.md`: Remove letterbox, image sequence inputs, EXR layers. New demuxer or decoder options go in `inputDemuxArgs`, not in one caller.
- `help-docs.md`: help popups and the bundled ffmpeg docs. Every curated filter and encoder param needs a docs entry or an explicit `doc`.
- `jobs.md`: running ffmpeg, progress, cancel, devices per stage. Every ffmpeg started for a job is recorded with `addCommand`.
- `scale-fit.md`: the Fit mode of the Scale nodes.
- `preview.md`: Preview nodes and frame rendering. Preview-specific behaviour goes in `previewCommand`, not in `serialize`.
- `hdr10plus.md`: HDR10+ measuring, inject and remux.
- `gpu.md`: CUDA and Vulkan frames, uploads and downloads, GPU filters and encoders, worked-around ffmpeg bugs, "Switch to GPU…".
- `arrange.md`: the toolbar's "Arrange" (auto-layout).
- `undo.md`: undo steps. Every store action that changes nodes or edges calls `record()` first; background results pass `{ history: false }`.
- `app-shell.md`: windows, autosave, in-app updates, the star notice, panel sizes, wheel zoom.
- `ui.md`: UI text, media and GPU colours, changed-setting labels, CSS.

## Conventions

- **Tests that need an encoder:** use `encoder(media, codec)` and `pushNode(nodes, edges, id, data)` from `src/test/fixtures.ts`. `pushNode` splits an inline-settings encoder into an encoder plus a wired parameters node.
- **Project files:** saved with `app: "ffmpegnodes"`. `parseProject` must keep accepting the legacy `"ffmpeg-node-gui"`.
- **localStorage keys:** use `storageKey(name)` / `readStored` from `src/store/storage.ts`, which gives the `ffmpegnodes.` prefix and falls back to old `ffng.` keys.
- **License:** the project is MIT (`LICENSE`). The bundled ffmpeg docs stay LGPL-2.1-or-later as FFmpeg text. Keep `THIRD_PARTY_NOTICES.md` current when bundling other third-party material, and never ship ffmpeg binaries without revisiting it.
- **Naming:** the project name is always `ffmpegnodes`; no other spellings.
- **After changing UI code,** check it in the browser preview and keep the console free of errors.
- **Line endings:** all text files are LF, enforced by `.gitattributes` (`eol=lf`) and `.editorconfig`. Scripts that rewrite files on Windows must read and write bytes, not text mode, which turns LF into CRLF. The normalization commit is listed in `.git-blame-ignore-revs`.
- **Keep the rules current:** when a change adds or alters an architecture rule, a convention or a workflow, update CLAUDE.md or the matching file in `.claude/rules/` in the same commit. CLAUDE.md holds only what most tasks need; topic details go in the rule file. A new rule file needs `paths` and a line under "Topic rules", and moved or renamed source files need their `paths` updated.
