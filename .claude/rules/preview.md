---
paths:
  - "src/serializer/preview*.ts"
  - "src/store/addPreview*.ts"
  - "src/ui/previews.ts"
  - "src/ui/PreviewDialog.tsx"
  - "src/ui/imageView*.ts"
  - "src-tauri/src/preview.rs"
---

# Preview nodes

- **Preview nodes** (`kind: "preview"`): a sink with one video frames pad `in`. They are not Outputs: `serialize`, `validate`, `activeGraph` and devices ignore them.
  - `previewCommand(g, id)` (`src/serializer/preview.ts`) builds a throw-away graph: Outputs and Previews are dropped, a PNG encoder + `pipe:1` image2pipe Output is wired to the preview's source pad, and the normal `serialize` runs on it. Add preview-specific behaviour there, not in `serialize`.
  - The preview time is added to each Input's own `-ss` and taken off its `-t` (fast input seek). Single still images are not seeked.
  - Rust `render_frame` returns the PNG bytes as a raw IPC response; no temp files. Processes are keyed `window:node` (`src/ui/previews.ts`), and a newer render with the same key kills the old one.
  - Images live in `usePreviews` (`src/ui/previews.ts`), never in node data, so they are not saved. `startPreviews` re-renders auto Previews 500 ms after a change, only when the command changed.
  - The viewer's zoom math is in `src/ui/imageView.ts`; "1×" is one image pixel per device pixel.
