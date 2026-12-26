---
paths:
  - "src/docs/**"
  - "src/inspector/HelpPopover.tsx"
  - "src/nodes/defs/filters.ts"
  - "src/nodes/defs/encoders.ts"
  - "scripts/gen-docs.ts"
---

# Help popups and bundled ffmpeg docs

- **Help popups** (`src/inspector/HelpPopover.tsx`) show the bundled ffmpeg docs. Both JSON files are loaded lazily on first use.
  - `src/docs/texi.ts` parses the texinfo files. It has no imports, so the generator script can run it with plain node.
  - Filters: `filterDocs.json`, looked up with `optionDoc` / `filterDoc` (`src/docs/filterDocs.ts`).
  - Encoder Parameters: `encoderOptionDoc` (`src/docs/optionDocs.ts`) tries the encoder's own section, then the generic codec options, then ffmpeg's options. `encoderParamDocRef(p)` gives the option: `doc.option` if set, else `flag`, none for UI-only params (`flag: ""`) or `doc: false`. `src/docs/optionDocs.test.ts` fails when an encoder param has no docs entry.
  - Input node: `INPUT_DOC_OPTIONS` (`src/docs/inputOptions.ts`) maps its settings to ffmpeg options, looked up with `cliOptionDoc`. Settings listed in `INPUT_DOC_DEMUXER` (the image sequence ones) look in that demuxer's section first. `-hwaccel_output_format` is not in the ffmpeg docs, so "Keep frames on GPU" has no popup.
  - `paramDocRef(def, p)` gives a param's ffmpeg filter and option: by default `ffName` and the param name, and none for `ui` params.
  - Set `doc: { option }` on a curated param whose name differs from the ffmpeg option, `doc: { whole: true }` to show the filter's whole section (e.g. the pan expression), or `doc: false` when no ffmpeg option is behind it. When an option has no entry, its popup offers the filter's section in a collapsible block. A test (`src/docs/filterDocs.test.ts`) fails when a curated param has no docs entry.
  - Links open in the system browser through `openExternal` (`tauri-plugin-opener`).
