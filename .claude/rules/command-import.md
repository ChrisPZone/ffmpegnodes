---
paths:
  - "src/import/**"
  - "src/ai/**"
  - "src/ui/ImportCommandDialog.tsx"
  - "src/serializer/filtergraph.ts"
---

# Command import and Copy for AI

- **Command import** (`src/import/`, "Paste command…" in the toolbar, `src/ui/ImportCommandDialog.tsx`): the inverse of `serialize`.
  - `tokenize` (bash, PowerShell and cmd quoting and line continuations) → `parseArgs` (inputs, outputs, raw options with the stream specifier split off) → `importCommand` (IPC injected: probes, `filterHelpFor`) → `buildImportGraph` (pure). With "Add as new nodes", the store's `insertGraph` adds the result to the current graph, selected; Inputs with the same path and options are reused.
  - `parseFiltergraph` (`src/import/filtergraph.ts`) follows ffmpeg's graph parser: both unescaping levels, labels, `,` chains (labeled inputs first, then the chained one; the chain takes the first unlabeled output).
  - A filter becomes a curated node only when `filterText` of the result parses back to the same filter (`curatedFilter`, trying the UI-only choice params). Otherwise a generic node: options set from the help text where they fit, the rest in `_raw`; when that doesn't round-trip either, the whole option list goes into `_raw`.
  - `split` / `asplit`, `null`, `hwupload*`, `hwdownload` (and a `format` right after it) are dropped, and `nullsink` ends a branch: the serializer adds its own.
  - Encoder options go to the parameters node by `flag`; `encoderSettings` tries every UI-only choice (rate control …) and keeps the one that writes back most of the given options. The rest go into `extra`. Encoders whose settings come out the same share one parameters node (`shareEncoderParams`), also across Outputs.
  - Without `-map`, ffmpeg's automatic choice: the largest video, the audio with the most channels, a text subtitle, minus `-vn` / `-an` / `-sn`; unlabeled `-filter_complex` outputs go to the first output. Without `-c`, the container's default encoder (`FORMAT_CODECS`).
  - Every option that is dropped or changed gives an `ImportNote`. The round-trip tests in `src/import/import.test.ts` (serializer output → import → the same args) and `src/import/import.e2e.test.ts` (both commands through the real ffmpeg) guard this: a new serializer feature should be importable too.
- **Copy for AI** (Command tab of the bottom dock, `src/ai/prompt.ts`, pure): copies instructions, the command, every Input's streams, the ffmpeg version, hardware encoders and GPUs and the graph parts the command doesn't show (`hiddenParts`), for any AI chat. The answer comes back through "Paste command…", which merges it into the graph (below); `extractCommand` takes the command out of the first code block with an ffmpeg line.
  - The command is `serialize(graph, { instanceIds: true })`: every filter is named after its node (`scale@<nodeId>`; a node that writes several filters gives `<nodeId>.2` …, `tagInstances` in `src/serializer/filtergraph.ts`), and HDR10+ Outputs show their real path. Filters the serializer adds (split, nullsink, hwupload / hwdownload) get no name. The option is only for this copy, never for jobs.
  - Added as new nodes, the names are left out with one note (`NAMES_DROPPED`).
- **Merging** ("Change the graph to match" in the Paste command dialog, the default when the command has "@" names, `hasInstanceNames`): `mergeCommand` → `mergeIntoGraph` (`src/import/merge.ts`, pure) returns the changed graph, one `MergeChange` per node for the review list (`mergeChanges.ts`, a plain comparison of the two graphs), or `blocked` with the reason. `replaceGraph` applies it as one undo step.
  - It imports the graph's own command (`base`) and the new one (`next`) and applies only what differs between the two imports. So whatever the importer reads back differently from the drawn graph is never touched. Don't compare an import with the drawn graph directly.
  - `ImportResult.trace` says which node came from which `-i`, Output and "@" name; `separateParams` keeps one parameters node per encoder. Filters match by name, then by what is left of the same filter (an AI may drop the names); Inputs and Outputs by path, then by place, then by similar streams; streams by source, encoder settings and the Input stream they come from.
  - First pass: patch the drawn node's own params where it holds them like the import does. Then the result is serialized and compared again, and the command's values are written as they are where that wasn't enough. What still differs becomes a warning.
  - A node that writes several filters (`x`, `x.2`) stays only when all of them are unchanged, else it is replaced by what the importer makes of them.
  - Selectors stay, also behind a new filter (`streamSource`). Copies of a for-each group (`~k`) must all change the same way and stay next to each other, else the merge is refused (`COPIES`). Encoders and parameters nodes shared by streams that no longer agree are split.
  - Disabled Outputs, Previews, HDR10+ nodes, automatic names and unconnected nodes are kept; a node is removed only when it fed something before and feeds nothing now. Nodes a disabled Output shares with the others change for both, with a warning (`disabledOutputNotes`). A batch Input is never replaced (`BATCH`).
  - `src/import/merge.test.ts` merges every command of a list into the graph of every other one and expects the same arguments as a plain import. Add a command there for a new serializer or importer feature.
- **GPU geometry**: `crop` right in front of `scale_cuda` is one Crop (CUDA) node, or two nodes when the scaler also resizes (`cudaCrop`). `libplacebo` becomes the Vulkan node that writes exactly the same options (`placeboFilter`), else a generic node. A lone `libplacebo=format=…` becomes a Scale (Vulkan) node that keeps the size. A `setsar` behind a GPU crop or pad is dropped only when it repeats what that node writes itself (`dropRepeatedSar`). Remove letterbox on a GPU reads back as a crop, like on the CPU.
