---
paths:
  - "src/batch/**"
  - "src/ui/batch.ts"
  - "src/ui/BatchPanel.tsx"
  - "src/inspector/BatchSection.tsx"
  - "src-tauri/src/batch.rs"
---

# Batch

- **Batch** (`InputNodeData.batch`, `src/batch/`): one Input may have a list of files and `*` / `?` / `**` patterns; the graph runs once per file. The Input's `path` stays the file the editor shows. The Inspector's Batch section (`src/inspector/BatchSection.tsx`) lists the expanded files (names below `commonFolder`, a filter from 30 files, each file's state in the newest batch that ran it, `lastBatchItems`; helpers in `src/batch/fileList.ts`); a click or ↑ ↓ / Home / End in the list sets `path` to that file through the normal path flow.
  - Rust `expand_batch` (`src-tauri/src/batch.rs`) lists the files: item order, each pattern's matches sorted, every file once, `[` `]` literal, `%d` sequence patterns kept, `.hdr10plus-tmp` files left out. `paths_exist` backs the Output's Overwrite setting.
  - `prepareItem` (`src/batch/prepare.ts`, IPC injected) is the per-file work the editor does through the Inspector and canvas: sequence range (a typed start number is kept), EXR layer (kept when the file has it, else `autoExrLayer`), probe, then letterbox detection for each Remove-letterbox node fed by that Input (values typed in, never detected, are kept). Then `serialize` / `validate`; an error, a failed letterbox detection or a direct wire to a stream the file lacks fails the item. It sets node data directly and never calls `updateData` / `reconcile`, which would drop wires to missing streams.
  - `validate` adds the batch checks (`batchDiagnostics`): one batch Input only, Outputs it feeds need `autoName` (quick fix), and a warning for direct stream wires.
  - The queue (`runQueue`, `src/batch/queue.ts`, pure): `lanes × parallel` workers take the next file from one shared list, the file after it is prepared while it encodes, and an item fails when it writes another item's output or overwrites another file of the batch. `src/ui/batch.ts` (`startBatch` / `stopBatch`) snapshots the editor graph and runs each item through `startRun(ser, 0, { graph, batchId })`; `waitForJob` resolves when the job ends.
  - **GPU lanes** (`src/batch/gpu.ts`): when `canMoveGpu` (the graph uses NVIDIA GPUs, all the same one) and more than one GPU is listed, each GPU is a lane and `onGpu` moves the item there: `hwaccel_device` on cuda Inputs, `uploadGpu` on CPU-decoded Inputs (read by `uploadDevice` for `hwupload_cuda=device=`), `gpu` on nvenc parameters nodes. Settings: `batchParallel` (per lane), `batchGpuLanes`.
  - State: `batches: BatchState[]` in the store, with `BatchItem` per file. Batch jobs carry `batchId` and start minimized; the batch popup (`src/ui/BatchPanel.tsx`) opens a file's job, and the toolbar shows one pill per batch.
